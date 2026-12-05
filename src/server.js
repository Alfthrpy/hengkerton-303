import Fastify from "fastify";
import { z } from "zod";
import { timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { dossierSchema } from "./schema.js";
import { ScoringError, ITEM_CATALOG, ACT_GROUP, scoreClaims } from "./scoring.js";
import { buildLlmsTxt } from "./llms.js";
import { Store, ID_RE, REV_RE, JOB_ID_RE } from "./store.js";
import { createQueue } from "./queue.js";
import { createSink } from "./sinks.js";
import { createWorker } from "./worker.js";
import { createThrottle } from "./throttle.js";
import { UI_HTML } from "./ui.js";
import { renderDossier, closeBrowser } from "./render.js";
import { buildOpenApi, SWAGGER_HTML } from "./openapi.js";
import { createCluster, ClusterError } from "./cluster.js";
import { normalizeBody, validateBody, trackBody, issuesOf } from "./cluster-schema.js";

const PORT = Number(process.env.PORT ?? 3000);
const API_KEY = process.env.API_KEY ?? "";
// Halaman informasi tanpa data sensitif; sisanya butuh API key bila di-set.
const PUBLIC_PATHS = new Set(["/", "/healthz", "/docs", "/swagger", "/openapi.json", "/llms.txt", "/ui"]);
const BODY_LIMIT = Number(process.env.BODY_LIMIT_MB ?? 25) * 1024 * 1024;

const HINT_SCHEMA = "Lihat GET /llms.txt (panduan), GET /v1/schema.json (skema), atau POST /v1/validate (dry-run tanpa render).";

/** Bentuk error seragam: { error, code, hint, issues? }. */
function fail(reply, status, code, error, hint, extra = {}) {
  return reply.code(status).send({ error, code, hint, ...extra });
}

const baseUrl = (req) =>
  `${req.headers["x-forwarded-proto"] ?? "http"}://${req.headers["x-forwarded-host"] ?? req.headers.host}`;

/**
 * @param opts.apiKey            kunci API (bawaan: env API_KEY; kosong = tanpa auth)
 * @param opts.dataDir           lokasi penyimpanan (bawaan: env DATA_DIR, atau ./data)
 * @param opts.sink              sink pengiriman (bawaan: dari env SUBMIT_SINK)
 * @param opts.workerIntervalMs  0 = worker tidak berjalan otomatis (untuk tes)
 * @param opts.minIntervalMs     jarak minimum antar-submission (bawaan: env SUBMIT_MIN_INTERVAL_SECONDS, 300 = 5 menit)
 */
export function buildServer(opts = {}) {
  // Sengaja tidak mencatat body request: dossier memuat data temuan.
  const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? "info" }, bodyLimit: BODY_LIMIT });

  // ---- penyimpanan, antrean, worker ----
  const apiKey = opts.apiKey ?? API_KEY;
  const store = new Store(opts.dataDir ?? process.env.DATA_DIR ?? "./data");
  const queue = createQueue(store, { maxAttempts: Number(process.env.SUBMIT_MAX_ATTEMPTS ?? 5) });
  const autoSubmit = process.env.AUTO_SUBMIT === "true";
  let sink;
  let sinkError = null;
  try {
    sink = opts.sink ?? createSink(process.env);
  } catch (err) {
    // Salah konfigurasi tidak boleh membuat Space crash-loop: turun ke dry-run dan laporkan di /v1/worker.
    sinkError = err.message;
    app.log.error({ err: { message: err.message } }, "konfigurasi sink salah; memakai dry-run");
    sink = createSink({});
  }
  const workerOff = process.env.WORKER_ENABLED === "false";
  // Tujuan membatasi 1 submission per 5 menit (global, semua dossier). Jangan dikecilkan tanpa konfirmasi pemilik tujuan.
  const minIntervalMs = opts.minIntervalMs ?? Number(process.env.SUBMIT_MIN_INTERVAL_SECONDS ?? 300) * 1000;
  const throttle = createThrottle(store, { minIntervalMs });
  const worker = createWorker({
    store,
    queue,
    throttle,
    getSink: () => sink,
    intervalMs: opts.workerIntervalMs ?? (workerOff ? 0 : Number(process.env.WORKER_INTERVAL_SECONDS ?? 30) * 1000),
    log: app.log,
  });
  app.decorate("store", store);
  app.decorate("queue", queue);
  app.decorate("worker", worker);
  app.decorate("throttle", throttle);

  /** Perkiraan waktu job ini terkirim: setelah jendela laju berikutnya + job lain yang antre lebih dulu. */
  async function estimateSubmitAt(job) {
    const gate = await throttle.check();
    const ahead = (await store.listJobs({ state: "pending", limit: 1000 })).filter(
      (j) => j.id !== job.id && j.run_at <= job.run_at,
    ).length;
    return new Date(Math.max(Date.parse(job.run_at), gate.nextAt) + ahead * minIntervalMs).toISOString();
  }

  app.addHook("onReady", async () => {
    const info = await store.init();
    if (info.warning) app.log.warn(info.warning);
    await worker.start();
  });
  app.addHook("onClose", async () => worker.stop());

  app.addHook("onRequest", async (req, reply) => {
    if (!apiKey || PUBLIC_PATHS.has(req.url.split("?")[0])) return;
    const given = Buffer.from((req.headers.authorization ?? "").replace(/^Bearer\s+/i, ""));
    const want = Buffer.from(apiKey);
    if (given.length !== want.length || !timingSafeEqual(given, want)) {
      return fail(reply, 401, "unauthorized", "API key salah atau tidak ada", "Kirim header `Authorization: Bearer <API_KEY>`.");
    }
  });

  app.get("/healthz", async () => ({ ok: true }));

  app.get("/", async () => ({
    service: "dossier-pdf",
    docs: "/docs",
    swagger: "/swagger",
    llms: "/llms.txt",
    openapi: "/openapi.json",
    auth: apiKey ? "Authorization: Bearer <API_KEY>" : "none",
    endpoints: [
      "GET /v1/item-codes",
      "POST /v1/domains/normalize (domain/URL mentah -> eTLD+1)",
      "POST /v1/clusters/validate (domain + sinyal -> item_code KLASTER_*)",
      "POST /v1/clusters/track (cap 20 + pengali; commit=true untuk menyimpan)",
      "GET /v1/clusters/{cluster_id}/export?seed_domain=",
      "GET /v1/clusters/state",
      "GET /v1/clusters/signal-classes",
      "GET /v1/example[?kind=full|minimal] (payload contoh siap kirim)",
      "POST /v1/validate",
      "POST /v1/dossier",
      "POST /v1/dossier.pdf",
      "POST /v1/claims.json",
      "POST /v1/dossier.html",
      "GET /v1/schema.json",
      "POST /v1/dossiers (render + simpan)",
      "GET /v1/dossiers",
      "GET /v1/dossiers/{id}",
      "GET /v1/dossiers/{id}/pdf",
      "GET /v1/dossiers/by-number/{n}[/pdf]",
      "GET /ui (halaman unduh untuk manusia)",
      "POST /v1/dossiers/{id}/submit",
      "GET /v1/jobs",
      "GET /v1/storage",
      "GET /v1/worker",
    ],
  }));

  // Panduan untuk agent: ringkas, plain text, URL dasar mengikuti host permintaan.
  const csp = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'";

  // Halaman unduh untuk manusia: statis, tidak memuat data; API key diisi di peramban dan hanya disimpan di tab itu.
  app.get("/ui", async (_req, reply) =>
    reply.header("content-type", "text/html; charset=utf-8").header("content-security-policy", csp).send(UI_HTML),
  );

  app.get("/llms.txt", async (req, reply) =>
    reply.header("content-type", "text/plain; charset=utf-8").send(buildLlmsTxt(baseUrl(req), Boolean(apiKey))),
  );

  // Swagger UI (aset dari CDN jsDelivr di peramban). "Authorize" -> isi API key untuk Try it out.
  const openapi = buildOpenApi({ authRequired: Boolean(apiKey) });
  app.get("/openapi.json", async () => openapi);
  app.get("/swagger", async (_req, reply) => reply.header("content-type", "text/html; charset=utf-8").send(SWAGGER_HTML));

  const apiDoc = readFileSync(new URL("../docs/API.md", import.meta.url), "utf8");
  app.get("/docs", async (_req, reply) => reply.header("content-type", "text/markdown; charset=utf-8").send(apiDoc));

  // JSON Schema dari skema input yang sama dengan validasi (selalu sinkron).
  app.get("/v1/schema.json", async () => z.toJSONSchema(dossierSchema, { io: "input" }));

  // Contoh payload siap pakai (dibaca dari berkas di repo; dites agar selalu valid).
  const examples = {
    full: JSON.parse(readFileSync(new URL("../examples/contoh-submission.json", import.meta.url), "utf8")),
    minimal: JSON.parse(readFileSync(new URL("../examples/minimal.json", import.meta.url), "utf8")),
  };
  app.get("/v1/example", async (req, reply) => {
    const kind = req.query?.kind ?? "full";
    if (!Object.hasOwn(examples, kind)) {
      return fail(reply, 400, "invalid_query", `kind '${kind}' tidak dikenal`, "Pakai ?kind=full (12 bagian, bawaan) atau ?kind=minimal.");
    }
    return examples[kind];
  });

  app.get("/v1/item-codes", async () => ({
    cap_per_cluster_default: 20,
    note: "40 kode resmi. Kode di luar daftar menghasilkan warnings[] dan wajib diberi `points`. Poin dan kelas bisa ditimpa per request lewat `scoring.catalog` dan `scoring.item_classes`.",
    items: Object.entries(ITEM_CATALOG).map(([item_code, v]) => ({
      item_code,
      points: v.points,
      class: v.class,
      section: v.section,
      group: ACT_GROUP.includes(item_code) ? "ACT" : null,
    })),
    rules: [
      "Kelas JURI (PAY_DOSSIER, ACT_AD, ACT_FULL) bernilai 0 bila tidak ada item kelas AUTO di payload.",
      "Item bernilai 5 poin bernilai 0 bila tidak ada item valid bernilai 1-4 poin.",
      "Kelompok ACT_* tidak dijumlahkan: hanya nilai tertinggi yang dihitung.",
      "Skor berlaku = min(total efektif, cap_per_cluster).",
      "Kode di luar daftar menghasilkan warnings[] (atau 422 bila scoring.strict_catalog=true).",
    ],
  }));

  /** Validasi payload; kirim 400 dan kembalikan null bila gagal. */
  function parsePayload(req, reply) {
    const parsed = dossierSchema.safeParse(req.body);
    if (parsed.success) return parsed.data;
    fail(reply, 400, "invalid_payload", "input tidak valid", HINT_SCHEMA, {
      issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
    });
    return null;
  }

  const scoringFail = (reply, err) =>
    fail(reply, 422, "unknown_item_code", err.message, "Isi `points` pada klaim itu, atau pakai item_code dari GET /v1/item-codes.");

  // Dry-run: validasi + skor, tanpa render (cepat). Dipakai untuk iterasi sebelum render sungguhan.
  app.post("/v1/validate", async (req, reply) => {
    const doc = parsePayload(req, reply);
    if (!doc) return;
    try {
      const s = scoreClaims(doc.claims, doc.scoring);
      return {
        valid: true,
        submission_id: doc.submission_id,
        claims: s.claims.map((c) => ({
          item_code: c.item_code,
          points: c.points,
          effective_points: c.effective_points,
          adjustment: c.adjustment,
          evidence_ref: c.evidence_ref,
        })),
        declared_points: s.declaredTotal,
        total_points: s.total,
        capped_points: s.capped,
        cap_per_cluster: s.cap,
        over_cap: s.overCap,
        warnings: s.warnings,
        note: "Nomor halaman bukti baru diketahui setelah render (POST /v1/dossier).",
      };
    } catch (err) {
      if (err instanceof ScoringError) return scoringFail(reply, err);
      throw err;
    }
  });

  /** Validasi + render. Mengembalikan hasil render atau mengirim error 400/422. */
  async function render(req, reply) {
    const doc = parsePayload(req, reply);
    if (!doc) return null;
    try {
      return { doc, ...(await renderDossier(doc)) };
    } catch (err) {
      if (err instanceof ScoringError) {
        scoringFail(reply, err);
        return null;
      }
      throw err;
    }
  }

  // PDF dossier. Header X-Pages berisi jumlah halaman.
  app.post("/v1/dossier.pdf", async (req, reply) => {
    const r = await render(req, reply);
    if (!r) return;
    return reply
      .header("content-type", "application/pdf")
      .header("content-disposition", `inline; filename="dossier-${r.doc.submission_id}.pdf"`)
      .header("x-pages", String(r.pages))
      .send(Buffer.from(r.pdf));
  });

  // claims.json yang cocok dengan PDF (nomor halaman bukti sudah dihitung).
  app.post("/v1/claims.json", async (req, reply) => {
    const r = await render(req, reply);
    if (!r) return;
    return reply.header("content-type", "application/json").send(r.claimsText + "\n");
  });

  // Keduanya sekaligus: PDF base64 + claims.json, supaya dijamin satu render yang sama.
  app.post("/v1/dossier", async (req, reply) => {
    const r = await render(req, reply);
    if (!r) return;
    return {
      submission_id: r.doc.submission_id,
      pages: r.pages,
      claims: r.claims,
      warnings: r.warnings,
      pdf_bytes: r.pdf.length,
      images_compressed: r.imagesCompressed,
      pdf_base64: Buffer.from(r.pdf).toString("base64"),
    };
  });

  // HTML mentah, berguna untuk debugging layout.
  app.post("/v1/dossier.html", async (req, reply) => {
    const r = await render(req, reply);
    if (!r) return;
    return reply.header("content-type", "text/html; charset=utf-8").send(r.html);
  });


  // ======================= domain, klaster, kuota skor (modul Python cluster_validator) =======================
  const cluster = opts.cluster ?? createCluster();
  app.decorate("cluster", cluster);
  const clusterState = () => path.join(store.dir, "cluster-state.json");
  const HINT_CLUSTER = "Lihat GET /v1/clusters/signal-classes (kelas sinyal dan aturan kuota) dan GET /llms.txt.";

  const parseWith = (schema, req, reply) => {
    const parsed = schema.safeParse(req.body);
    if (parsed.success) return parsed.data;
    fail(reply, 400, "invalid_payload", "input tidak valid", HINT_CLUSTER, { issues: issuesOf(parsed.error) });
    return null;
  };
  /** Jalankan fungsi modul klaster; ClusterError -> respons error terstruktur. */
  const viaCluster = async (reply, fn) => {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof ClusterError) return fail(reply, err.status, err.code, err.message, err.hint ?? HINT_CLUSTER);
      throw err;
    }
  };

  app.get("/v1/clusters/signal-classes", async (_req, reply) => viaCluster(reply, () => cluster.catalog()));

  app.post("/v1/domains/normalize", async (req, reply) => {
    const body = parseWith(normalizeBody, req, reply);
    if (!body) return;
    return viaCluster(reply, () => cluster.run(["normalize"], body));
  });

  app.post("/v1/clusters/validate", async (req, reply) => {
    const body = parseWith(validateBody, req, reply);
    if (!body) return;
    return viaCluster(reply, () => cluster.run(["validate"], body));
  });

  // Hitung skor klaster (cap 20 + pengali). Tanpa commit=true hanya preview; state tidak berubah.
  app.post("/v1/clusters/track", async (req, reply) => {
    const body = parseWith(trackBody, req, reply);
    if (!body) return;
    let scored;
    try {
      // Aturan skor dossier (JURI, 5 poin, ACT_*) dihitung dulu; modul klaster menerapkan cap dan pengali di atasnya.
      scored = scoreClaims(body.claims.map((c) => ({ ...c, basis: "", evidence_ref: "" })), { cap_per_cluster: 20, strict_catalog: false });
    } catch (err) {
      if (err instanceof ScoringError) return scoringFail(reply, err);
      throw err;
    }
    const args = ["track", "--state", clusterState(), ...(body.commit ? ["--commit"] : [])];
    return viaCluster(reply, async () => {
      const out = await cluster.runStateful(args, {
        seed_domain: body.seed_domain,
        cluster_id: body.cluster_id,
        domains: body.domains,
        signals: body.signals,
        claims: scored.claims.map((c) => ({ item_code: c.item_code, points: c.effective_points })),
      });
      return {
        ...out,
        claims: scored.claims.map((c) => ({
          item_code: c.item_code,
          declared_points: c.points,
          rule_points: c.effective_points,
          adjustment: c.adjustment,
        })),
        rule_total_points: scored.total,
        warnings: [...scored.warnings, ...out.warnings],
        note: body.commit
          ? "Tersimpan: klaster dan submission ini kini terdaftar permanen dan memakai kuota pengali."
          : "PREVIEW: state tidak diubah. Kirim ulang dengan commit=true untuk menyimpan dan memakai kuota.",
      };
    });
  });

  app.get("/v1/clusters/state", async (_req, reply) => viaCluster(reply, () => cluster.runStateful(["state", "--state", clusterState()])));

  // Payload siap gabung ke claims.json / payload dossier: cluster_claim (eTLD+1 unik) dan item_codes yang lolos.
  app.get("/v1/clusters/:cluster_id/export", async (req, reply) => {
    const parsed = z
      .strictObject({
        cluster_id: z.string().regex(/^[A-Za-z0-9_.:-]{1,64}$/),
        seed_domain: z.string().min(1).max(2048),
      })
      .safeParse({ cluster_id: req.params.cluster_id, ...(req.query ?? {}) });
    if (!parsed.success) {
      return fail(reply, 400, "invalid_payload", "parameter tidak valid", "Wajib: path cluster_id dan query ?seed_domain=<domain>.", { issues: issuesOf(parsed.error) });
    }
    return viaCluster(reply, () => cluster.runStateful(["export", "--state", clusterState()], parsed.data));
  });

  // ======================= dossier tersimpan, job, status =======================

  const badId = (reply) => fail(reply, 400, "invalid_id", "submission_id tidak valid", "Format: huruf besar, angka, '-' (mis. SUB-000123).");
  const badRev = (reply) => fail(reply, 400, "invalid_rev", "rev tidak valid", "Ambil nilai rev dari GET /v1/dossiers/{id}.");
  const notFound = (reply, what) =>
    fail(reply, 404, "not_found", `${what} tidak ditemukan`, "Lihat GET /v1/dossiers (dossier) atau GET /v1/jobs (job).");
  const limitOf = (q) => Math.min(Math.max(Number(q.limit) || 50, 1), 200);

  const summary = (m) => ({
    ...(m.no ? { no: m.no } : {}),
    submission_id: m.submission_id,
    rev: m.rev,
    created_at: m.created_at,
    seed_domain: m.seed_domain,
    team: m.team,
    pages: m.pages,
    bytes: m.bytes,
    sha256: m.sha256,
    total_points: m.total_points,
    capped_points: m.capped_points,
    submission: m.submission,
    ...(m.revisions ? { revisions: m.revisions } : {}),
  });
  const links = (m) => ({
    self: `/v1/dossiers/${m.submission_id}?rev=${m.rev}`,
    pdf: `/v1/dossiers/${m.submission_id}/pdf?rev=${m.rev}`,
    claims: `/v1/dossiers/${m.submission_id}/claims.json?rev=${m.rev}`,
    payload: `/v1/dossiers/${m.submission_id}/payload.json?rev=${m.rev}`,
    submit: `/v1/dossiers/${m.submission_id}/submit?rev=${m.rev}`,
  });

  // Render + SIMPAN. Mengembalikan metadata (bukan PDF); unduh lewat links.pdf.
  app.post("/v1/dossiers", async (req, reply) => {
    const r = await render(req, reply);
    if (!r) return;
    const scored = scoreClaims(r.doc.claims, r.doc.scoring);
    let meta = await store.saveDossier({
      submission_id: r.doc.submission_id,
      pdf: Buffer.from(r.pdf),
      payload: JSON.stringify(req.body),
      claimsText: r.claimsText + "\n",
      meta: {
        seed_domain: r.doc.seed_domain,
        team: r.doc.team.name,
        category_code: r.doc.category.code,
        pages: r.pages,
        total_points: scored.total,
        capped_points: scored.capped,
        claims: r.claims.claims,
      },
    });
    let job = null;
    if (req.query.submit === "true" || autoSubmit) {
      job = (await queue.enqueue({ submission_id: meta.submission_id, rev: meta.rev })).job;
      meta = await store.updateMeta(meta.submission_id, meta.rev, { submission: { state: "queued", job_id: job.id } });
    }
    return reply.code(201).send({ ...summary(meta), claims: meta.claims, job, links: links(meta) });
  });

  // Daftar dengan nomor urut `no` (1 = tertua). `order=desc` hanya membalik tampilan; nomornya tetap.
  app.get("/v1/dossiers", async (req, reply) => {
    const order = req.query.order ?? "asc";
    if (order !== "asc" && order !== "desc") {
      return fail(reply, 400, "invalid_order", "order tidak valid", "Pilihan: asc (tertua dulu, bawaan) atau desc.");
    }
    const all = await store.listDossiers();
    const rows = order === "desc" ? [...all].reverse() : all;
    const offset = Math.max(Number(req.query.offset) || 0, 0);
    const items = rows.slice(offset, offset + limitOf(req.query));
    return { total: all.length, count: items.length, offset, order, items: items.map(summary) };
  });

  // Ambil dossier ke-N (1 = tertua, `last` = terbaru) tanpa perlu tahu submission_id.
  async function byNumber(req, reply) {
    const raw = req.params.n;
    if (!/^(\d{1,9}|last)$/.test(raw)) {
      fail(reply, 400, "invalid_number", "nomor tidak valid", "Pakai bilangan bulat >= 1 (1 = dossier tertua) atau `last` (terbaru).");
      return null;
    }
    const all = await store.listDossiers();
    const row = all[(raw === "last" ? all.length : Number(raw)) - 1];
    if (!row) {
      fail(reply, 404, "not_found", `dossier nomor ${raw} tidak ada`, all.length ? `Saat ini ada ${all.length} dossier (nomor 1..${all.length}).` : "Belum ada dossier tersimpan.");
      return null;
    }
    return row;
  }

  app.get("/v1/dossiers/:id", async (req, reply) => {
    const { id } = req.params;
    if (!ID_RE.test(id)) return badId(reply);
    if (req.query.rev !== undefined && !REV_RE.test(req.query.rev)) return badRev(reply);
    const meta = await store.getMeta(id, req.query.rev);
    if (!meta) return notFound(reply, "dossier");
    return { ...summary(meta), claims: meta.claims, revisions: await store.listRevs(id), links: links(meta) };
  });

  async function sendStored(reply, id, rev, name, type, disposition) {
    const meta = await store.getMeta(id, rev);
    if (!meta) return notFound(reply, "dossier");
    const data = await store.readFile(id, meta.rev, name);
    if (!data) return notFound(reply, `berkas ${name}`);
    return reply
      .header("content-type", type)
      .header("content-disposition", `${disposition}; filename="${id}-${name}"`)
      .header("x-submission-id", id)
      .header("x-rev", meta.rev)
      .header("x-sha256", meta.sha256)
      .header("cache-control", "private, no-store")
      .send(data);
  }

  const FILE_ROUTES = [
    ["pdf", "dossier.pdf", "application/pdf", "inline"],
    ["claims.json", "claims.json", "application/json", "inline"],
    ["payload.json", "payload.json", "application/json", "attachment"],
  ];
  for (const [route, name, type, disposition] of FILE_ROUTES) {
    app.get(`/v1/dossiers/:id/${route}`, async (req, reply) => {
      const { id } = req.params;
      if (!ID_RE.test(id)) return badId(reply);
      if (req.query.rev !== undefined && !REV_RE.test(req.query.rev)) return badRev(reply);
      return sendStored(reply, id, req.query.rev, name, type, disposition);
    });
    app.get(`/v1/dossiers/by-number/:n/${route}`, async (req, reply) => {
      const row = await byNumber(req, reply);
      if (row) return sendStored(reply, row.submission_id, row.rev, name, type, disposition);
    });
  }

  app.get("/v1/dossiers/by-number/:n", async (req, reply) => {
    const row = await byNumber(req, reply);
    if (!row) return;
    return { ...summary(row), claims: row.claims, revisions: await store.listRevs(row.submission_id), links: links(row) };
  });

  app.delete("/v1/dossiers/:id", async (req, reply) => {
    const { id } = req.params;
    if (!ID_RE.test(id)) return badId(reply);
    if (req.query.rev !== undefined && !REV_RE.test(req.query.rev)) return badRev(reply);
    const deleted = await store.deleteDossier(id, req.query.rev);
    if (!deleted) return notFound(reply, "dossier");
    return { deleted_revisions: deleted };
  });

  // Antrean pengiriman. `run_at` (ISO-8601 dengan offset) = jadwalkan; kosong = secepatnya.
  app.post("/v1/dossiers/:id/submit", async (req, reply) => {
    const { id } = req.params;
    if (!ID_RE.test(id)) return badId(reply);
    if (req.query.rev !== undefined && !REV_RE.test(req.query.rev)) return badRev(reply);
    let runAt;
    if (req.query.run_at !== undefined) {
      const ok = z.iso.datetime({ offset: true }).safeParse(req.query.run_at);
      if (!ok.success) {
        return fail(reply, 400, "invalid_run_at", "run_at bukan ISO-8601 dengan offset", "Contoh: 2026-12-06T09:00:00+07:00");
      }
      runAt = Date.parse(req.query.run_at);
    }
    const meta = await store.getMeta(id, req.query.rev);
    if (!meta) return notFound(reply, "dossier");
    const { job, deduped } = await queue.enqueue({ submission_id: id, rev: meta.rev, runAt });
    if (!deduped) await store.updateMeta(id, meta.rev, { submission: { state: "queued", job_id: job.id } });
    return reply.code(deduped ? 200 : 202).send({
      job,
      deduped,
      sink: sink.name,
      min_interval_seconds: minIntervalMs / 1000,
      estimated_submit_at: await estimateSubmitAt(job),
      note: "Perkiraan: pengiriman dibatasi 1 per interval untuk SEMUA dossier; kegagalan dan retry bisa menggeser waktunya.",
    });
  });

  app.get("/v1/jobs", async (req, reply) => {
    const states = ["pending", "running", "done", "failed", "cancelled"];
    if (req.query.state !== undefined && !states.includes(req.query.state)) {
      return fail(reply, 400, "invalid_state", "state tidak dikenal", `Pilihan: ${states.join(", ")}`);
    }
    const items = await store.listJobs({ state: req.query.state, limit: limitOf(req.query) });
    return { count: items.length, items };
  });

  app.get("/v1/jobs/:id", async (req, reply) => {
    if (!JOB_ID_RE.test(req.params.id)) return notFound(reply, "job");
    return (await store.getJob(req.params.id)) ?? notFound(reply, "job");
  });

  // Batalkan job yang belum jalan (mis. pengiriman terjadwal).
  app.delete("/v1/jobs/:id", async (req, reply) => {
    if (!JOB_ID_RE.test(req.params.id)) return notFound(reply, "job");
    const { job, conflict } = await queue.cancel(req.params.id);
    if (!job) return notFound(reply, "job");
    if (conflict) return fail(reply, 409, "job_not_cancellable", `job berstatus ${job.state}`, "Hanya job berstatus pending yang bisa dibatalkan.");
    return job;
  });

  app.get("/v1/storage", async () => store.info());

  app.get("/v1/worker", async () => {
    const gate = await throttle.check();
    const jobs = await store.listJobs({ limit: 1000 });
    return {
      ...worker.status(),
      sink: sink.name,
      sink_error: sinkError,
      auto_submit: autoSubmit,
      max_attempts: queue.maxAttempts,
      // batas laju tujuan: 1 submission per min_interval_seconds, global
      min_interval_seconds: minIntervalMs / 1000,
      last_attempt_at: gate.lastAttemptAt,
      blocked_until: gate.blockedUntil,
      next_submit_allowed_at: new Date(gate.nextAt).toISOString(),
      can_submit_now: gate.allowed,
      pending_jobs: jobs.filter((j) => j.state === "pending").length,
    };
  });

  app.setNotFoundHandler((req, reply) =>
    fail(reply, 404, "not_found", `rute ${req.method} ${req.url.split("?")[0]} tidak ada`, "Lihat GET /llms.txt atau GET /openapi.json."),
  );

  app.setErrorHandler((err, req, reply) => {
    if (err.statusCode === 413 || err.name === "PdfTooLargeError") {
      return fail(
        reply,
        413,
        "payload_too_large",
        err.name === "PdfTooLargeError" ? err.message : "body terlalu besar",
        "Kecilkan atau kurangi gambar screenshot (batas 25 MB; server sudah mencoba mengompres gambar).",
      );
    }
    if (err.statusCode && err.statusCode < 500) {
      const code = err.code === "FST_ERR_CTP_INVALID_JSON_BODY" ? "invalid_json" : "bad_request";
      return fail(reply, err.statusCode, code, err.message, "Kirim body JSON valid dengan header content-type: application/json.");
    }
    req.log.error({ err: { message: err.message } }, "render gagal");
    return fail(reply, 500, "render_failed", "gagal merender dossier", "Coba lagi; jika berulang, laporkan ke pemilik layanan.");
  });

  app.addHook("onClose", closeBrowser);
  return app;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const app = buildServer();
  for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => app.close().then(() => process.exit(0)));
  await app.listen({ port: PORT, host: "0.0.0.0" });
}
