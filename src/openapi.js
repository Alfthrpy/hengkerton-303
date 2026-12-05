import { readFileSync } from "node:fs";
import { z } from "zod";
import { dossierSchema } from "./schema.js";
import { clusterPaths, clusterSchemas } from "./openapi-cluster.js";

const minimal = JSON.parse(readFileSync(new URL("../examples/minimal.json", import.meta.url), "utf8"));

/** OpenAPI 3.1. Skema payload diturunkan dari validator yang sama, jadi tidak bisa melenceng. */
export function buildOpenApi({ authRequired }) {
  const { $schema, ...payload } = z.toJSONSchema(dossierSchema, { io: "input" });

  const body = {
    required: true,
    content: { "application/json": { schema: { $ref: "#/components/schemas/Dossier" }, example: minimal } },
  };
  const errors = {
    400: { description: "Payload tidak valid", content: { "application/json": { schema: { $ref: "#/components/schemas/ValidationError" } } } },
    401: { description: "API key salah/kosong", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
    422: { description: "`item_code` tak dikenal dan `points` tidak diisi", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
  };
  const post = (operationId, summary, description, okContent, extra = {}) => ({
    post: { operationId, summary, description, requestBody: body, responses: { 200: { description: "OK", ...okContent, ...extra }, ...errors } },
  });

  return {
    openapi: "3.1.0",
    info: {
      title: "Dossier PDF API",
      version: "0.1.0",
      description:
        "Kirim data mentah submission, terima PDF Dossier Temuan. Nomor halaman bukti dihitung otomatis dari hasil render.\n\n" +
        "Dokumentasi lengkap: `/docs`. Panduan ringkas untuk agent: `/llms.txt`.\n\n" +
        "Alur: `listItemCodes` -> `getExamplePayload` (titik awal) -> susun payload -> `validatePayload` sampai valid -> `renderDossier`.",
    },
    ...(authRequired ? { security: [{ bearer: [] }] } : {}),
    paths: {
      "/v1/item-codes": {
        get: {
          operationId: "listItemCodes",
          summary: "Daftar item_code valid dan poinnya",
          description: "Panggil pertama kali untuk tahu kode klaim yang dikenal. Kode lain wajib diberi `points`.",
          responses: { 200: { description: "OK", content: { "application/json": { schema: { type: "object", properties: { cap_per_cluster_default: { type: "integer" }, items: { type: "array", items: { type: "object", properties: { item_code: { type: "string" }, points: { type: "integer" } } } } } } } } } },
        },
      },
      "/v1/example": {
        get: {
          operationId: "getExamplePayload",
          summary: "Payload contoh siap kirim",
          description: "Titik awal terbaik untuk menyusun payload: ubah isinya, jangan mengarang struktur. `kind=full` (bawaan, 12 bagian, semua tipe blok) atau `kind=minimal`. Selalu valid.",
          parameters: [{ name: "kind", in: "query", required: false, schema: { type: "string", enum: ["full", "minimal"], default: "full" } }],
          responses: { 200: { description: "Payload contoh", content: { "application/json": { schema: { type: "object" } } } } },
        },
      },
      "/v1/validate": post(
        "validatePayload",
        "Dry-run: validasi payload dan hitung poin (tanpa render)",
        "Cepat dan murah. Ulangi sampai `valid: true` sebelum memanggil endpoint render. Kesalahan dilaporkan di `issues[].path` dengan `hint`.",
        { content: { "application/json": { schema: { type: "object", properties: { valid: { type: "boolean" }, total_points: { type: "integer" }, capped_points: { type: "integer" }, cap_per_cluster: { type: "integer" }, over_cap: { type: "boolean" }, claims: { type: "array", items: { type: "object" } } } } } } },
      ),
      "/v1/dossier.pdf": post("renderDossierPdf", "Render PDF", "Header `X-Pages` berisi jumlah halaman.", {
        content: { "application/pdf": { schema: { type: "string", format: "binary" } } },
        headers: { "X-Pages": { schema: { type: "integer" } } },
      }),
      "/v1/claims.json": post("renderClaimsJson", "claims.json yang cocok dengan PDF", "Nomor `evidence_page` dihitung dari render payload yang sama.", {
        content: { "application/json": { schema: { type: "object" } } },
      }),
      "/v1/dossier": post("renderDossier", "PDF (base64) + claims dalam satu render (disarankan untuk agent)", "Menjamin claims dan PDF berasal dari render yang sama. Decode `pdf_base64` untuk mendapat berkas PDF.", {
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                submission_id: { type: "string" },
                pages: { type: "integer" },
                claims: { type: "object" },
                pdf_base64: { type: "string", contentEncoding: "base64" },
              },
            },
          },
        },
      }),
      "/v1/dossier.html": post("renderDossierHtml", "HTML mentah (debug layout)", "", { content: { "text/html": { schema: { type: "string" } } } }),
      ...storedPaths(errors, body),
      ...clusterPaths(),
      "/v1/schema.json": {
        get: { operationId: "getPayloadSchema", summary: "JSON Schema payload (dengan deskripsi tiap field)", responses: { 200: { description: "OK", content: { "application/json": { schema: { type: "object" } } } } } },
      },
    },
    components: {
      securitySchemes: { bearer: { type: "http", scheme: "bearer", description: "Nilai `API_KEY` yang diset di server." } },
      schemas: {
        Dossier: payload,
        ...clusterSchemas(),
        Error: {
          type: "object",
          properties: {
            error: { type: "string" },
            code: { type: "string", enum: ["unauthorized", "invalid_json", "invalid_payload", "unknown_item_code", "payload_too_large", "bad_request", "render_failed", "invalid_id", "invalid_rev", "invalid_run_at", "invalid_state", "invalid_order", "invalid_number", "not_found", "job_not_cancellable", "cluster_not_found", "cluster_unavailable", "cluster_state_corrupt", "cluster_failed", "invalid_domain", "invalid_claim", "invalid_cluster_id"] },
            hint: { type: "string", description: "Langkah perbaikan" },
          },
        },
        ValidationError: {
          type: "object",
          properties: {
            error: { type: "string" },
            code: { type: "string", const: "invalid_payload" },
            hint: { type: "string" },
            issues: { type: "array", items: { type: "object", properties: { path: { type: "string" }, message: { type: "string" } } } },
          },
        },
      },
    },
  };
}

