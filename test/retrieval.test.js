import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { buildServer } from "../src/server.js";

const dirs = [];
const mk = () => (dirs.push(mkdtempSync(join(tmpdir(), "dossier-rt-"))), dirs.at(-1));
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

/** Server dengan jam palsu yang maju 1 menit tiap simpan, supaya urutan rev deterministik. */
async function server(extra = {}) {
  const app = buildServer({ dataDir: mk(), workerIntervalMs: 0, ...extra });
  after(() => app.close());
  await app.ready();
  let t = Date.parse("2026-12-06T00:00:00Z");
  app.store._now = () => new Date((t += 60_000));
  const put = (id, team = "Tim") =>
    app.store.saveDossier({
      submission_id: id,
      pdf: Buffer.from(`%PDF-1.4 isi-${id}`),
      payload: "{}",
      claimsText: `{"id":"${id}"}\n`,
      meta: { seed_domain: `${id.toLowerCase()}.test`, team, category_code: "judol", pages: 3, total_points: 5, capped_points: 5, claims: [] },
    });
  return { app, put };
}
const get = (app, url, headers = {}) => app.inject({ method: "GET", url, headers });

test("daftar: nomor urut 1 = tertua, order=desc membalik tampilan tapi nomor tetap, offset/limit", async () => {
  const { app, put } = await server();
  await put("SUB-AAA");
  await put("SUB-BBB");
  await put("SUB-CCC");
  const asc = (await get(app, "/v1/dossiers")).json();
  assert.equal(asc.total, 3);
  assert.deepEqual(asc.items.map((i) => [i.no, i.submission_id]), [[1, "SUB-AAA"], [2, "SUB-BBB"], [3, "SUB-CCC"]]);
  const desc = (await get(app, "/v1/dossiers?order=desc")).json();
  assert.deepEqual(desc.items.map((i) => [i.no, i.submission_id]), [[3, "SUB-CCC"], [2, "SUB-BBB"], [1, "SUB-AAA"]]);
  const page = (await get(app, "/v1/dossiers?offset=1&limit=1")).json();
  assert.deepEqual([page.count, page.total, page.items[0].no], [1, 3, 2]);
  assert.equal((await get(app, "/v1/dossiers?order=zzz")).json().code, "invalid_order");
});

test("nomor stabil: revisi baru dari submission lama tidak memindahkan nomornya; hapus menggeser", async () => {
  const { app, put } = await server();
  await put("SUB-AAA");
  await put("SUB-BBB");
  await put("SUB-AAA"); // revisi ke-2 untuk AAA
  const list = (await get(app, "/v1/dossiers")).json().items;
  assert.deepEqual(list.map((i) => [i.no, i.submission_id, i.revisions]), [[1, "SUB-AAA", 2], [2, "SUB-BBB", 1]]);
  await app.inject({ method: "DELETE", url: "/v1/dossiers/SUB-AAA" });
  assert.deepEqual((await get(app, "/v1/dossiers")).json().items.map((i) => [i.no, i.submission_id]), [[1, "SUB-BBB"]]);
});

test("by-number: ambil yang ke-N, last, di luar rentang, tidak valid; PDF berisi dossier yang benar", async () => {
  const { app, put } = await server();
  const metas = [await put("SUB-AAA"), await put("SUB-BBB"), await put("SUB-CCC")];

  const second = await get(app, "/v1/dossiers/by-number/2");
  assert.equal(second.json().submission_id, "SUB-BBB");
  assert.equal(second.json().no, 2);

  const pdf = await get(app, "/v1/dossiers/by-number/2/pdf");
  assert.equal(pdf.statusCode, 200);
  assert.equal(pdf.rawPayload.toString(), "%PDF-1.4 isi-SUB-BBB");
  assert.equal(pdf.headers["x-submission-id"], "SUB-BBB");
  assert.equal(pdf.headers["x-rev"], metas[1].rev);

  assert.equal((await get(app, "/v1/dossiers/by-number/last")).json().submission_id, "SUB-CCC");
  assert.equal((await get(app, "/v1/dossiers/by-number/1/claims.json")).json().id, "SUB-AAA");

  const out = await get(app, "/v1/dossiers/by-number/4/pdf");
  assert.equal(out.statusCode, 404);
  assert.match(out.json().hint, /ada 3 dossier \(nomor 1\.\.3\)/);
  assert.equal((await get(app, "/v1/dossiers/by-number/0")).statusCode, 404);
  assert.equal((await get(app, "/v1/dossiers/by-number/abc")).json().code, "invalid_number");
  assert.equal((await get(app, "/v1/dossiers/by-number/-1")).json().code, "invalid_number");
});

