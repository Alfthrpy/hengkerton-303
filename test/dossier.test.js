import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dossierSchema } from "../src/schema.js";
import { scoreClaims, ScoringError } from "../src/scoring.js";
import { inline, formatDateTime } from "../src/format.js";
import { buildServer } from "../src/server.js";

const example = () => JSON.parse(readFileSync(new URL("../examples/contoh-submission.json", import.meta.url)));

test("skor: total 32, cap 20", () => {
  const doc = dossierSchema.parse(example());
  const s = scoreClaims(doc.claims, doc.scoring);
  assert.equal(s.total, 32);
  assert.equal(s.capped, 20);
  assert.equal(s.overCap, true);
});

test("skor: item_code tak dikenal wajib punya points", () => {
  const doc = dossierSchema.parse(example());
  doc.claims[0].item_code = "BARU_X";
  assert.throws(() => scoreClaims(doc.claims, doc.scoring), ScoringError);
});

test("escape: HTML tidak lolos, backtick jadi <code>", () => {
  assert.equal(inline("<b>x</b> `a<b`"), "&lt;b&gt;x&lt;/b&gt; <code>a&lt;b</code>");
});

test("format waktu sesuai offset", () => {
  assert.equal(formatDateTime("2026-12-05T14:20:00+07:00"), "5 Desember 2026, 14:20 WIB");
  assert.equal(formatDateTime("2026-12-05T07:20:00Z"), "5 Desember 2026, 07:20 UTC+0");
});

test("skema: evidence_ref yang tak ada ditolak", () => {
  const bad = example();
  bad.claims[0].evidence_ref = "tidak-ada";
  const r = dossierSchema.safeParse(bad);
  assert.equal(r.success, false);
  assert.match(r.error.issues[0].message, /tidak ada section/);
});

const dataDir = mkdtempSync(join(tmpdir(), "dossier-test-"));
const app = buildServer({ dataDir, workerIntervalMs: 0 });
after(async () => {
  await app.close();
  rmSync(dataDir, { recursive: true, force: true });
});

test("POST /v1/dossier.pdf menghasilkan PDF dan halaman bukti cocok dengan isi PDF", async () => {
  const res = await app.inject({ method: "POST", url: "/v1/dossier.pdf", payload: example() });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers["content-type"], "application/pdf");
  const buf = res.rawPayload;
  assert.equal(buf.subarray(0, 5).toString(), "%PDF-");

  const dir = mkdtempSync(join(tmpdir(), "dossier-"));
  const file = join(dir, "d.pdf");
  writeFileSync(file, buf);
  const pages = Number(res.headers["x-pages"]);
  const textOf = (p) => execFileSync("pdftotext", ["-f", String(p), "-l", String(p), file, "-"], { encoding: "utf8" });

  // claims.json di PDF harus identik dengan endpoint claims.json
  const claims = await app.inject({ method: "POST", url: "/v1/claims.json", payload: example() });
  const parsed = JSON.parse(claims.body);
  const find = (re) => { for (let p = 1; p <= pages; p++) if (re.test(textOf(p))) return p; };
  const expected = {
    EVID_BASIC: find(/2\. Bukti situs aktif/),
    LINK_ALT: find(/Screenshot 02/),
    KLASTER_3: find(/4\. Klaster operator/),
    PAY_VA: find(/Screenshot 03/),
    ADS_NETWORK: find(/6\. Jaringan iklan/),
    DEEP_ENV: find(/9\. Pemeriksaan lebih dalam/),
    ACT_TICKET: find(/Screenshot 06/),
  };
  for (const [code, page] of Object.entries(expected)) {
    assert.equal(parsed.claims.find((c) => c.item_code === code).evidence_page, page, code);
  }
  // kolom "Bukti" di sampul memakai angka yang sama
  assert.match(textOf(1), new RegExp(`Hal\\. ${expected.ACT_TICKET}`));
  // claims.json yang tercetak di dokumen memuat angka yang sama dengan endpoint
  const printed = textOf(find(/1\. Blok klaim terstruktur/));
  for (const c of parsed.claims) assert.ok(printed.includes(`"evidence_page": ${c.evidence_page}`));
});

