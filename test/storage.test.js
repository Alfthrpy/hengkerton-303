import { test, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { readFileSync, mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildServer } from "../src/server.js";
import { Store, sha256 } from "../src/store.js";
import { createQueue } from "../src/queue.js";
import { createWorker } from "../src/worker.js";
import { createSink, SinkError, parseRetryAfter } from "../src/sinks.js";
import { createThrottle } from "../src/throttle.js";

const example = () => JSON.parse(readFileSync(new URL("../examples/contoh-submission.json", import.meta.url)));
const tmp = () => mkdtempSync(join(tmpdir(), "dossier-st-"));
const dirs = [];
const mk = () => (dirs.push(tmp()), dirs.at(-1));
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const fakeMeta = { seed_domain: "x.test", team: "T", category_code: "judol", pages: 1, total_points: 1, capped_points: 1, claims: [] };
const save = (store, id = "SUB-000001") =>
  store.saveDossier({ submission_id: id, pdf: Buffer.from("%PDF-1.4 fake"), payload: "{}", claimsText: "{}\n", meta: fakeMeta });

// ---- store ----------------------------------------------------------------

test("store: simpan, daftar revisi terbaru, hapus", async () => {
  const store = new Store(mk());
  await store.init();
  const a = await save(store);
  await new Promise((r) => setTimeout(r, 1100)); // rev berbasis detik
  const b = await save(store);
  assert.notEqual(a.rev, b.rev);
  assert.equal(a.sha256, sha256(Buffer.from("%PDF-1.4 fake")));
  assert.deepEqual(await store.listRevs("SUB-000001"), [a.rev, b.rev].sort());
  assert.equal((await store.getMeta("SUB-000001")).rev, b.rev); // terbaru
  const listed = await store.listDossiers();
  assert.deepEqual([listed[0].revisions, listed[0].no], [2, 1]);
  assert.equal(await store.deleteDossier("SUB-000001", a.rev), 1);
  assert.equal(await store.deleteDossier("SUB-000001"), 1);
  assert.equal(await store.getMeta("SUB-000001"), null);
});

test("store: id/rev tak valid ditolak sebelum menyentuh filesystem", async () => {
  const store = new Store(mk());
  await store.init();
  await assert.rejects(() => store.getMeta("../etc"), RangeError);
  await assert.rejects(() => store.getMeta("SUB-1", "../../x"), RangeError);
  await assert.rejects(() => store.readFile("SUB-1", undefined, "../secret"), RangeError);
});

test("store: DATA_DIR tak bisa ditulis -> turun ke disk sementara dan melapor", async () => {
  const base = mk();
  const notADir = join(base, "berkas");
  writeFileSync(notADir, "x"); // mkdir di bawah berkas biasa pasti gagal
  const store = new Store(join(notADir, "data"), { fallbackDir: join(base, "fallback") });
  const info = await store.init();
  assert.equal(info.fell_back_to_temp, true);
  assert.equal(info.durable, false);
  assert.match(info.warning, /tidak bisa ditulis/);
  assert.ok(existsSync(join(base, "fallback", "dossiers")));
});

// ---- antrean + worker ------------------------------------------------------

const T0 = Date.parse("2026-12-06T00:00:00Z");

/** minIntervalMs = 0 supaya tes non-throttle tidak terhalang batas laju. */
function setup(sink, { minIntervalMs = 0, dir } = {}) {
  let t = T0;
  const store = new Store(dir ?? mk());
  const clock = () => t;
  const queue = createQueue(store, { maxAttempts: 3, now: clock });
  const throttle = createThrottle(store, { minIntervalMs, now: clock });
  const worker = createWorker({ store, queue, throttle, getSink: () => sink, intervalMs: 0, now: clock });
  return { store, queue, throttle, worker, advance: (ms) => (t += ms), now: clock, rebuild: () => setup(sink, { minIntervalMs, dir: store.dir }) };
}

test("worker dry-run: tidak mengirim keluar, meta ditandai dry_run", async () => {
  const { store, queue, worker } = setup(createSink({}));
  await store.init();
  const m = await save(store);
  const { job } = await queue.enqueue({ submission_id: m.submission_id, rev: m.rev });
  assert.equal(await worker.tickOnce(), 1);
  assert.equal((await store.getJob(job.id)).state, "done");
  const meta = await store.getMeta(m.submission_id, m.rev);
  assert.equal(meta.submission.state, "dry_run");
  assert.equal((await store.getJob(job.id)).result.dry_run, true);
});

test("penjadwalan: run_at di masa depan tidak jalan sebelum waktunya; bisa dibatalkan; tidak digandakan", async () => {
  const { store, queue, worker, advance, now } = setup(createSink({}));
  await store.init();
  const m = await save(store);
  const { job } = await queue.enqueue({ submission_id: m.submission_id, rev: m.rev, runAt: now() + 3_600_000 });
  assert.equal((await queue.enqueue({ submission_id: m.submission_id, rev: m.rev })).deduped, true);
  assert.equal(await worker.tickOnce(), 0);
  advance(3_600_001);
  assert.equal(await worker.tickOnce(), 1);
  assert.equal((await store.getJob(job.id)).state, "done");

  const m2 = await save(store, "SUB-000002");
  const j2 = (await queue.enqueue({ submission_id: m2.submission_id, rev: m2.rev, runAt: now() + 1000 })).job;
  assert.equal((await queue.cancel(j2.id)).job.state, "cancelled");
  advance(5000);
  assert.equal(await worker.tickOnce(), 0);
  assert.equal((await queue.cancel(job.id)).conflict, true); // sudah done
});

test("recover: job yang tertinggal running dikembalikan ke pending", async () => {
  const { store, queue } = setup(createSink({}));
  await store.init();
  const m = await save(store);
  const { job } = await queue.enqueue({ submission_id: m.submission_id, rev: m.rev });
  await queue.claimDue(); // -> running (simulasi crash di tengah)
  assert.equal((await store.getJob(job.id)).state, "running");
  assert.equal(await queue.recover(), 1);
  assert.equal((await store.getJob(job.id)).state, "pending");
});

test("dossier dihapus sebelum job jalan -> job failed, tidak dicoba ulang", async () => {
  const { store, queue, worker } = setup(createSink({}));
  await store.init();
  const m = await save(store);
  const { job } = await queue.enqueue({ submission_id: m.submission_id, rev: m.rev });
  await store.deleteDossier(m.submission_id);
  await worker.tickOnce();
  const j = await store.getJob(job.id);
  assert.equal(j.state, "failed");
  assert.match(j.last_error, /tidak ditemukan/);
});

// ---- sink webhook (server tiruan lokal) ------------------------------------

function mockServer(statuses, headersByIndex = {}) {
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      seen.push({ headers: req.headers, body: Buffer.concat(chunks) });
      const idx = Math.min(seen.length - 1, statuses.length - 1);
      res.statusCode = statuses[idx];
      for (const [k, v] of Object.entries(headersByIndex[idx] ?? {})) res.setHeader(k, v);
      res.end(`balasan ${res.statusCode}`);
    });
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve({ seen, url: `http://127.0.0.1:${server.address().port}/submit`, close: () => server.close() })),
  );
}

