import Fastify from "fastify";
import { z } from "zod";
import { timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { dossierSchema } from "./schema.js";
import { ScoringError } from "./scoring.js";
import { renderDossier, closeBrowser } from "./render.js";
import { buildOpenApi, SWAGGER_HTML } from "./openapi.js";

const PORT = Number(process.env.PORT ?? 3000);
const API_KEY = process.env.API_KEY ?? "";
// Halaman informasi tanpa data sensitif; sisanya butuh API key bila di-set.
const PUBLIC_PATHS = new Set(["/", "/healthz", "/docs", "/swagger", "/openapi.json"]);
const BODY_LIMIT = Number(process.env.BODY_LIMIT_MB ?? 25) * 1024 * 1024;

export function buildServer() {
  // Sengaja tidak mencatat body request: dossier memuat data temuan.
  const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? "info" }, bodyLimit: BODY_LIMIT });

  app.addHook("onRequest", async (req, reply) => {
    if (!API_KEY || PUBLIC_PATHS.has(req.url.split("?")[0])) return;
    const given = Buffer.from((req.headers.authorization ?? "").replace(/^Bearer\s+/i, ""));
    const want = Buffer.from(API_KEY);
    if (given.length !== want.length || !timingSafeEqual(given, want)) {
      return reply.code(401).send({ error: "unauthorized" });
    }
  });

  app.get("/healthz", async () => ({ ok: true }));

  app.get("/", async () => ({
    service: "dossier-pdf",
    docs: "/docs",
    swagger: "/swagger",
    auth: API_KEY ? "Authorization: Bearer <API_KEY>" : "none",
    endpoints: ["POST /v1/dossier.pdf", "POST /v1/claims.json", "POST /v1/dossier", "POST /v1/dossier.html", "GET /v1/schema.json"],
  }));

  // Swagger UI (aset dari CDN jsDelivr di peramban). "Authorize" -> isi API key untuk Try it out.
  const openapi = buildOpenApi({ authRequired: Boolean(API_KEY) });
  app.get("/openapi.json", async () => openapi);
  app.get("/swagger", async (_req, reply) => reply.header("content-type", "text/html; charset=utf-8").send(SWAGGER_HTML));

  const apiDoc = readFileSync(new URL("../docs/API.md", import.meta.url), "utf8");
  app.get("/docs", async (_req, reply) => reply.header("content-type", "text/markdown; charset=utf-8").send(apiDoc));

  // JSON Schema dari skema input yang sama dengan validasi (selalu sinkron).
  app.get("/v1/schema.json", async () => z.toJSONSchema(dossierSchema, { io: "input" }));

  /** Validasi + render. Mengembalikan hasil render atau mengirim error 400/422. */
  async function render(req, reply) {
    const parsed = dossierSchema.safeParse(req.body);
    if (!parsed.success) {
      reply.code(400).send({
        error: "input tidak valid",
        issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
      });
      return null;
    }
    try {
      return { doc: parsed.data, ...(await renderDossier(parsed.data)) };
    } catch (err) {
      if (err instanceof ScoringError) {
        reply.code(422).send({ error: err.message });
        return null;
      }
      throw err;
    }
  }

  // PDF dossier. Header X-Pages berisi jumlah halaman.
  app.post("/v1/dossier.pdf", async (req, reply) => {
    const r = await render(req, reply);
    if (!r) return;
    return reply
      .header("content-type", "application/pdf")
      .header("content-disposition", `inline; filename="dossier-${r.doc.submission_id}.pdf"`)
      .header("x-pages", String(r.pages))
      .send(Buffer.from(r.pdf));
  });

  // claims.json yang cocok dengan PDF (nomor halaman bukti sudah dihitung).
  app.post("/v1/claims.json", async (req, reply) => {
    const r = await render(req, reply);
    if (!r) return;
    return reply.header("content-type", "application/json").send(r.claimsText + "\n");
  });

  // Keduanya sekaligus: PDF base64 + claims.json, supaya dijamin satu render yang sama.
  app.post("/v1/dossier", async (req, reply) => {
    const r = await render(req, reply);
    if (!r) return;
    return {
      submission_id: r.doc.submission_id,
      pages: r.pages,
      claims: r.claims,
      pdf_base64: Buffer.from(r.pdf).toString("base64"),
    };
  });

  // HTML mentah, berguna untuk debugging layout.
  app.post("/v1/dossier.html", async (req, reply) => {
    const r = await render(req, reply);
    if (!r) return;
    return reply.header("content-type", "text/html; charset=utf-8").send(r.html);
  });

  app.setErrorHandler((err, req, reply) => {
    if (err.statusCode && err.statusCode < 500) {
      return reply.code(err.statusCode).send({ error: err.message });
    }
    req.log.error({ err: { message: err.message } }, "render gagal");
    reply.code(500).send({ error: "gagal merender dossier" });
  });

  app.addHook("onClose", closeBrowser);
  return app;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const app = buildServer();
  for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => app.close().then(() => process.exit(0)));
  await app.listen({ port: PORT, host: "0.0.0.0" });
}
