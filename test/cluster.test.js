// Endpoint klaster/domain (jembatan ke modul Python python/cluster_validator) dan konsistensinya dengan katalog dossier.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildServer } from "../src/server.js";
import { ITEM_CATALOG } from "../src/scoring.js";
import { INDEPENDENT_SIGNALS, WEAK_SIGNALS } from "../src/cluster-schema.js";
import { buildOpenApi } from "../src/openapi.js";
import { buildLlmsTxt } from "../src/llms.js";
import { createCluster } from "../src/cluster.js";

const dir = () => mkdtempSync(join(tmpdir(), "cluster-"));
const mkApp = (opts = {}) => buildServer({ dataDir: dir(), workerIntervalMs: 0, ...opts });
const sig = (signal_class, value) => ({ signal_class, value });
const STRONG = [sig("favicon_hash", "abc"), sig("tracker_id", "G-ABCDEF12")];

// Python harus ada di CI; di lingkungan lokal tanpa Python+tldextract, tes dilewati (bukan gagal).
const probe = await (async () => {
  try {
    await createCluster().catalog();
    return null;
  } catch (err) {
    return err.message;
  }
})();
if (probe && process.env.CI) throw new Error(`modul klaster wajib tersedia di CI: ${probe}`);
const t = (name, fn) => test(name, { skip: probe ? `modul klaster tidak tersedia: ${probe}` : false }, fn);

const trackBody = (over = {}) => ({
  seed_domain: "https://WWW.Contoh-Slot123.xyz/x",
  cluster_id: "CL-00441",
  domains: ["a.com", "m.a.com", "b.com", "c.com"],
  signals: STRONG,
  claims: [{ item_code: "KLASTER_SIG2" }, { item_code: "KLASTER_3" }, { item_code: "PAY_BANK" }],
  ...over,
});

t("katalog sinyal dan poin KLASTER_* identik dengan sisi Node (tidak ada drift)", async (tc) => {
  const app = await mkApp();
  tc.after(() => app.close());
  const cat = (await app.inject({ method: "GET", url: "/v1/clusters/signal-classes" })).json();
  assert.deepEqual(cat.independent_signals, [...INDEPENDENT_SIGNALS].sort());
  assert.deepEqual(cat.weak_signals, [...WEAK_SIGNALS].sort());
  for (const { item_code, points } of cat.item_codes) assert.equal(points, ITEM_CATALOG[item_code].points, item_code);
  assert.deepEqual(cat.item_codes.map((i) => i.item_code), ["KLASTER_SIG1", "KLASTER_SIG2", "KLASTER_3", "KLASTER_10"]);
  assert.deepEqual([cat.quota_rules.cluster_cap_points, cat.quota_rules.full_multiplier_first_clusters, cat.quota_rules.full_multiplier_first_submissions, cat.quota_rules.reduced_multiplier], [20, 4, 60, 0.5]);
});

t("POST /v1/domains/normalize: URL kotor + port + kapital, subdomain digabung, input buruk ditolak per item", async (tc) => {
  const app = await mkApp();
  tc.after(() => app.close());
  const r = await app.inject({ method: "POST", url: "/v1/domains/normalize", payload: { domains: ["HTTPS://WWW.Slot123.XYZ:8443/a?x=1", "m.slot123.xyz", "RTP.SLOT123.XYZ", "localhost", "http://10.0.0.1"] } });
  assert.equal(r.statusCode, 200);
  const b = r.json();
  assert.deepEqual(b.results[0], { input: "HTTPS://WWW.Slot123.XYZ:8443/a?x=1", normalized_host: "slot123.xyz", etld_plus_one: "slot123.xyz", is_subdomain: false });
  assert.deepEqual(b.unique_etld_plus_one, ["slot123.xyz"]);
  assert.deepEqual(b.rejected.map((x) => x.code), ["no_registered_domain", "ip_address"]);
  assert.equal(b.results[3].error.code, "no_registered_domain");
});