test("webhook: multipart berisi meta+claims+PDF, header auth dan idempotency-key", async () => {
  const srv = await mockServer([200]);
  const sink = createSink({ SUBMIT_SINK: "webhook", SUBMIT_URL: srv.url, SUBMIT_ALLOW_HTTP: "true", SUBMIT_TOKEN: "tok123" });
  const { store, queue, worker } = setup(sink);
  await store.init();
  const m = await save(store);
  await queue.enqueue({ submission_id: m.submission_id, rev: m.rev });
  await worker.tickOnce();
  srv.close();

  assert.equal(srv.seen.length, 1);
  const { headers, body } = srv.seen[0];
  assert.match(headers["content-type"], /^multipart\/form-data; boundary=/);
  assert.equal(headers.authorization, "Bearer tok123");
  assert.equal(headers["idempotency-key"], `${m.submission_id}:${m.rev}`);
  const text = body.toString("latin1");
  for (const part of ['name="meta"', 'name="claims"', 'name="dossier"', "%PDF-1.4 fake"]) assert.ok(text.includes(part), part);
  assert.equal((await store.getMeta(m.submission_id, m.rev)).submission.state, "submitted");
});

test("webhook: 5xx diulang dengan backoff lalu berhasil; 4xx langsung failed; token tidak bocor ke data job", async () => {
  const srv = await mockServer([500, 200, 400]);
  const sink = createSink({ SUBMIT_SINK: "webhook", SUBMIT_URL: srv.url, SUBMIT_ALLOW_HTTP: "true", SUBMIT_TOKEN: "rahasia-xyz" });
  const { store, queue, worker, advance, now } = setup(sink);
  await store.init();
  const m = await save(store);
  const { job } = await queue.enqueue({ submission_id: m.submission_id, rev: m.rev });

  await worker.tickOnce(); // 500 -> pending, dijadwalkan ulang
  let j = await store.getJob(job.id);
  assert.equal(j.state, "pending");
  assert.equal(j.attempts, 1);
  assert.equal(Date.parse(j.run_at), now() + 30_000);
  assert.equal(await worker.tickOnce(), 0); // belum waktunya

  advance(30_001);
  await worker.tickOnce(); // 200
  j = await store.getJob(job.id);
  assert.equal(j.state, "done");
  assert.equal(j.attempts, 2);

  const m2 = await save(store, "SUB-000002");
  const j2 = (await queue.enqueue({ submission_id: m2.submission_id, rev: m2.rev })).job;
  await worker.tickOnce(); // 400 -> permanen
  const f = await store.getJob(j2.id);
  assert.equal(f.state, "failed");
  assert.equal(f.attempts, 1);
  srv.close();

  const all = JSON.stringify(await store.listJobs()) + JSON.stringify(await store.listDossiers());
  assert.ok(!all.includes("rahasia-xyz"));
});

