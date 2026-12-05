// PDF yang tetap melewati batas keras -> 413 payload_too_large.
process.env.PDF_MAX_BYTES = "20000";

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { buildServer } = await import("../src/server.js");
const { closeBrowser } = await import("../src/render.js");
after(() => closeBrowser());

test("PDF melewati batas keras -> 413 payload_too_large (bukan 500)", async (t) => {
  const app = buildServer({ dataDir: mkdtempSync(join(tmpdir(), "big-")), workerIntervalMs: 0 });
  t.after(() => app.close());
  const payload = JSON.parse(readFileSync(new URL("../examples/minimal.json", import.meta.url)));
  for (const url of ["/v1/dossier", "/v1/dossier.pdf", "/v1/claims.json"]) {
    const res = await app.inject({ method: "POST", url, payload });
    assert.equal(res.statusCode, 413, url);
    assert.equal(res.json().code, "payload_too_large");
    assert.match(res.json().error, /melebihi batas/);
  }
  // validate tidak merender, jadi tetap lolos
  assert.equal((await app.inject({ method: "POST", url: "/v1/validate", payload })).statusCode, 200);
});