test("input tidak valid -> 400 dengan daftar masalah", async () => {
  const res = await app.inject({ method: "POST", url: "/v1/dossier.pdf", payload: { foo: 1 } });
  assert.equal(res.statusCode, 400);
  assert.ok(res.json().issues.length > 0);
});

test("contoh payload di examples/ valid", () => {
  for (const f of ["contoh-submission.json", "minimal.json"]) {
    const r = dossierSchema.safeParse(JSON.parse(readFileSync(new URL(`../examples/${f}`, import.meta.url))));
    assert.ok(r.success, f);
  }
});

test("OpenAPI memuat semua endpoint dan skema payload", async () => {
  const res = await app.inject({ method: "GET", url: "/openapi.json" });
  assert.equal(res.statusCode, 200);
  const spec = res.json();
  assert.equal(spec.openapi, "3.1.0");
  for (const p of ["/v1/dossier.pdf", "/v1/claims.json", "/v1/dossier", "/v1/dossier.html"]) assert.ok(spec.paths[p], p);
  assert.ok(spec.components.schemas.Dossier.properties.submission_id);
  const ui = await app.inject({ method: "GET", url: "/swagger" });
  assert.match(ui.body, /SwaggerUIBundle/);
});

test("agent: /v1/validate dry-run, /v1/item-codes, /llms.txt, error berstruktur", async () => {
  const ok = await app.inject({ method: "POST", url: "/v1/validate", payload: example() });
  assert.equal(ok.statusCode, 200);
  assert.deepEqual([ok.json().valid, ok.json().total_points, ok.json().capped_points], [true, 32, 20]);

  const codes = (await app.inject({ method: "GET", url: "/v1/item-codes" })).json();
  assert.ok(codes.items.some((i) => i.item_code === "PAY_BANK" && i.points === 4));

  const llms = await app.inject({ method: "GET", url: "/llms.txt" });
  assert.match(llms.headers["content-type"], /text\/plain/);
  assert.match(llms.body, /POST \/v1\/validate/);
  assert.match(llms.body, /"submission_id": "SUB-000001"/);

  // field tak dikenal ditolak (strict) dan error punya code + hint
  const typo = example();
  typo.claims[0].evidence_page = 3;
  const bad = await app.inject({ method: "POST", url: "/v1/validate", payload: typo });
  assert.equal(bad.statusCode, 400);
  assert.equal(bad.json().code, "invalid_payload");
  assert.ok(bad.json().hint);
  assert.ok(bad.json().issues.some((i) => /evidence_page/.test(i.message)));

  const unk = example();
  unk.claims[0].item_code = "BARU_X";
  const r422 = await app.inject({ method: "POST", url: "/v1/validate", payload: unk });
  assert.equal(r422.statusCode, 422);
  assert.equal(r422.json().code, "unknown_item_code");

  const badJson = await app.inject({ method: "POST", url: "/v1/validate", headers: { "content-type": "application/json" }, payload: "{oops" });
  assert.equal(badJson.statusCode, 400);
  assert.equal(badJson.json().code, "invalid_json");
});

test("GET /v1/example: payload contoh valid, kind tidak dikenal ditolak", async (t) => {
  const app = await buildServer({ apiKey: "k", dataDir: mkdtempSync(join(tmpdir(), "ex-")) });
  t.after(() => app.close());
  const h = { authorization: "Bearer k" };
  for (const kind of ["full", "minimal", undefined]) {
    const res = await app.inject({ method: "GET", url: `/v1/example${kind ? `?kind=${kind}` : ""}`, headers: h });
    assert.equal(res.statusCode, 200);
    assert.equal(dossierSchema.safeParse(res.json()).success, true, `kind=${kind}`);
    const v = await app.inject({ method: "POST", url: "/v1/validate", headers: h, payload: res.json() });
    assert.equal(v.json().valid, true);
  }
  const bad = await app.inject({ method: "GET", url: "/v1/example?kind=x", headers: h });
  assert.equal(bad.statusCode, 400);
  assert.equal(bad.json().code, "invalid_query");
  const llms = await app.inject({ method: "GET", url: "/llms.txt" });
  assert.match(llms.body, /GET \/v1\/example/);
  assert.doesNotMatch(llms.body, /ada di repo/);
});