const idParam = { name: "id", in: "path", required: true, schema: { type: "string", pattern: "^[A-Z0-9-]{1,40}$" }, description: "submission_id, mis. SUB-000123" };
const revParam = { name: "rev", in: "query", required: false, schema: { type: "string", pattern: "^\\d{8}T\\d{6}Z-[a-f0-9]{4}$" }, description: "Revisi; kosong = terbaru" };
const numParam = { name: "n", in: "path", required: true, schema: { type: "string", pattern: "^(\\d{1,9}|last)$" }, description: "Nomor urut (1 = tertua) atau `last` (terbaru)" };
const jobParam = { name: "id", in: "path", required: true, schema: { type: "string", pattern: "^job_[a-f0-9]{12}$" } };
const json = (schema = { type: "object" }) => ({ "application/json": { schema } });

/** Endpoint dossier tersimpan, job pengiriman, dan status. */
function storedPaths(errors, body) {
  const err = (...codes) => Object.fromEntries(codes.map((c) => [c, errors[c] ?? { description: c === 404 ? "Tidak ditemukan" : String(c), content: json({ $ref: "#/components/schemas/Error" }) }]));
  const notFound = { 404: { description: "Tidak ditemukan", content: json({ $ref: "#/components/schemas/Error" }) } };
  return {
    "/v1/dossiers": {
      post: {
        operationId: "createStoredDossier",
        summary: "Render dan SIMPAN dossier (mengembalikan metadata, bukan PDF)",
        description:
          "Menyimpan PDF, payload, dan claims.json sebagai revisi baru di penyimpanan. Unduh lewat `links.pdf`. " +
          "`?submit=true` sekaligus mengantrekan pengiriman. Penyimpanan awet hanya bila Storage Bucket di-mount (lihat `getStorageStatus`).",
        parameters: [{ name: "submit", in: "query", schema: { type: "boolean" }, description: "Antrekan pengiriman setelah tersimpan" }],
        requestBody: body,
        responses: { 201: { description: "Tersimpan", content: json() }, ...err(400, 401, 422) },
      },
      get: {
        operationId: "listStoredDossiers",
        summary: "Daftar dossier tersimpan (revisi terbaru tiap submission)",
        description: "Tiap item punya `no` (1 = tertua). `order=desc` hanya membalik tampilan; nomor tetap.",
        parameters: [
          { name: "order", in: "query", schema: { type: "string", enum: ["asc", "desc"], default: "asc" } },
          { name: "offset", in: "query", schema: { type: "integer", minimum: 0, default: 0 } },
          { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 200, default: 50 } },
        ],
        responses: { 200: { description: "OK", content: json() }, ...err(400, 401) },
      },
    },
    "/v1/dossiers/by-number/{n}": {
      get: { operationId: "getStoredDossierByNumber", summary: "Detail dossier ke-N (1 = tertua, `last` = terbaru)", parameters: [numParam], responses: { 200: { description: "OK", content: json() }, ...err(400, 401), ...notFound } },
    },
    "/v1/dossiers/by-number/{n}/pdf": {
      get: { operationId: "downloadStoredPdfByNumber", summary: "Unduh PDF dossier ke-N", description: "Header `X-Submission-Id`, `X-Rev`, `X-Sha256` menyertai respons.", parameters: [numParam], responses: { 200: { description: "PDF", content: { "application/pdf": { schema: { type: "string", format: "binary" } } } }, ...err(400, 401), ...notFound } },
    },
    "/v1/dossiers/by-number/{n}/claims.json": {
      get: { operationId: "getStoredClaimsByNumber", summary: "claims.json dossier ke-N", parameters: [numParam], responses: { 200: { description: "OK", content: json() }, ...err(400, 401), ...notFound } },
    },
    "/v1/dossiers/{id}": {
      get: { operationId: "getStoredDossier", summary: "Metadata dossier + daftar revisi + tautan", parameters: [idParam, revParam], responses: { 200: { description: "OK", content: json() }, ...err(400, 401), ...notFound } },
      delete: { operationId: "deleteStoredDossier", summary: "Hapus satu revisi (`rev`) atau semua revisi", description: "Tidak bisa dibatalkan.", parameters: [idParam, revParam], responses: { 200: { description: "OK", content: json() }, ...err(400, 401), ...notFound } },
    },
    "/v1/dossiers/{id}/pdf": {
      get: { operationId: "downloadStoredPdf", summary: "Unduh PDF tersimpan", description: "Header `X-Sha256` dan `X-Rev` menyertai respons.", parameters: [idParam, revParam], responses: { 200: { description: "PDF", content: { "application/pdf": { schema: { type: "string", format: "binary" } } } }, ...err(400, 401), ...notFound } },
    },
    "/v1/dossiers/{id}/claims.json": {
      get: { operationId: "getStoredClaims", summary: "claims.json tersimpan", parameters: [idParam, revParam], responses: { 200: { description: "OK", content: json() }, ...err(400, 401), ...notFound } },
    },
    "/v1/dossiers/{id}/payload.json": {
      get: { operationId: "getStoredPayload", summary: "Payload asli yang dikirim saat dibuat (bisa besar bila memuat gambar)", parameters: [idParam, revParam], responses: { 200: { description: "OK", content: json() }, ...err(400, 401), ...notFound } },
    },
    "/v1/dossiers/{id}/submit": {
      post: {
        operationId: "submitStoredDossier",
        summary: "Antrekan pengiriman ke tujuan (opsional dijadwalkan)",
        description:
          "Worker mengirim lewat sink yang dikonfigurasi (bawaan `dry-run`: tidak mengirim keluar). Gagal sementara diulang dengan backoff. " +
          "**Batas laju tujuan: 1 submission per 5 menit, global**; job lain menunggu giliran. Lihat `estimated_submit_at` pada respons. " +
          "Job aktif yang sama tidak digandakan (200, `deduped: true`).",
        parameters: [idParam, revParam, { name: "run_at", in: "query", schema: { type: "string", format: "date-time" }, description: "ISO-8601 dengan offset; kosong = secepatnya" }],
        responses: { 202: { description: "Diantrekan", content: json() }, 200: { description: "Sudah ada job aktif", content: json() }, ...err(400, 401), ...notFound },
      },
    },
    "/v1/jobs": {
      get: { operationId: "listJobs", summary: "Daftar job pengiriman", parameters: [{ name: "state", in: "query", schema: { type: "string", enum: ["pending", "running", "done", "failed", "cancelled"] } }, { name: "limit", in: "query", schema: { type: "integer" } }], responses: { 200: { description: "OK", content: json() }, ...err(400, 401) } },
    },
    "/v1/jobs/{id}": {
      get: { operationId: "getJob", summary: "Detail job", parameters: [jobParam], responses: { 200: { description: "OK", content: json() }, ...err(401), ...notFound } },
      delete: { operationId: "cancelJob", summary: "Batalkan job yang masih pending (mis. pengiriman terjadwal)", parameters: [jobParam], responses: { 200: { description: "Dibatalkan", content: json() }, 409: { description: "Bukan pending", content: json({ $ref: "#/components/schemas/Error" }) }, ...err(401), ...notFound } },
    },
    "/v1/storage": {
      get: { operationId: "getStorageStatus", summary: "Status penyimpanan: apakah awet (volume ter-mount) atau sementara", description: "Periksa `durable` dan `warning` sebelum mengandalkan data tersimpan.", responses: { 200: { description: "OK", content: json() }, ...err(401) } },
    },
    "/v1/worker": {
      get: { operationId: "getWorkerStatus", summary: "Status worker, sink aktif, dan batas laju (next_submit_allowed_at, pending_jobs)", responses: { 200: { description: "OK", content: json() }, ...err(401) } },
    },
  };
}

export const SWAGGER_HTML = `<!doctype html>
<html lang="id"><head><meta charset="utf-8"><title>Dossier PDF API</title>
<link rel="alternate" type="application/json" href="openapi.json" title="OpenAPI 3.1">
<link rel="alternate" type="text/plain" href="llms.txt" title="Panduan agent">
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5/swagger-ui.css"></head>
<body>
<!-- Teks biasa untuk agent/crawler yang tidak menjalankan JavaScript: UI di bawah baru muncul setelah JS jalan. -->
<noscript><h1>Dossier PDF API</h1>
<p>Halaman ini adalah UI interaktif dan membutuhkan JavaScript. Untuk agent dan program, baca:</p>
<ul><li><a href="llms.txt">/llms.txt</a>: panduan ringkas + alur kerja + contoh payload (plain text)</li>
<li><a href="openapi.json">/openapi.json</a>: spesifikasi OpenAPI 3.1 lengkap</li>
<li><a href="docs">/docs</a>: dokumentasi (markdown)</li></ul></noscript>
<div id="ui"></div>
<script src="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5/swagger-ui-bundle.js"></script>
<script>SwaggerUIBundle({ url: "openapi.json", dom_id: "#ui", persistAuthorization: true });</script>
</body></html>`;
