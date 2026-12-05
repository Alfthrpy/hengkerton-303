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
  const post = (summary, description, okContent, extra = {}) => ({
    post: { summary, description, requestBody: body, responses: { 200: { description: "OK", ...okContent, ...extra }, ...errors } },
  });

  return {
    openapi: "3.1.0",
    info: {
      title: "Dossier PDF API",
      version: "0.1.0",
      description:
        "Kirim data mentah submission, terima PDF Dossier Temuan. Nomor halaman bukti dihitung otomatis dari hasil render.\n\n" +
        "Dokumentasi lengkap: `/docs`.",
    },
    ...(authRequired ? { security: [{ bearer: [] }] } : {}),
    paths: {
      "/v1/dossier.pdf": post("Render PDF", "Header `X-Pages` berisi jumlah halaman.", {
        content: { "application/pdf": { schema: { type: "string", format: "binary" } } },
        headers: { "X-Pages": { schema: { type: "integer" } } },
      }),
      "/v1/claims.json": post("claims.json yang cocok dengan PDF", "Nomor `evidence_page` dihitung dari render payload yang sama.", {
        content: { "application/json": { schema: { type: "object" } } },
      }),
      "/v1/dossier": post("PDF (base64) + claims dalam satu render", "Menjamin claims dan PDF berasal dari render yang sama.", {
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
      "/v1/dossier.html": post("HTML mentah (debug layout)", "", { content: { "text/html": { schema: { type: "string" } } } }),
      "/v1/schema.json": {
        get: { summary: "JSON Schema payload", responses: { 200: { description: "OK", content: { "application/json": { schema: { type: "object" } } } } } },
      },
    },
    components: {
      securitySchemes: { bearer: { type: "http", scheme: "bearer", description: "Nilai `API_KEY` yang diset di server." } },
      schemas: {
        Dossier: payload,
        Error: { type: "object", properties: { error: { type: "string" } } },
        ValidationError: {
          type: "object",
          properties: {
            error: { type: "string" },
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
