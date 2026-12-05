// Tes untuk checklist audit: validasi ketat input, aturan skor, peringatan katalog, bagian Metode, kompresi gambar.
process.env.PDF_SOFT_BYTES = String(1_500_000);

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync, crc32 } from "node:zlib";
import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { dossierSchema } from "../src/schema.js";
import { scoreClaims, ScoringError } from "../src/scoring.js";

const { buildServer } = await import("../src/server.js");
const { closeBrowser } = await import("../src/render.js");
after(() => closeBrowser());

const example = () => JSON.parse(readFileSync(new URL("../examples/contoh-submission.json", import.meta.url)));
const minimal = () => JSON.parse(readFileSync(new URL("../examples/minimal.json", import.meta.url)));
const issuePaths = (doc) => {
  const r = dossierSchema.safeParse(doc);
  return r.success ? [] : r.error.issues.map((i) => i.path.join("."));
};
const mkApp = () => buildServer({ dataDir: mkdtempSync(join(tmpdir(), "audit-")), workerIntervalMs: 0 });

// ---- 2. validasi ketat input -------------------------------------------------

test("seed_domain: hanya satu domain huruf kecil tanpa skema/www/path/port", () => {
  for (const ok of ["contoh-slot123.xyz", "a.b.co.id", "xn--p1ai.example", "judi.online"]) {
    const d = minimal();
    d.seed_domain = ok;
    assert.deepEqual(issuePaths(d), [], ok);
  }
  for (const bad of ["http://x.com", "https://x.com", "www.x.com", "x.com/path", "x.com:8080", "X.COM", "x.com ", "x", "a..com", "-x.com", "x_y.com", "a.com,b.com"]) {
    const d = minimal();
    d.seed_domain = bad;
    assert.ok(issuePaths(d).includes("seed_domain"), `harus ditolak: ${bad}`);
  }
});

test("category.code: hanya judol|penipuan|ilegal_lain|tidak_yakin", () => {
  for (const code of ["judol", "penipuan", "ilegal_lain", "tidak_yakin"]) {
    const d = minimal();
    d.category.code = code;
    assert.deepEqual(issuePaths(d), [], code);
  }
  for (const bad of ["JUDOL", "judi", "", "lainnya"]) {
    const d = minimal();
    d.category.code = bad;
    assert.ok(issuePaths(d).includes("category.code"), bad);
  }
});

test("found_at vs submitted_at: tidak setelah submit, maks 24 jam sebelum, tidak di masa depan", () => {
  const at = (found, submitted) => {
    const d = minimal();
    d.found_at = found;
    d.submitted_at = submitted;
    return issuePaths(d);
  };
  assert.deepEqual(at("2026-12-05T14:20:00+07:00", "2026-12-05T15:02:00+07:00"), []);
  assert.deepEqual(at("2026-12-04T15:02:00+07:00", "2026-12-05T15:02:00+07:00"), [], "tepat 24 jam diizinkan");
  assert.ok(at("2026-12-04T15:01:59+07:00", "2026-12-05T15:02:00+07:00").includes("found_at"), "24 jam + 1 detik");
  assert.ok(at("2026-12-05T15:03:00+07:00", "2026-12-05T15:02:00+07:00").includes("found_at"), "setelah submit");
  const future = new Date(Date.now() + 3_600_000).toISOString();
  assert.ok(at(future, future).includes("found_at"), "masa depan");
});

test("ai_used wajib minimal 1 entri", () => {
  const d = minimal();
  d.ai_used = [];
  assert.ok(issuePaths(d).includes("ai_used"));
  delete d.ai_used;
  assert.ok(issuePaths(d).includes("ai_used"));
  d.ai_used = [""];
  assert.ok(issuePaths(d).some((p) => p.startsWith("ai_used")));
});

