/**
 * Katalog poin bawaan, diambil dari contoh dossier.
 * Sumber kebenarannya tetap Handbook panitia: bila angkanya berubah, timpa lewat
 * `scoring.catalog` pada input, atau ubah tabel ini.
 */
export const DEFAULT_CATALOG = {
  EVID_BASIC: 1,
  LINK_ALT: 2,
  KLASTER_SIG2: 2,
  KLASTER_3: 3,
  PAY_BANK: 4,
  PAY_QRIS: 4,
  PAY_VA: 4,
  ADS_NETWORK: 3,
  ADS_REDIRECT: 3,
  DEEP_ENV: 3,
  ACT_TICKET: 3,
};

export class ScoringError extends Error {
  constructor(message) {
    super(message);
    this.name = "ScoringError";
  }
}

/** Mengembalikan klaim dengan `points` terisi + total dan skor setelah cap. */
export function scoreClaims(claims, scoring) {
  const catalog = { ...DEFAULT_CATALOG, ...(scoring.catalog ?? {}) };
  const scored = claims.map((c) => {
    const points = c.points ?? catalog[c.item_code];
    if (points === undefined) {
      throw new ScoringError(
        `item_code '${c.item_code}' tidak ada di katalog poin; isi field 'points' pada klaim ini`,
      );
    }
    return { ...c, points };
  });
  const total = scored.reduce((sum, c) => sum + c.points, 0);
  const cap = scoring.cap_per_cluster;
  return {
    claims: scored,
    total,
    cap,
    capped: Math.min(total, cap),
    overCap: total > cap,
  };
}
