import { z } from "zod";
import { normalizeBody, validateBody, trackBody } from "./cluster-schema.js";

const ref = (name) => ({ $ref: `#/components/schemas/${name}` });
const json = (schema) => ({ "application/json": schema ? { schema } : { schema: { type: "object" } } });
const body = (schema, example) => ({ required: true, content: { "application/json": { schema, example } } });
const input = (s) => {
  const { $schema, ...rest } = z.toJSONSchema(s, { io: "input" });
  return rest;
};
const errResp = (description, schema = ref("Error")) => ({ description, content: json(schema) });
const common = {
  400: errResp("Input tidak valid (issues[].path menunjuk field yang salah)", ref("ValidationError")),
  401: errResp("API key salah/kosong"),
  503: errResp("Modul Python cluster_validator tidak tersedia di server (cluster_unavailable)"),
};

const messages = { type: "array", items: { type: "object", properties: { code: { type: "string" }, message: { type: "string" } } } };

const sigs = [
  { signal_class: "favicon_hash", value: "9f3b1c7a" },
  { signal_class: "tracker_id", value: "G-ABCDEF12" },
];

export function clusterSchemas() {
  return {
    NormalizeRequest: input(normalizeBody),
    ClusterValidateRequest: input(validateBody),
    ClusterTrackRequest: input(trackBody),
    NormalizedDomain: {
      type: "object",
      properties: {
        input: { type: "string" },
        normalized_host: { type: "string", description: "Huruf kecil, tanpa skema/www./path/query/port" },
        etld_plus_one: { type: "string", description: "Domain terdaftar, mis. m.slot123.xyz -> slot123.xyz" },
        is_subdomain: { type: "boolean" },
        error: { type: "object", description: "Ada bila input ditolak: {code, message, input}" },
      },
    },
    NormalizeResult: {
      type: "object",
      properties: {
        results: { type: "array", items: ref("NormalizedDomain") },
        unique_etld_plus_one: { type: "array", items: { type: "string" }, description: "Disalin langsung ke `cluster_claim` payload dossier" },
        groups: { type: "object", additionalProperties: { type: "array", items: { type: "string" } }, description: "eTLD+1 -> host yang digabung" },
        rejected: { type: "array", items: { type: "object" } },
      },
    },
    ClusterValidation: {
      type: "object",
      properties: {
        valid: { type: "boolean" },
        status: { type: "string", enum: ["VALID", "INVALID"] },
        errors: { ...messages, description: "Tidak kosong = INVALID. Kode: weak_signals_only, no_signals, no_domains" },
        warnings: messages,
        unique_domains: { type: "array", items: { type: "string" } },
        unique_domain_count: { type: "integer" },
        independent_classes: { type: "array", items: { type: "string" } },
        independent_class_count: { type: "integer" },
        independent_signal_count: { type: "integer" },
        weak_signal_count: { type: "integer" },
        cross_class_valid: { type: "boolean", description: "Minimal 2 sinyal dari minimal 2 kelas independen" },
        recommended_item_codes: { type: "array", items: { type: "string", enum: ["KLASTER_SIG1", "KLASTER_SIG2", "KLASTER_3", "KLASTER_10"] }, description: "Semua kode klaster yang syaratnya terpenuhi (kosong bila INVALID)" },
        highest_item_code: { type: ["string", "null"] },
        points_by_code: { type: "object", additionalProperties: { type: "integer" } },
      },
    },
    ClusterScore: {
      type: "object",
      properties: {
        raw_points: { type: "integer", description: "Jumlah poin klaim klaster (setelah aturan skor dossier)" },
        cap: { type: "integer" },
        capped_points: { type: "integer" },
        cap_applied: { type: "boolean" },
        truncated_points: { type: "integer" },
        cluster_ordinal: { type: "integer" },
        cluster_multiplier: { type: "number", description: "1.0 untuk 4 klaster pertama, 0.5 selanjutnya" },
        submission_ordinal: { type: "integer" },
        submission_multiplier: { type: "number", description: "1.0 untuk 60 submission pertama, 0.5 selanjutnya" },
        combined_multiplier: { type: "number" },
        effective_points: { type: "number", description: "capped_points x combined_multiplier" },
      },
    },
    ClusterTrackResult: {
      type: "object",
      properties: {
        committed: { type: "boolean", description: "false = preview (state tidak berubah)" },
        seed_domain: { type: "string" },
        submission: { type: "object", properties: { ordinal: { type: "integer" }, multiplier: { type: "number" }, is_new: { type: "boolean" } } },
        cluster: { type: "object", properties: { cluster_id: { type: "string" }, ordinal: { type: "integer" }, multiplier: { type: "number" }, is_new: { type: "boolean" } } },
        validation: ref("ClusterValidation"),
        score: ref("ClusterScore"),
        claims: { type: "array", items: { type: "object", properties: { item_code: { type: "string" }, declared_points: { type: "integer" }, rule_points: { type: "integer" }, adjustment: { type: ["string", "null"] } } } },
        rule_total_points: { type: "integer" },
        cluster_claims_unsupported: { type: "array", items: { type: "string" }, description: "Kode KLASTER_* yang diklaim tetapi tidak didukung data klaster" },
        warnings: { type: "array", items: { type: "object" } },
        note: { type: "string" },
        state: { type: ["object", "null"], description: "Ringkasan state setelah commit; null pada preview" },
      },
    },
    ClusterExport: {
      type: "object",
      properties: {
        seed_domain: { type: "string" },
        cluster_claim: { type: "array", items: { type: "string" }, description: "Isikan ke `cluster_claim` payload dossier" },
        item_codes: { type: "array", items: { type: "string" }, description: "Kode KLASTER_* yang lolos; pakai sebagai klaim di payload dossier" },
        cluster_id: { type: "string" },
        valid: { type: "boolean" },
        errors: messages,
        warnings: { type: "array", items: { type: "object" } },
      },
    },
  };
}

