import Fastify from "fastify";
import { z } from "zod";
import { timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { dossierSchema } from "./schema.js";
import { ScoringError, DEFAULT_CATALOG, scoreClaims } from "./scoring.js";
import { buildLlmsTxt } from "./llms.js";
import { renderDossier, closeBrowser } from "./render.js";
import { buildOpenApi, SWAGGER_HTML } from "./openapi.js";

const PORT = Number(process.env.PORT ?? 3000);
const API_KEY = process.env.API_KEY ?? "";
// Halaman informasi tanpa data sensitif; sisanya butuh API key bila di-set.
const PUBLIC_PATHS = new Set(["/", "/healthz", "/docs", "/swagger", "/openapi.json", "/llms.txt"]);
const BODY_LIMIT = Number(process.env.BODY_LIMIT_MB ?? 25) * 1024 * 1024;

const HINT_SCHEMA = "Lihat GET /llms.txt (panduan), GET /v1/schema.json (skema), atau POST /v1/validate (dry-run tanpa render).";

/** Bentuk error seragam: { error, code, hint, issues? }. */
function fail(reply, status, code, error, hint, extra = {}) {
  return reply.code(status).send({ error, code, hint, ...extra });
}

const baseUrl = (req) =>
  `${req.headers["x-forwarded-proto"] ?? "http"}://${req.headers["x-forwarded-host"] ?? req.headers.host}`;

export function buildServer() {
  // Sengaja tidak mencatat body request: dossier memuat data temuan.
  const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? "info" }, bodyLimit: BODY_LIMIT });

  app.addHook("onRequest", async (req, reply) => {
    if (!API_KEY || PUBLIC_PATHS.has(req.url.split("?")[0])) return;
    const given = Buffer.from((req.headers.authorization ?? "").replace(/^Bearer\s+/i, ""));
    const want = Buffer.from(API_KEY);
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
    auth: API_KEY ? "Authorization: Bearer <API_KEY>" : "none",
    endpoints: [
      "GET /v1/item-codes",
      "POST /v1/validate",
      "POST /v1/dossier",
      "POST /v1/dossier.pdf",
      "POST /v1/claims.json",
      "POST /v1/dossier.html",
      "GET /v1/schema.json",
    ],
  }));

  // Panduan untuk agent: ringkas, plain text, URL dasar mengikuti host permintaan.
  app.get("/llms.txt", async (req, reply) =>
    reply.header("content-type", "text/plain; charset=utf-8").send(buildLlmsTxt(baseUrl(req), Boolean(API_KEY))),
  );

  // Swagger UI (aset dari CDN jsDelivr di peramban). "Authorize" -> isi API key untuk Try it out.
  const openapi = buildOpenApi({ authRequired: Boolean(API_KEY) });
  app.get("/openapi.json", async () => openapi);
  app.get("/swagger", async (_req, reply) => reply.header("content-type", "text/html; charset=utf-8").send(SWAGGER_HTML));

  const apiDoc = readFileSync(new URL("../docs/API.md", import.meta.url), "utf8");
  app.get("/docs", async (_req, reply) => reply.header("content-type", "text/markdown; charset=utf-8").send(apiDoc));

  // JSON Schema dari skema input yang sama dengan validasi (selalu sinkron).
  app.get("/v1/schema.json", async () => z.toJSONSchema(dossierSchema, { io: "input" }));

  app.get("/v1/item-codes", async () => ({
    cap_per_cluster_default: 20,
    note: "Kode di luar daftar ini wajib diberi `points` pada klaim. Katalog bisa ditimpa per request lewat `scoring.catalog`.",
    items: Object.entries(DEFAULT_CATALOG).map(([item_code, points]) => ({ item_code, points })),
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
        claims: s.claims.map((c) => ({ item_code: c.item_code, points: c.points, evidence_ref: c.evidence_ref })),
        total_points: s.total,
        capped_points: s.capped,
        cap_per_cluster: s.cap,
        over_cap: s.overCap,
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
      pdf_base64: Buffer.from(r.pdf).toString("base64"),
    };
  });

  // HTML mentah, berguna untuk debugging layout.
  app.post("/v1/dossier.html", async (req, reply) => {
    const r = await render(req, reply);
    if (!r) return;
    return reply.header("content-type", "text/html; charset=utf-8").send(r.html);
  });

  app.setErrorHandler((err, req, reply) => {
    if (err.statusCode === 413) {
      return fail(reply, 413, "payload_too_large", "body terlalu besar", "Kecilkan gambar screenshot (batas 25 MB).");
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