t("POST /v1/clusters/validate: sinyal lemah saja = INVALID, dua kelas + 3 domain = KLASTER_3", async (tc) => {
  const app = await mkApp();
  tc.after(() => app.close());
  const post = async (payload) => (await app.inject({ method: "POST", url: "/v1/clusters/validate", payload })).json();
  const weak = await post({ domains: ["a.com", "b.com", "c.com"], signals: [sig("ns_pair", "x"), sig("shared_ip", "1.1.1.1")] });
  assert.equal(weak.valid, false);
  assert.equal(weak.errors[0].code, "weak_signals_only");
  assert.match(weak.errors[0].message, /tidak boleh berdiri sendiri/);
  const ok = await post({ domains: ["a.com", "m.a.com", "b.com", "c.com"], signals: STRONG });
  assert.deepEqual(ok.recommended_item_codes, ["KLASTER_SIG1", "KLASTER_SIG2", "KLASTER_3"]);
  assert.equal(ok.unique_domain_count, 3);
});

t("validasi request: kelas sinyal tak dikenal, field asing, dan body kosong -> 400 terstruktur", async (tc) => {
  const app = await mkApp();
  tc.after(() => app.close());
  const bad = await app.inject({ method: "POST", url: "/v1/clusters/validate", payload: { domains: ["a.com"], signals: [sig("warna", "x")] } });
  assert.equal(bad.statusCode, 400);
  assert.equal(bad.json().code, "invalid_payload");
  assert.equal(bad.json().issues[0].path, "signals.0.signal_class");
  assert.ok(bad.json().hint);
  const extra = await app.inject({ method: "POST", url: "/v1/domains/normalize", payload: { domains: ["a.com"], extra: 1 } });
  assert.equal(extra.statusCode, 400);
  const empty = await app.inject({ method: "POST", url: "/v1/domains/normalize", payload: { domains: [] } });
  assert.equal(empty.statusCode, 400);
});

t("track: preview tidak mengubah state; commit menyimpan; ekspor siap gabung ke payload dossier", async (tc) => {
  const dataDir = dir();
  const app = await mkApp({ dataDir });
  tc.after(() => app.close());
  const post = async (payload) => app.inject({ method: "POST", url: "/v1/clusters/track", payload });
  const state = async () => (await app.inject({ method: "GET", url: "/v1/clusters/state" })).json();

  const pv = (await post(trackBody())).json();
  assert.equal(pv.committed, false);
  assert.match(pv.note, /PREVIEW/);
  assert.equal(pv.score.effective_points, 9); // 2 + 3 + 4
  assert.equal(pv.score.cluster_multiplier, 1);
  assert.equal((await state()).cluster_count ?? (await state()).clusters.length, 0);
  assert.ok(!existsSync(join(dataDir, "cluster-state.json")), "preview tidak menulis state");

  const cm = (await post(trackBody({ commit: true }))).json();
  assert.equal(cm.committed, true);
  assert.equal(cm.seed_domain, "contoh-slot123.xyz");
  assert.equal(cm.state.cluster_count, 1);
  assert.ok(existsSync(join(dataDir, "cluster-state.json")));
  assert.deepEqual(cm.claims.map((c) => [c.item_code, c.declared_points, c.rule_points]), [["KLASTER_SIG2", 2, 2], ["KLASTER_3", 3, 3], ["PAY_BANK", 4, 4]]);

  const ex = (await app.inject({ method: "GET", url: "/v1/clusters/CL-00441/export?seed_domain=contoh-slot123.xyz" })).json();
  assert.deepEqual(ex.cluster_claim, ["a.com", "b.com", "c.com"]);
  assert.deepEqual(ex.item_codes, ["KLASTER_SIG1", "KLASTER_SIG2", "KLASTER_3"]);

  // hasil ekspor bisa dipakai langsung di payload dossier (cluster_claim) dan lolos validasi
  const payload = JSON.parse(readFileSync(new URL("../examples/minimal.json", import.meta.url)));
  payload.cluster_claim = ex.cluster_claim;
  assert.equal((await app.inject({ method: "POST", url: "/v1/validate", payload })).statusCode, 200);

  const missing = await app.inject({ method: "GET", url: "/v1/clusters/CL-404/export?seed_domain=a.com" });
  assert.equal(missing.statusCode, 404);
  assert.equal(missing.json().code, "cluster_not_found");
  const noSeed = await app.inject({ method: "GET", url: "/v1/clusters/CL-00441/export" });
  assert.equal(noSeed.statusCode, 400);
});