test("by-number saat kosong: 404 dengan petunjuk", async () => {
  const { app } = await server();
  const r = await get(app, "/v1/dossiers/by-number/1");
  assert.equal(r.statusCode, 404);
  assert.match(r.json().hint, /Belum ada dossier/);
});

test("/ui: terbuka tanpa key, CSP ketat, tanpa sumber eksternal, API tetap butuh key", async () => {
  const { app } = await server({ apiKey: "kunci" });
  const ui = await get(app, "/ui");
  assert.equal(ui.statusCode, 200);
  assert.match(ui.headers["content-security-policy"], /default-src 'none'/);
  assert.match(ui.headers["content-security-policy"], /connect-src 'self'/);
  assert.ok(!/https?:\/\//.test(ui.body.replace(/<code>[^<]*<\/code>/g, "")), "tidak boleh memuat sumber eksternal");
  assert.ok(!ui.body.includes("innerHTML"));
  assert.equal((await get(app, "/v1/dossiers")).statusCode, 401);
  assert.equal((await get(app, "/v1/dossiers", { authorization: "Bearer kunci" })).statusCode, 200);
});

test("/ui di browser: muat daftar, unduh PDF ke-N, key salah ditolak, HTML di data tidak dieksekusi", async (t) => {
  const { app, put } = await server({ apiKey: "kunci" });
  await put("SUB-AAA");
  await put("SUB-BBB", '<img src=x onerror="window.__xss=1">');
  await put("SUB-CCC");
  await app.listen({ port: 0, host: "127.0.0.1" });
  const base = `http://127.0.0.1:${app.server.address().port}`;

  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined, args: ["--no-sandbox"] });
  t.after(() => browser.close());
  const page = await (await browser.newContext({ acceptDownloads: true })).newPage();
  await page.goto(`${base}/ui`);

  // key salah
  await page.fill("#key", "salah");
  await page.click("#load");
  await page.waitForFunction(() => document.querySelector("#err").textContent.length > 0);
  assert.match(await page.textContent("#err"), /API key salah/);

  // key benar
  await page.fill("#key", "kunci");
  await page.click("#load");
  await page.waitForSelector("#body tr");
  assert.equal(await page.locator("#body tr").count(), 3);
  assert.match(await page.textContent("#status"), /3 dossier.*SEMENTARA/);
  assert.match(await page.textContent("#body tr:nth-child(2)"), /<img src=x onerror=/); // tampil sebagai teks
  assert.equal(await page.evaluate(() => window.__xss), undefined);
  assert.equal(await page.locator("#body img").count(), 0);

  // unduh nomor 2 lewat kotak nomor
  await page.fill("#nth", "2");
  const [dl] = await Promise.all([page.waitForEvent("download"), page.click("#nthPdf")]);
  assert.match(dl.suggestedFilename(), /^SUB-BBB-\d{8}T\d{6}Z-[a-f0-9]{4}-dossier\.pdf$/);
  const file = join(mk(), "dl.pdf");
  await dl.saveAs(file);
  assert.equal(readFileSync(file, "utf8"), "%PDF-1.4 isi-SUB-BBB");

  // unduh dari tombol di baris 3
  const [dl2] = await Promise.all([page.waitForEvent("download"), page.click("#body tr:nth-child(3) button:has-text('PDF')")]);
  await dl2.saveAs(file);
  assert.equal(readFileSync(file, "utf8"), "%PDF-1.4 isi-SUB-CCC");
});