test("konfigurasi sink: webhook tanpa URL / http tanpa izin ditolak; sink tak dikenal ditolak", () => {
  assert.throws(() => createSink({ SUBMIT_SINK: "webhook" }), /SUBMIT_URL/);
  assert.throws(() => createSink({ SUBMIT_SINK: "webhook", SUBMIT_URL: "http://example.com" }), /https/);
  assert.throws(() => createSink({ SUBMIT_SINK: "ftp" }), /tidak dikenal/);
  assert.equal(createSink({}).name, "dry-run");
  assert.ok(new SinkError("x").retryable);
});

// ---- API ------------------------------------------------------------------

test("API: render+simpan, daftar, unduh PDF, jadwalkan, jalankan worker, hapus", async () => {
  const dataDir = mk();
  const app = buildServer({ dataDir, workerIntervalMs: 0 });
  after(() => app.close());

  const created = await app.inject({ method: "POST", url: "/v1/dossiers", payload: example() });
  assert.equal(created.statusCode, 201);
  const c = created.json();
  assert.equal(c.submission_id, "SUB-000123");
  assert.equal(c.submission.state, "not_submitted");
  assert.ok(c.pages >= 8);
  assert.equal(c.claims.length, 11);

  const list = (await app.inject({ method: "GET", url: "/v1/dossiers" })).json();
  assert.equal(list.items[0].submission_id, "SUB-000123");

  const pdf = await app.inject({ method: "GET", url: c.links.pdf });
  assert.equal(pdf.statusCode, 200);
  assert.equal(pdf.headers["content-type"], "application/pdf");
  assert.equal(pdf.rawPayload.subarray(0, 5).toString(), "%PDF-");
  assert.equal(sha256(pdf.rawPayload), c.sha256);
  assert.equal(pdf.headers["x-rev"], c.rev);

  const claims = await app.inject({ method: "GET", url: c.links.claims });
  assert.equal(claims.json().submission_id, "SUB-000123");

  // jadwalkan di masa depan -> tidak jalan; lalu kirim sekarang -> dry-run
  const future = new Date(Date.now() + 3600_000).toISOString().replace("Z", "+00:00");
  const sched = await app.inject({ method: "POST", url: `/v1/dossiers/SUB-000123/submit?run_at=${encodeURIComponent(future)}` });
  assert.equal(sched.statusCode, 202);
  assert.equal(await app.worker.tickOnce(), 0);
  const again = await app.inject({ method: "POST", url: "/v1/dossiers/SUB-000123/submit" });
  assert.equal(again.statusCode, 200);
  assert.equal(again.json().deduped, true);

  const cancel = await app.inject({ method: "DELETE", url: `/v1/jobs/${sched.json().job.id}` });
  assert.equal(cancel.json().state, "cancelled");
  const now = await app.inject({ method: "POST", url: "/v1/dossiers/SUB-000123/submit" });
  assert.equal(now.statusCode, 202);
  assert.equal(await app.worker.tickOnce(), 1);
  const after1 = (await app.inject({ method: "GET", url: "/v1/dossiers/SUB-000123" })).json();
  assert.equal(after1.submission.state, "dry_run");

  const worker = (await app.inject({ method: "GET", url: "/v1/worker" })).json();
  assert.equal(worker.sink, "dry-run");
  assert.equal(worker.succeeded, 1);
  const storage = (await app.inject({ method: "GET", url: "/v1/storage" })).json();
  assert.equal(storage.writable, true);
  assert.equal(storage.durable, false); // direktori tes bukan volume ter-mount
  assert.ok(storage.warning);

  const del = await app.inject({ method: "DELETE", url: "/v1/dossiers/SUB-000123" });
  assert.equal(del.json().deleted_revisions, 1);
  assert.equal((await app.inject({ method: "GET", url: c.links.pdf })).statusCode, 404);
});

