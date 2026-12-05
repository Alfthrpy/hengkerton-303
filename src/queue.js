import { newJobId } from "./store.js";

const BACKOFF_BASE_MS = 30_000;
const BACKOFF_MAX_MS = 3_600_000;

/**
 * Antrean job pengiriman di atas Store (berkas JSON per job, jadi ikut awet di volume).
 * Status: pending -> running -> done | failed; `cancelled` bila dibatalkan sebelum jalan.
 */
export function createQueue(store, { maxAttempts = 5, now = () => Date.now() } = {}) {
  const iso = (ms) => new Date(ms).toISOString();

  return {
    maxAttempts,

    /** Buat job pengiriman. `runAt` (ms epoch) opsional = penjadwalan. Job aktif yang sama tidak digandakan. */
    async enqueue({ submission_id, rev, runAt }) {
      const active = (await store.listJobs({ limit: 1000 })).find(
        (j) => j.submission_id === submission_id && j.rev === rev && (j.state === "pending" || j.state === "running"),
      );
      if (active) return { job: active, deduped: true };
      const t = now();
      const job = {
        id: newJobId(),
        type: "submit",
        submission_id,
        rev,
        state: "pending",
        attempts: 0,
        max_attempts: maxAttempts,
        run_at: iso(runAt ?? t),
        created_at: iso(t),
        updated_at: iso(t),
        last_error: null,
        result: null,
      };
      await store.saveJob(job);
      return { job, deduped: false };
    },

    /** Ambil job jatuh tempo tertua, tandai running. null bila tidak ada. */
    async claimDue() {
      const t = now();
      const due = (await store.listJobs({ state: "pending", limit: 1000 }))
        .filter((j) => Date.parse(j.run_at) <= t)
        .sort((a, b) => a.run_at.localeCompare(b.run_at))[0];
      if (!due) return null;
      return store.saveJob({ ...due, state: "running", attempts: due.attempts + 1, updated_at: iso(t) });
    },

    complete: (job, result) => store.saveJob({ ...job, state: "done", result, last_error: null, updated_at: iso(now()) }),

    /** Gagal: jadwalkan ulang dengan backoff eksponensial, atau `failed` bila habis percobaan / tak bisa diulang. */
    async fail(job, message, { retryable = true, minDelayMs = 0 } = {}) {
      const t = now();
      if (!retryable || job.attempts >= job.max_attempts) {
        return store.saveJob({ ...job, state: "failed", last_error: message, updated_at: iso(t) });
      }
      const delay = Math.max(minDelayMs, Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (job.attempts - 1)));
      return store.saveJob({ ...job, state: "pending", last_error: message, run_at: iso(t + delay), updated_at: iso(t) });
    },

    async cancel(id) {
      const job = await store.getJob(id);
      if (!job) return { job: null };
      if (job.state !== "pending") return { job, conflict: true };
      return { job: await store.saveJob({ ...job, state: "cancelled", updated_at: iso(now()) }) };
    },

    /** Setelah crash/restart: job yang tertinggal `running` dikembalikan ke `pending`. */
    async recover() {
      let n = 0;
      for (const j of await store.listJobs({ state: "running", limit: 1000 })) {
        await store.saveJob({ ...j, state: "pending", updated_at: iso(now()) });
        n++;
      }
      return n;
    },
  };
}