test("item_code di luar katalog: peringatan jelas; strict_catalog = ditolak", async (t) => {
  const app = await mkApp();
  t.after(() => app.close());
  const d = minimal();
  d.claims.push({ item_code: "KODE_ASING", basis: "uji", points: 2, evidence_ref: "ss-01" });
  const ok = await app.inject({ method: "POST", url: "/v1/validate", payload: d });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.json().warnings.length, 1);
  assert.equal(ok.json().warnings[0].code, "unknown_item_code");
  assert.equal(ok.json().warnings[0].path, "claims.1.item_code");
  assert.match(ok.json().warnings[0].message, /KODE_ASING/);

  d.scoring = { strict_catalog: true };
  const strict = await app.inject({ method: "POST", url: "/v1/validate", payload: d });
  assert.equal(strict.statusCode, 422);
  assert.equal(strict.json().code, "unknown_item_code");

  const clean = await app.inject({ method: "POST", url: "/v1/validate", payload: minimal() });
  assert.deepEqual(clean.json().warnings, []);
});

// ---- 3. logika skor ---------------------------------------------------------

const sc = (items, scoring = {}) =>
  scoreClaims(items.map(([item_code, points]) => ({ item_code, points, basis: "x", evidence_ref: "e" })), {
    cap_per_cluster: 20,
    ...scoring,
  });
const eff = (r) => Object.fromEntries(r.claims.map((c) => [c.item_code, c.effective_points]));

test("cap per klaster memotong total efektif", () => {
  const r = sc([["PAY_BANK", 4], ["PAY_QRIS", 4], ["PAY_VA", 4], ["ADS_NETWORK", 3], ["ADS_REDIRECT", 3], ["DEEP_ENV", 3], ["EVID_BASIC", 1], ["KLASTER_3", 3]]);
  assert.equal(r.total, 25);
  assert.equal(r.capped, 20);
  assert.equal(r.overCap, true);
  assert.equal(sc([["EVID_BASIC", 1]], { cap_per_cluster: 5 }).capped, 1);
});

test("kelas JURI bernilai 0 tanpa item AUTO; bernilai penuh bila ada AUTO", () => {
  const without = sc([["PAY_DOSSIER", 3], ["PAY_BANK", 4]]); // PAY_BANK = SEMI, bukan AUTO
  assert.equal(eff(without).PAY_DOSSIER, 0);
  assert.equal(eff(without).PAY_BANK, 4);
  assert.match(without.claims[0].adjustment, /JURI/);
  const withAuto = sc([["PAY_DOSSIER", 3], ["EVID_BASIC", 1]]);
  assert.equal(eff(withAuto).PAY_DOSSIER, 3);
  assert.equal(eff(sc([["ACT_AD", 3]])).ACT_AD, 0);
  assert.equal(eff(sc([["ACT_FULL", 4]])).ACT_FULL, 0);
});

test("item 5 poin bernilai 0 tanpa item valid 1-4 poin", () => {
  assert.equal(sc([["ACT_ACK", 5]]).total, 0);
  assert.equal(eff(sc([["ACT_ACK", 5], ["EVID_BASIC", 1]])).ACT_ACK, 5);
  assert.equal(eff(sc([["ACT_ACK", 5], ["EVID_BASIC", 0]])).ACT_ACK, 0, "item 0 poin bukan item valid 1-4");
  // 5 poin JURI tanpa AUTO: JURI dinolkan lebih dulu, lalu tidak ada pendukung 1-4 selain 5 itu sendiri
  assert.equal(sc([["ACT_FULL", 5]]).total, 0);
});

test("kelompok ACT_* tidak dijumlahkan: hanya nilai tertinggi", () => {
  const r = sc([["EVID_BASIC", 1], ["ACT_TICKET", 3], ["ACT_ACK", 2], ["ACT_BLOCK", 4], ["ACT_NXDOMAIN", 1]]);
  assert.deepEqual(eff(r), { EVID_BASIC: 1, ACT_TICKET: 0, ACT_ACK: 0, ACT_BLOCK: 4, ACT_NXDOMAIN: 0 });
  assert.equal(r.total, 5);
  assert.match(r.claims[1].adjustment, /ACT_BLOCK/);
  // seri: yang pertama dipertahankan
  const tie = sc([["EVID_BASIC", 1], ["ACT_TICKET", 3], ["ACT_ADUAN", 3]]);
  assert.deepEqual([eff(tie).ACT_TICKET, eff(tie).ACT_ADUAN], [3, 0]);
});