test("API: parameter berbahaya/tak valid dan rute tak dikenal -> error berstruktur", async () => {
  const app = buildServer({ dataDir: mk(), workerIntervalMs: 0 });
  after(() => app.close());
  const bad = await app.inject({ method: "GET", url: "/v1/dossiers/..%2F..%2Fetc%2Fpasswd/pdf" });
  assert.ok([400, 404].includes(bad.statusCode));
  assert.ok(bad.json().code);
  const lower = await app.inject({ method: "GET", url: "/v1/dossiers/sub-1" });
  assert.equal(lower.statusCode, 400);
  assert.equal(lower.json().code, "invalid_id");
  const rev = await app.inject({ method: "GET", url: "/v1/dossiers/SUB-1?rev=../x" });
  assert.equal(rev.json().code, "invalid_rev");
  const nf = await app.inject({ method: "GET", url: "/v1/dossiers/SUB-999" });
  assert.equal(nf.statusCode, 404);
  assert.equal(nf.json().code, "not_found");
  const route = await app.inject({ method: "GET", url: "/tidak-ada" });
  assert.equal(route.statusCode, 404);
  assert.ok(route.json().hint);
  const runAt = await app.inject({ method: "POST", url: "/v1/dossiers/SUB-1/submit?run_at=besok" });
  assert.equal(runAt.json().code, "invalid_run_at");
});

test("swagger: teks biasa untuk agent ada di HTML", async () => {
  const app = buildServer({ dataDir: mk(), workerIntervalMs: 0 });
  after(() => app.close());
  const html = (await app.inject({ method: "GET", url: "/swagger" })).body;
  assert.match(html, /<noscript>[\s\S]*llms\.txt[\s\S]*openapi\.json/);
  assert.match(html, /rel="alternate" type="application\/json" href="openapi\.json"/);
});

