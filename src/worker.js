const MAX_PER_TICK = 10;

/**
 * Worker pengiriman: tiap `intervalMs` mengambil job yang jatuh tempo dan mengirimnya lewat sink.
 * Berjalan di proses yang sama dengan API (Space 1 replika), jadi tidak perlu infrastruktur tambahan.
 */
export function createWorker({ store, queue, throttle, getSink, intervalMs, now = () => Date.now(), log = {} }) {
  const state = { running: false, ticking: false, last_tick_at: null, last_error: null, processed: 0, succeeded: 0, failed_attempts: 0 };
  let timer = null;

  const markSubmission = (job, submission) =>
    store.updateMeta(job.submission_id, job.rev, { submission: { ...submission, job_id: job.id } });

  async function handle(job) {
    const { id, rev } = { id: job.submission_id, rev: job.rev };
    const meta = await store.getMeta(id, rev);
    if (!meta) {
      await queue.fail(job, "dossier tidak ditemukan (sudah dihapus?)", { retryable: false });
      return;
    }
    const [pdf, claims] = await Promise.all([store.readFile(id, rev, "dossier.pdf"), store.readFile(id, rev, "claims.json")]);
    if (!pdf || !claims) {
      await queue.fail(job, "berkas dossier hilang di penyimpanan", { retryable: false });
      return;
    }
    const sink = getSink();
    // Dicatat SEBELUM mengirim: jendela laju terpakai walau proses mati di tengah kirim.
    await throttle.record();
    try {
      const result = await sink.submit({ meta, claimsText: claims.toString("utf8"), pdf });
      await queue.complete(job, { sink: sink.name, ...result });
      await markSubmission(job, {
        state: result.dry_run ? "dry_run" : "submitted",
        sink: sink.name,
        at: new Date().toISOString(),
      });
      state.succeeded++;
    } catch (err) {
      state.failed_attempts++;
      const retryable = err.retryable !== false;
      if (err.retryAfterMs) await throttle.block(now() + err.retryAfterMs);
      const after = await queue.fail(job, err.message, { retryable, minDelayMs: err.retryAfterMs ?? 0 });
      await markSubmission(job, {
        state: after.state === "failed" ? "failed" : "retrying",
        sink: sink.name,
        error: err.message,
        at: new Date().toISOString(),
      });
      log.warn?.({ job: job.id, state: after.state }, "pengiriman gagal");
    }
  }

  /** Proses semua job jatuh tempo (maks MAX_PER_TICK). Aman dipanggil langsung dari tes. */
  async function tickOnce() {
    if (state.ticking) return 0;
    state.ticking = true;
    let n = 0;
    try {
      state.last_tick_at = new Date().toISOString();
      for (; n < MAX_PER_TICK; n++) {
        // Batas laju: tanpa izin, jangan ambil job (biarkan tetap pending).
        if (!(await throttle.check()).allowed) break;
        const job = await queue.claimDue();
        if (!job) break;
        await handle(job);
        state.processed++;
      }
      state.last_error = null;
    } catch (err) {
      state.last_error = err.message;
      log.error?.({ err: { message: err.message } }, "worker tick gagal");
    } finally {
      state.ticking = false;
    }
    return n;
  }

  return {
    tickOnce,
    async start() {
      const recovered = await queue.recover();
      if (recovered) log.info?.({ recovered }, "job running dipulihkan ke pending");
      if (intervalMs > 0) {
        timer = setInterval(tickOnce, intervalMs);
        timer.unref();
        state.running = true;
      }
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
      state.running = false;
    },
    status: () => ({ ...state, interval_ms: intervalMs }),
  };
}
