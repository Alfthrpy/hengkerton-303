import { readFileSync } from "node:fs";
import { z } from "zod";
import { dossierSchema } from "./schema.js";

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
        "Alur: `listItemCodes` -> susun payload -> `validatePayload` sampai valid -> `renderDossier`.",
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
      "/v1/schema.json": {
        get: { operationId: "getPayloadSchema", summary: "JSON Schema payload (dengan deskripsi tiap field)", responses: { 200: { description: "OK", content: { "application/json": { schema: { type: "object" } } } } } },
      },
    },
    components: {
      securitySchemes: { bearer: { type: "http", scheme: "bearer", description: "Nilai `API_KEY` yang diset di server." } },
      schemas: {
        Dossier: payload,
        Error: {
          type: "object",
          properties: {
            error: { type: "string" },
            code: { type: "string", enum: ["unauthorized", "invalid_json", "invalid_payload", "unknown_item_code", "payload_too_large", "bad_request", "render_failed"] },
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

export const SWAGGER_HTML = `<!doctype html>
<html lang="id"><head><meta charset="utf-8"><title>Dossier PDF API</title>
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5/swagger-ui.css"></head>
<body><div id="ui"></div>
<script src="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5/swagger-ui-bundle.js"></script>
<script>SwaggerUIBundle({ url: "openapi.json", dom_id: "#ui", persistAuthorization: true });</script>
</body></html>`;