// ---- batas laju: 1 submission per 5 menit ------------------------------------

const FIVE_MIN = 300_000;
async function queued(env, n = 3, opts = {}) {
  const ctx = setup(createSink(env), { minIntervalMs: FIVE_MIN, ...opts });
  await ctx.store.init();
  const jobs = [];
  for (let i = 1; i <= n; i++) {
    const m = await save(ctx.store, `SUB-00000${i}`);
    jobs.push((await ctx.queue.enqueue({ submission_id: m.submission_id, rev: m.rev, runAt: T0 + i })).job);
  }
  ctx.advance(10); // semua jatuh tempo
  return { ...ctx, jobs };
}

test("laju: hanya 1 pengiriman per 5 menit untuk SEMUA dossier; sisanya tetap pending", async () => {
  const { store, worker, advance, jobs } = await queued({});
  assert.equal(await worker.tickOnce(), 1); // pertama langsung
  assert.equal(await worker.tickOnce(), 0); // diblokir
  assert.equal((await store.getJob(jobs[1].id)).state, "pending");
  advance(FIVE_MIN - 1);
  assert.equal(await worker.tickOnce(), 0); // 1 ms sebelum jendela terbuka
  advance(1);
  assert.equal(await worker.tickOnce(), 1);
  assert.equal(await worker.tickOnce(), 0);
  advance(FIVE_MIN);
  assert.equal(await worker.tickOnce(), 1);
  assert.deepEqual((await store.listJobs()).map((j) => j.state), ["done", "done", "done"]);
  // urutan kirim = urutan run_at (yang tertua dulu)
  const sentAt = (await store.listJobs()).sort((a, b) => a.run_at.localeCompare(b.run_at)).map((j) => j.updated_at);
  assert.ok(sentAt[0] < sentAt[1] && sentAt[1] < sentAt[2]);
});

test("laju: restart proses tidak membuka jendela baru (state disimpan di DATA_DIR)", async () => {
  const first = await queued({});
  assert.equal(await first.worker.tickOnce(), 1);
  first.advance(60_000);
  const second = first.rebuild(); // proses baru, penyimpanan sama
  await second.store.init();
  second.advance(first.now() - T0); // jam yang sama
  assert.equal(await second.worker.tickOnce(), 0);
  second.advance(FIVE_MIN - 60_000);
  assert.equal(await second.worker.tickOnce(), 1);
});

test("laju: percobaan yang GAGAL tetap memakai jendela; retry tidak menyalip batas", async () => {
  const srv = await mockServer([500, 200, 200]);
  const { store, worker, advance, jobs } = await queued(
    { SUBMIT_SINK: "webhook", SUBMIT_URL: srv.url, SUBMIT_ALLOW_HTTP: "true" },
    2,
  );
  assert.equal(await worker.tickOnce(), 1); // job 1 -> 500, dijadwalkan ulang +30 dtk
  assert.equal((await store.getJob(jobs[0].id)).state, "pending");
  advance(31_000); // backoff job 1 lewat, tapi jendela 5 menit belum
  assert.equal(await worker.tickOnce(), 0);
  assert.equal(srv.seen.length, 1);
  advance(FIVE_MIN);
  await worker.tickOnce(); // job 2 (due lebih dulu daripada retry job 1)
  advance(FIVE_MIN);
  await worker.tickOnce();
  srv.close();
  assert.equal(srv.seen.length, 3);
  assert.deepEqual((await store.listJobs()).map((j) => j.state), ["done", "done"]);
});