export function clusterPaths() {
  const tags = ["Klaster dan kuota"];
  const trackExample = { seed_domain: "contoh-slot123.xyz", cluster_id: "CL-00441", domains: ["slot123-login.com", "m.slot123-rtp.net", "hoki123-slot.com"], signals: sigs, claims: [{ item_code: "KLASTER_SIG2" }, { item_code: "KLASTER_3" }, { item_code: "PAY_BANK" }] };
  return {
    "/v1/clusters/signal-classes": {
      get: {
        operationId: "listSignalClasses",
        tags,
        summary: "Kelas sinyal klaster, kode KLASTER_*, dan aturan kuota (mulai dari sini)",
        description: "Sinyal independen/kuat vs lemah, syarat tiap `KLASTER_*`, cap 20 poin, dan pengali 0.5x (klaster ke-5, submission ke-61). Bacaan wajib sebelum menyusun sinyal.",
        responses: { 200: { description: "OK", content: json() }, ...common },
      },
    },
    "/v1/domains/normalize": {
      post: {
        operationId: "normalizeDomains",
        tags,
        summary: "Normalisasi domain/URL mentah ke host bersih + eTLD+1, dan gabungkan subdomain",
        description: "Menerima URL penuh (skema, www., port, path, query, huruf kapital). Input yang tak bisa dinormalisasi (IP, localhost, ...) muncul di `rejected` dengan kode. `unique_etld_plus_one` siap dipakai sebagai `cluster_claim`.",
        requestBody: body(ref("NormalizeRequest"), { domains: ["HTTPS://WWW.Slot123.XYZ:8443/a?x=1", "m.slot123.xyz", "hoki88.com"] }),
        responses: { 200: { description: "OK", content: json(ref("NormalizeResult")) }, ...common },
      },
    },
    "/v1/clusters/validate": {
      post: {
        operationId: "validateCluster",
        tags,
        summary: "Validasi klaster (domain + sinyal) dan rekomendasi item_code KLASTER_*",
        description: "Stateless: tidak menyimpan apa pun. Sinyal lemah (`ns_pair`, `shared_ip`, `asn`) saja = INVALID (HTTP tetap 200; lihat `valid`/`errors`). Domain dihitung per eTLD+1.",
        requestBody: body(ref("ClusterValidateRequest"), { domains: trackExample.domains, signals: sigs }),
        responses: { 200: { description: "OK (cek `valid`)", content: json(ref("ClusterValidation")) }, ...common },
      },
    },
    "/v1/clusters/track": {
      post: {
        operationId: "trackCluster",
        tags,
        summary: "Hitung skor klaster: cap 20 poin + pengali klaster/submission. commit=true untuk menyimpan",
        description:
          "**Bawaan = PREVIEW** (`commit: false`): state tidak berubah, jadi aman diulang. `commit: true` mendaftarkan klaster dan submission secara permanen dan memakai kuota pengali (4 klaster dan 60 submission pertama = 1.0x); tidak ada endpoint pembatalan. " +
          "Poin klaim memakai katalog resmi dan aturan skor dossier (JURI, 5 poin, ACT_*) lebih dulu, lalu cap dan pengali.",
        requestBody: body(ref("ClusterTrackRequest"), trackExample),
        responses: { 200: { description: "OK", content: json(ref("ClusterTrackResult")) }, 422: errResp("`item_code` tak dikenal dan `points` tidak diisi"), ...common },
      },
    },
    "/v1/clusters/state": {
      get: {
        operationId: "getClusterState",
        tags,
        summary: "Ringkasan state kuota: jumlah klaster/submission dan pengali berikutnya",
        description: "`next_cluster_multiplier` dan `next_submission_multiplier` menunjukkan pengali yang akan dikenakan pada pendaftaran berikutnya.",
        responses: { 200: { description: "OK", content: json() }, ...common },
      },
    },
    "/v1/clusters/{cluster_id}/export": {
      get: {
        operationId: "exportClusterPayload",
        tags,
        summary: "Payload klaster siap gabung ke claims.json / payload dossier",
        description: "`seed_domain` ter-normalisasi, `cluster_claim` (eTLD+1 unik), dan `item_codes` KLASTER_* yang lolos validasi. Klaster harus sudah di-commit lewat `trackCluster`.",
        parameters: [
          { name: "cluster_id", in: "path", required: true, schema: { type: "string", pattern: "^[A-Za-z0-9_.:-]{1,64}$" } },
          { name: "seed_domain", in: "query", required: true, schema: { type: "string" } },
        ],
        responses: { 200: { description: "OK", content: json(ref("ClusterExport")) }, 404: errResp("Klaster belum terdaftar (cluster_not_found)"), ...common },
      },
    },
  };
}