t("track: cap 20, klaster ke-5 = 0.5x, aturan skor dossier lebih dulu, klaim klaster tak didukung diberi peringatan", async (tc) => {
  const app = await mkApp();
  tc.after(() => app.close());
  const post = async (payload) => (await app.inject({ method: "POST", url: "/v1/clusters/track", payload })).json();

  const big = await post(trackBody({ claims: ["PAY_BANK", "PAY_QRIS", "PAY_VA", "ADS_NETWORK", "ADS_REDIRECT", "DEEP_ENV", "EVID_BASIC", "KLASTER_3"].map((item_code) => ({ item_code })) }));
  assert.equal(big.score.raw_points, 25);
  assert.equal(big.score.capped_points, 20);
  assert.ok(big.warnings.some((w) => w.code === "cap_exceeded"));

  for (let i = 1; i <= 4; i++) await post(trackBody({ cluster_id: `CL-${i}`, commit: true, claims: [{ item_code: "PAY_BANK" }] }));
  const fifth = await post(trackBody({ cluster_id: "CL-5", commit: true, claims: [{ item_code: "PAY_BANK" }] }));
  assert.equal(fifth.cluster.ordinal, 5);
  assert.equal(fifth.score.cluster_multiplier, 0.5);
  assert.equal(fifth.score.effective_points, 2);

  // JURI tanpa AUTO: ACT_FULL jadi 0 oleh aturan skor dossier, sebelum cap/pengali
  const juri = await post(trackBody({ cluster_id: "CL-J", signals: STRONG, claims: [{ item_code: "ACT_FULL" }, { item_code: "PAY_BANK" }] }));
  assert.deepEqual(juri.claims.map((c) => [c.item_code, c.declared_points, c.rule_points]), [["ACT_FULL", 5, 0], ["PAY_BANK", 4, 4]]);
  assert.match(juri.claims[0].adjustment, /JURI/);
  assert.equal(juri.score.raw_points, 4);

  const unsupported = await post(trackBody({ cluster_id: "CL-U", domains: ["a.com", "b.com"], claims: [{ item_code: "KLASTER_10" }] }));
  assert.deepEqual(unsupported.cluster_claims_unsupported, ["KLASTER_10"]);
  assert.ok(unsupported.warnings.some((w) => w.code === "cluster_claim_unsupported"));

  const unknown = await app.inject({ method: "POST", url: "/v1/clusters/track", payload: trackBody({ claims: [{ item_code: "KODE_ASING" }] }) });
  assert.equal(unknown.statusCode, 422);
  assert.equal(unknown.json().code, "unknown_item_code");
});

t("state tersimpan di DATA_DIR dan bertahan setelah server dibuat ulang", async () => {
  const dataDir = dir();
  const a = await mkApp({ dataDir });
  await a.inject({ method: "POST", url: "/v1/clusters/track", payload: trackBody({ commit: true }) });
  await a.close();
  const b = await mkApp({ dataDir });
  const st = (await b.inject({ method: "GET", url: "/v1/clusters/state" })).json();
  await b.close();
  assert.equal(st.cluster_count, 1);
  assert.equal(st.next_cluster_ordinal, 2);
  assert.equal(st.submissions[0].seed_domain, "contoh-slot123.xyz");
});

