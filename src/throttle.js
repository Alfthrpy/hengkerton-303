/**
 * Pembatas laju pengiriman: tujuan hanya menerima 1 submission per `minIntervalMs` (bawaan 5 menit).
 * Berlaku GLOBAL untuk semua dossier, dan disimpan di state.json supaya restart tidak membuka jendela baru.
 *
 * Yang dihitung sebagai "satu submission" adalah setiap PERCOBAAN yang benar-benar memanggil sink
 * (berhasil atau gagal), dicatat SEBELUM dikirim, jadi crash di tengah kirim pun tetap dihitung.
 * Bila tujuan membalas 429 + Retry-After, `block()` menunda sampai waktu itu bila lebih lama dari interval.
 */
export function createThrottle(store, { minIntervalMs, now = () => Date.now() }) {
  return {
    minIntervalMs,

    /** { allowed, nextAt (ms epoch), waitMs, lastAttemptAt, blockedUntil } */
    async check() {
      const { last_attempt_at, blocked_until } = await store.getState();
      const t = now();
      const last = last_attempt_at ? Date.parse(last_attempt_at) : null;
      const blocked = blocked_until ? Date.parse(blocked_until) : null;
      const nextAt = Math.max(last !== null ? last + minIntervalMs : 0, blocked ?? 0, t);
      return {
        allowed: nextAt <= t,
        nextAt,
        waitMs: Math.max(0, nextAt - t),
        lastAttemptAt: last_attempt_at ?? null,
        blockedUntil: blocked_until && blocked > t ? blocked_until : null,
      };
    },

    /** Catat bahwa satu percobaan pengiriman dimulai sekarang. */
    record: () => store.saveState({ last_attempt_at: new Date(now()).toISOString() }),

    /** Tunda semua pengiriman sampai `untilMs` (mis. dari Retry-After). Tidak pernah memajukan. */
    async block(untilMs) {
      const cur = (await store.getState()).blocked_until;
      if (cur && Date.parse(cur) >= untilMs) return;
      await store.saveState({ blocked_until: new Date(untilMs).toISOString() });
    },
  };
}