test("kode tak dikenal tanpa points tetap ScoringError", () => {
  assert.throws(() => scoreClaims([{ item_code: "ZZZ", basis: "x", evidence_ref: "e" }], { cap_per_cluster: 20 }), ScoringError);
});

test("/v1/validate melaporkan poin efektif dan penyesuaian", async (t) => {
  const app = await mkApp();
  t.after(() => app.close());
  const d = minimal();
  d.claims = [
    { item_code: "EVID_BASIC", basis: "a", evidence_ref: "ss-01" },
    { item_code: "ACT_TICKET", basis: "b", evidence_ref: "ss-01" },
    { item_code: "ACT_FULL", basis: "c", points: 5, evidence_ref: "ss-01" },
  ];
  const r = (await app.inject({ method: "POST", url: "/v1/validate", payload: d })).json();
  // ACT_FULL (JURI) valid karena ada AUTO; ACT_TICKET kalah dari ACT_FULL (5 > 3); item 5 poin valid karena ada EVID_BASIC (1)
  assert.equal(r.declared_points, 9);
  assert.equal(r.total_points, 6);
  assert.equal(r.claims[1].effective_points, 0);
  assert.match(r.claims[1].adjustment, /ACT_FULL/);
  assert.equal(r.claims[2].adjustment, null);
});

// ---- 4. Metode + kompresi gambar ------------------------------------------------

test("bagian Metode otomatis memuat alat dan ai_used", async (t) => {
  const app = await mkApp();
  t.after(() => app.close());
  const d = example();
  d.ai_role = "Model membantu menyusun ringkasan; temuan diverifikasi tim.";
  const html = (await app.inject({ method: "POST", url: "/v1/dossier.html", payload: d })).body;
  const i = html.indexOf(">Metode</h2>");
  assert.ok(i > 0, "ada heading Metode");
  const seg = html.slice(i, i + 900);
  assert.match(seg, /deepseek\/deepseek-v4\.1-flash/);
  assert.match(seg, /curl/);
  assert.match(seg, /diverifikasi tim/);
  assert.ok(i < html.indexOf("1. Blok klaim terstruktur"), "Metode tampil sebelum blok claims.json");
});

function noisePng(w, h) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) randomBytes(w * 3).copy(raw, y * (w * 3 + 1) + 1);
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw, { level: 0 })), chunk("IEND", Buffer.alloc(0))]);
}

test("gambar besar dikompres otomatis; PDF turun di bawah ambang dan teks tetap terbaca", async (t) => {
  const app = await mkApp();
  t.after(() => app.close());
  const d = minimal();
  const png = noisePng(1600, 1200); // ~5.7 MB, derau tidak bisa dikompres lossless
  d.sections[0].blocks.find((b) => b.type === "screenshot").image = `data:image/png;base64,${png.toString("base64")}`;
  const res = await app.inject({ method: "POST", url: "/v1/dossier", payload: d });
  assert.equal(res.statusCode, 200, res.body.slice(0, 300));
  const body = res.json();
  assert.ok(body.images_compressed >= 1, `images_compressed=${body.images_compressed}`);
  const pdf = Buffer.from(body.pdf_base64, "base64");
  assert.equal(pdf.length, body.pdf_bytes);
  assert.ok(pdf.length < png.length, `PDF ${pdf.length} harus lebih kecil dari PNG asli ${png.length}`);
  const dir = mkdtempSync(join(tmpdir(), "cmp-"));
  const file = join(dir, "d.pdf");
  (await import("node:fs")).writeFileSync(file, pdf);
  const text = execFileSync("pdftotext", [file, "-"]).toString();
  assert.match(text, /Dossier Temuan/);
  assert.match(text, /Situs merespons/);
});
