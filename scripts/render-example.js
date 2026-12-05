// Render examples/contoh-submission.json -> out/contoh.pdf (+ claims.json)
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dossierSchema } from "../src/schema.js";
import { renderDossier, closeBrowser } from "../src/render.js";

const input = process.argv[2] ?? new URL("../examples/contoh-submission.json", import.meta.url).pathname;
const outDir = process.argv[3] ?? new URL("../out/", import.meta.url).pathname;

const doc = dossierSchema.parse(JSON.parse(readFileSync(input, "utf8")));
const t0 = Date.now();
const r = await renderDossier(doc);
mkdirSync(outDir, { recursive: true });
writeFileSync(`${outDir}/dossier.pdf`, r.pdf);
writeFileSync(`${outDir}/claims.json`, r.claimsText + "\n");
console.log(`ok: ${r.pages} halaman, ${(r.pdf.length / 1024).toFixed(0)} KB, ${Date.now() - t0} ms`);
await closeBrowser();