t("commit bersamaan diserialkan: 6 klaster paralel -> ordinal 1..6 tanpa tabrakan", async (tc) => {
  const app = await mkApp();
  tc.after(() => app.close());
  const rs = await Promise.all([1, 2, 3, 4, 5, 6].map((i) => app.inject({ method: "POST", url: "/v1/clusters/track", payload: trackBody({ cluster_id: `CL-${i}`, commit: true, claims: [{ item_code: "PAY_BANK" }] }) })));
  assert.ok(rs.every((r) => r.statusCode === 200));
  assert.deepEqual(rs.map((r) => r.json().cluster.ordinal).sort(), [1, 2, 3, 4, 5, 6]);
  const st = (await app.inject({ method: "GET", url: "/v1/clusters/state" })).json();
  assert.equal(st.cluster_count, 6);
  assert.equal(st.clusters.filter((c) => c.multiplier === 0.5).length, 2);
});

test("Python tidak tersedia -> 503 cluster_unavailable, endpoint lain tetap jalan", async (tc) => {
  const app = await mkApp({ cluster: createCluster({ python: "/tidak/ada/python" }) });
  tc.after(() => app.close());
  const r = await app.inject({ method: "POST", url: "/v1/clusters/validate", payload: { domains: ["a.com"], signals: STRONG } });
  assert.equal(r.statusCode, 503);
  assert.equal(r.json().code, "cluster_unavailable");
  assert.ok(r.json().hint);
  assert.equal((await app.inject({ method: "GET", url: "/healthz" })).statusCode, 200);
  assert.equal((await app.inject({ method: "GET", url: "/v1/item-codes" })).statusCode, 200);
});

test("OpenAPI dan llms.txt mendokumentasikan endpoint klaster (swagger ikut)", async (tc) => {
  const spec = buildOpenApi({ authRequired: true });
  const ops = {};
  for (const [path, item] of Object.entries(spec.paths)) for (const [method, op] of Object.entries(item)) ops[op.operationId] = `${method.toUpperCase()} ${path}`;
  assert.deepEqual(
    [ops.listSignalClasses, ops.normalizeDomains, ops.validateCluster, ops.trackCluster, ops.getClusterState, ops.exportClusterPayload],
    ["GET /v1/clusters/signal-classes", "POST /v1/domains/normalize", "POST /v1/clusters/validate", "POST /v1/clusters/track", "GET /v1/clusters/state", "GET /v1/clusters/{cluster_id}/export"],
  );
  assert.equal(new Set(Object.values(ops)).size, Object.keys(ops).length);
  const track = spec.components.schemas.ClusterTrackRequest;
  assert.equal(track.properties.commit.default, false);
  assert.equal(track.additionalProperties, false);
  assert.deepEqual(track.properties.claims.items.properties.item_code.type, "string");
  assert.ok(track.properties.cluster_id.description);
  const refs = [...JSON.stringify(spec).matchAll(/#\/components\/schemas\/(\w+)/g)].map((m) => m[1]);
  for (const r of new Set(refs)) assert.ok(spec.components.schemas[r], `$ref ${r}`);

  const llms = buildLlmsTxt("http://x", true);
  for (const needle of ["## Domain, klaster, dan kuota skor", "POST /v1/clusters/track", "PREVIEW", "commit=true", "Sinyal lemah TIDAK boleh berdiri sendiri", "KLASTER_10", "0.5x"]) assert.ok(llms.includes(needle), needle);
  const app = await mkApp();
  tc.after(() => app.close());
  const swagger = (await app.inject({ method: "GET", url: "/openapi.json" })).json();
  assert.ok(swagger.paths["/v1/clusters/track"]);
  const root = (await app.inject({ method: "GET", url: "/" })).json();
  assert.ok(root.endpoints.some((e) => e.includes("/v1/clusters/track")));
});
