/**
 * "Sink" = tujuan pengiriman dossier. Tujuan sebenarnya belum ada, jadi yang tersedia:
 *   dry-run (bawaan)  tidak mengirim apa pun keluar; hanya menandai bahwa pengiriman AKAN dilakukan.
 *   webhook           POST multipart ke SUBMIT_URL (generik; sesuaikan bila tujuan nyata sudah diketahui).
 * Untuk tujuan baru: tambahkan satu entri di `createSink` yang mengembalikan { name, submit }.
 */

export class SinkError extends Error {
  constructor(message, { retryable = true, retryAfterMs = null } = {}) {
    super(message);
    this.name = "SinkError";
    this.retryable = retryable;
    this.retryAfterMs = retryAfterMs; // dari header Retry-After bila ada
  }
}

const MAX_RETRY_AFTER_MS = 3_600_000;

/** Retry-After: detik, atau tanggal HTTP. null bila tidak ada/tidak valid; dibatasi 1 jam. */
export function parseRetryAfter(value, nowMs = Date.now()) {
  if (!value) return null;
  const secs = Number(value);
  const ms = Number.isFinite(secs) ? secs * 1000 : Date.parse(value) - nowMs;
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return Math.min(ms, MAX_RETRY_AFTER_MS);
}

const RESPONSE_EXCERPT = 300;

/**
 * @param env  objek env (process.env)
 * @returns {{ name: string, submit: (input: {meta: object, claimsText: string, pdf: Buffer}) => Promise<object> }}
 */
export function createSink(env = process.env) {
  const name = env.SUBMIT_SINK || "dry-run";

  if (name === "dry-run") {
    return {
      name,
      async submit({ meta }) {
        return {
          dry_run: true,
          note: "tidak ada pengiriman keluar (SUBMIT_SINK=dry-run). Set SUBMIT_SINK=webhook dan SUBMIT_URL bila tujuan sudah ada.",
          would_send: { submission_id: meta.submission_id, rev: meta.rev, bytes: meta.bytes, sha256: meta.sha256 },
        };
      },
    };
  }

  if (name === "webhook") {
    const raw = env.SUBMIT_URL;
    if (!raw) throw new Error("SUBMIT_SINK=webhook membutuhkan SUBMIT_URL");
    let url;
    try {
      url = new URL(raw);
    } catch {
      throw new Error("SUBMIT_URL bukan URL valid");
    }
    if (url.protocol !== "https:" && !(url.protocol === "http:" && env.SUBMIT_ALLOW_HTTP === "true")) {
      throw new Error("SUBMIT_URL harus https (http hanya dengan SUBMIT_ALLOW_HTTP=true, untuk pengujian lokal)");
    }
    const token = env.SUBMIT_TOKEN || "";
    const timeoutMs = Number(env.SUBMIT_TIMEOUT_MS ?? 30_000);

    return {
      name,
      async submit({ meta, claimsText, pdf }) {
        const form = new FormData();
        form.set("meta", new Blob([JSON.stringify(meta)], { type: "application/json" }), "meta.json");
        form.set("claims", new Blob([claimsText], { type: "application/json" }), "claims.json");
        form.set("dossier", new Blob([pdf], { type: "application/pdf" }), `${meta.submission_id}.pdf`);

        const headers = { "idempotency-key": `${meta.submission_id}:${meta.rev}` };
        if (token) headers.authorization = `Bearer ${token}`;

        let res;
        try {
          // redirect: manual supaya token tidak ikut terkirim ke host lain.
          res = await fetch(url, { method: "POST", body: form, headers, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
        } catch (err) {
          throw new SinkError(`gagal menghubungi tujuan: ${err.name === "TimeoutError" ? "timeout" : err.message}`);
        }
        const excerpt = (await res.text().catch(() => "")).slice(0, RESPONSE_EXCERPT);

        if (res.status >= 200 && res.status < 300) return { status: res.status, response_excerpt: excerpt };
        if (res.status >= 300 && res.status < 400) {
          throw new SinkError(`tujuan mengalihkan (${res.status}); redirect tidak diikuti`, { retryable: false });
        }
        const retryable = res.status >= 500 || res.status === 408 || res.status === 429;
        throw new SinkError(`tujuan menolak: HTTP ${res.status} ${excerpt}`.trim(), {
          retryable,
          retryAfterMs: parseRetryAfter(res.headers.get("retry-after")),
        });
      },
    };
  }

  throw new Error(`SUBMIT_SINK tidak dikenal: ${name} (pilihan: dry-run, webhook)`);
}