test("laju: 429 + Retry-After lebih panjang dari interval menunda semua pengiriman", async () => {
  const srv = await mockServer([429, 200, 200], { 0: { "retry-after": "900" } });
  const { store, throttle, worker, advance, now, jobs } = await queued(
    { SUBMIT_SINK: "webhook", SUBMIT_URL: srv.url, SUBMIT_ALLOW_HTTP: "true" },
    2,
  );
  await worker.tickOnce(); // 429
  const j1 = await store.getJob(jobs[0].id);
  assert.equal(j1.state, "pending");
  assert.ok(Date.parse(j1.run_at) >= now() + 900_000);
  assert.equal((await throttle.check()).waitMs, 900_000);

  advance(FIVE_MIN + 1000); // lewat interval, belum lewat Retry-After
  assert.equal(await worker.tickOnce(), 0);
  advance(FIVE_MIN * 2 + 1000); // total > 900 dtk
  assert.equal(await worker.tickOnce(), 1);
  srv.close();
  assert.equal(srv.seen.length, 2);
});

test("laju: job tanpa dossier tidak memakai jendela (tidak ada pengiriman nyata)", async () => {
  const { store, worker, jobs } = await queued({}, 2);
  await store.deleteDossier("SUB-000001"); // job 1 yatim
  assert.equal(await worker.tickOnce(), 2); // job 1 gagal tanpa kirim, job 2 terkirim di tick yang sama
  assert.equal((await store.getJob(jobs[0].id)).state, "failed");
  assert.equal((await store.getJob(jobs[1].id)).state, "done");
});

test("parseRetryAfter: detik, tanggal HTTP, tidak valid, dan batas 1 jam", () => {
  assert.equal(parseRetryAfter("120"), 120_000);
  assert.equal(parseRetryAfter(new Date(1_000_000 + 60_000).toUTCString(), 1_000_000), 60_000);
  assert.equal(parseRetryAfter("abc"), null);
  assert.equal(parseRetryAfter(""), null);
  assert.equal(parseRetryAfter("0"), null);
  assert.equal(parseRetryAfter("999999"), 3_600_000);
});

test("API: bawaan 5 menit, estimasi waktu kirim tiap job bertambah per interval, /v1/worker melapor", async () => {
  const app = buildServer({ dataDir: mk(), workerIntervalMs: 0 });
  after(() => app.close());
  const ids = [];
  for (const id of ["SUB-000001", "SUB-000002"]) {
    const p = JSON.parse(readFileSync(new URL("../examples/minimal.json", import.meta.url)));
    p.submission_id = id;
    const r = await app.inject({ method: "POST", url: "/v1/dossiers", payload: p });
    assert.equal(r.statusCode, 201);
    ids.push(id);
  }
  const a = (await app.inject({ method: "POST", url: `/v1/dossiers/${ids[0]}/submit` })).json();
  await new Promise((r) => setTimeout(r, 20));
  const b = (await app.inject({ method: "POST", url: `/v1/dossiers/${ids[1]}/submit` })).json();
  assert.equal(a.min_interval_seconds, 300);
  const gap = Date.parse(b.estimated_submit_at) - Date.parse(a.estimated_submit_at);
  assert.ok(gap >= 299_000 && gap <= 301_000, `selisih estimasi ${gap}`);

  const w0 = (await app.inject({ method: "GET", url: "/v1/worker" })).json();
  assert.equal(w0.min_interval_seconds, 300);
  assert.equal(w0.can_submit_now, true);
  assert.equal(w0.pending_jobs, 2);

  assert.equal(await app.worker.tickOnce(), 1); // hanya satu dari dua
  const w1 = (await app.inject({ method: "GET", url: "/v1/worker" })).json();
  assert.equal(w1.can_submit_now, false);
  assert.equal(w1.pending_jobs, 1);
  const wait = Date.parse(w1.next_submit_allowed_at) - Date.now();
  assert.ok(wait > 290_000 && wait <= 300_000, `tunggu ${wait}`);
  assert.equal(await app.worker.tickOnce(), 0);
});
