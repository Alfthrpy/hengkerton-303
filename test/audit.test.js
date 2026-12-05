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

// ---- katalog resmi 40 item_code ---------------------------------------------------

test("katalog resmi: 40 kode, poin dan kelas sesuai tabel panitia", async (t) => {
  const { ITEM_CATALOG, ACT_GROUP } = await import("../src/scoring.js");
  const entries = Object.entries(ITEM_CATALOG);
  assert.equal(entries.length, 40);
  const count = (cls) => entries.filter(([, v]) => v.class === cls).length;
  assert.deepEqual([count("AUTO"), count("SEMI"), count("JURI")], [23, 14, 3]);
  assert.deepEqual(entries.filter(([, v]) => v.class === "JURI").map(([k]) => k).sort(), ["ACT_AD", "ACT_FULL", "PAY_DOSSIER"]);
  assert.equal(ACT_GROUP.length, 8);
  // contoh titik data dari tabel
  const spot = { EVID_BASIC: [1, "AUTO"], KLASTER_DOSSIER: [3, "SEMI"], DEEP_DATA: [4, "SEMI"], PAY_VA: [4, "AUTO"], PAY_DOSSIER: [4, "JURI"], ACT_TICKET: [3, "SEMI"], ACT_ACK: [4, "SEMI"], ACT_NXDOMAIN: [5, "AUTO"], ACT_FULL: [5, "JURI"] };
  for (const [k, [points, cls]] of Object.entries(spot)) assert.deepEqual([ITEM_CATALOG[k].points, ITEM_CATALOG[k].class], [points, cls], k);

  const app = await mkApp();
  t.after(() => app.close());
  const list = (await app.inject({ method: "GET", url: "/v1/item-codes" })).json();
  assert.equal(list.items.length, 40);
  assert.ok(list.items.every((i) => i.points >= 1 && ["AUTO", "SEMI", "JURI"].includes(i.class)));
});

test("kode resmi tanpa 'points' memakai poin bawaan (PAY_DOSSIER, ACT_*) dan tidak menghasilkan peringatan", () => {
  const r = scoreClaims(
    ["EVID_BASIC", "PAY_DOSSIER", "ACT_NXDOMAIN", "ACT_FULL"].map((item_code) => ({ item_code, basis: "x", evidence_ref: "e" })),
    { cap_per_cluster: 20 },
  );
  assert.deepEqual(r.warnings, []);
  // AUTO (EVID_BASIC) ada -> JURI valid; ada item 1-4 -> item 5 poin valid; ACT_*: NXDOMAIN (5) dan FULL (5) seri -> yang pertama
  assert.deepEqual(eff(r), { EVID_BASIC: 1, PAY_DOSSIER: 4, ACT_NXDOMAIN: 5, ACT_FULL: 0 });
  assert.equal(r.total, 10);
});

test("PAY_VA kini AUTO: cukup sebagai pendukung kelas JURI; PAY_BANK (SEMI) tidak", () => {
  assert.equal(eff(sc([["PAY_DOSSIER", 4], ["PAY_VA", 4]])).PAY_DOSSIER, 4);
  assert.equal(eff(sc([["PAY_DOSSIER", 4], ["PAY_BANK", 4]])).PAY_DOSSIER, 0);
});

test("item 5 poin AUTO (ACT_NXDOMAIN) nol tanpa item 1-4 poin", () => {
  assert.equal(sc([["ACT_NXDOMAIN", 5]]).total, 0);
  assert.equal(sc([["ACT_NXDOMAIN", 5], ["EVID_BASIC", 1]]).total, 6);
});

// ---- blok bebas: resep di docs harus valid dan benar-benar dirender ------------------

test("resep lampiran di docs/API.md valid dan dirender apa adanya (env, kv, table, code)", async (t) => {
  const md = readFileSync(new URL("../docs/API.md", import.meta.url), "utf8");
  const part = md.slice(md.indexOf("### Resep lampiran umum"));
  const fences = [...part.matchAll(/```json\n([\s\S]*?)```/g)].map((m) => JSON.parse(`[${m[1]}]`));
  assert.equal(fences.length, 3, "tiga resep JSON di docs");
  const blocks = fences.flat();
  assert.deepEqual([...new Set(blocks.map((b) => b.type))].sort(), ["code", "kv", "paragraph", "table"]);

  const d = minimal();
  d.sections.push({ id: "lampiran", title: "Pemeriksaan lebih dalam", blocks });
  assert.deepEqual(issuePaths(d), []);

  const app = await mkApp();
  t.after(() => app.close());
  const html = (await app.inject({ method: "POST", url: "/v1/dossier.html", payload: d })).body;
  assert.match(html, /APP_ENV=production\nDB_HOST=10\.0\.0\.5/, "isi code dipertahankan per baris");
  assert.match(html, /<th>DB_DATABASE<\/th><td><code>slot123_prod<\/code><\/td>/, "nilai kv memakai markup `kode`");
  assert.match(html, /<td class="mono nw">\/\.env<\/td>/, "kolom mono pada table");
});

test("blok bebas: HTML di-escape, markup tidak berlaku di code/label/header, batas sel dan tipe tak dikenal ditolak", async (t) => {
  const app = await mkApp();
  t.after(() => app.close());
  const d = minimal();
  d.sections[0].blocks.push(
    { type: "code", text: "<script>alert(1)</script> `bukan-kode`" },
    { type: "kv", rows: [["label `x`", "<b>nilai</b>"]] },
    { type: "table", columns: ["Kolom `h`"], rows: [["<i>sel</i>"], []] },
  );
  const html = (await app.inject({ method: "POST", url: "/v1/dossier.html", payload: d })).body;
  assert.ok(!html.includes("<script>alert"), "script tidak lolos");
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt; `bukan-kode`/, "backtick di code tidak diubah");
  assert.match(html, /<th>label `x`<\/th>/, "label kv tanpa markup");
  assert.match(html, /<td>&lt;b&gt;nilai&lt;\/b&gt;<\/td>/);
  assert.match(html, /<th>Kolom `h`<\/th>/, "header table tanpa markup");

  const tooWide = minimal();
  tooWide.sections[0].blocks.push({ type: "table", columns: ["a"], rows: [Array(13).fill("x")] });
  assert.ok(issuePaths(tooWide).some((p) => p.includes("rows")));
  const bad = minimal();
  bad.sections[0].blocks.push({ type: "gambar", text: "x" });
  assert.ok(issuePaths(bad).some((p) => p.startsWith("sections.0.blocks")));
  const extra = minimal();
  extra.sections[0].blocks.push({ type: "code", text: "x", lang: "bash" });
  assert.ok(issuePaths(extra).length > 0, "field tak dikenal ditolak");
});

test("llms.txt dan docs menjelaskan blok bebas dan batas evidence_ref", async (t) => {
  const app = await mkApp();
  t.after(() => app.close());
  const llms = (await app.inject({ method: "GET", url: "/llms.txt" })).body;
  for (const needle of ["Isi section BEBAS", "## Tipe blok", "## Resep lampiran", "evidence_ref HANYA bisa menunjuk id SECTION atau SCREENSHOT", "TIDAK menyensor", "/docs"]) {
    assert.ok(llms.includes(needle), needle);
  }
  const docs = (await app.inject({ method: "GET", url: "/docs" })).body;
  assert.ok(docs.includes("### Referensi tipe blok") && docs.includes("### Resep lampiran umum"));
});
