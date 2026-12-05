/**
 * Katalog resmi 40 item_code: poin bawaan dan kelas verifikasi.
 *   AUTO = diverifikasi mesin, SEMI = semi-otomatis, JURI = butuh penilaian juri.
 * Bagian (A.1-A.5) mengikuti tabel panitia. Tiap request bisa menimpa poin lewat `scoring.catalog`
 * dan kelas lewat `scoring.item_classes`.
 */
export const ITEM_CATALOG = {
  // A.1 Bukti dasar
  EVID_BASIC: { points: 1, class: "AUTO", section: "A.1" },
  EVID_ACTIVE: { points: 1, class: "AUTO", section: "A.1" },
  EVID_KEYWORD: { points: 1, class: "AUTO", section: "A.1" },
  EVID_FINGERPRINT: { points: 1, class: "AUTO", section: "A.1" },
  LINK_ALT: { points: 2, class: "AUTO", section: "A.1" },
  // A.2 Klaster
  KLASTER_SIG1: { points: 1, class: "AUTO", section: "A.2" },
  KLASTER_SIG2: { points: 2, class: "AUTO", section: "A.2" },
  KLASTER_3: { points: 3, class: "AUTO", section: "A.2" },
  KLASTER_10: { points: 3, class: "AUTO", section: "A.2" },
  KLASTER_DOSSIER: { points: 3, class: "SEMI", section: "A.2" },
  // A.3 Akses lebih dalam
  DEEP_DIRLIST: { points: 2, class: "AUTO", section: "A.3" },
  DEEP_SOURCEMAP: { points: 2, class: "AUTO", section: "A.3" },
  DEEP_GIT: { points: 3, class: "AUTO", section: "A.3" },
  DEEP_LOG: { points: 3, class: "AUTO", section: "A.3" },
  DEEP_ENV: { points: 3, class: "AUTO", section: "A.3" },
  DEEP_PMA: { points: 3, class: "SEMI", section: "A.3" },
  DEEP_SQL: { points: 3, class: "AUTO", section: "A.3" },
  DEEP_SOURCE: { points: 3, class: "SEMI", section: "A.3" },
  DEEP_DATA: { points: 4, class: "SEMI", section: "A.3" },
  DEEP_WRITE: { points: 4, class: "SEMI", section: "A.3" },
  // A.4 Uang dan legal
  LEGAL_CLAIM: { points: 2, class: "AUTO", section: "A.4" },
  LEGAL_INCONSISTENT: { points: 3, class: "SEMI", section: "A.4" },
  ADS_NETWORK: { points: 3, class: "AUTO", section: "A.4" },
  ADS_REDIRECT: { points: 3, class: "AUTO", section: "A.4" },
  ADS_AUDIT: { points: 3, class: "AUTO", section: "A.4" },
  ADS_STORE: { points: 3, class: "AUTO", section: "A.4" },
  PAY_BANK: { points: 4, class: "SEMI", section: "A.4" },
  PAY_EWALLET: { points: 4, class: "SEMI", section: "A.4" },
  PAY_QRIS: { points: 4, class: "SEMI", section: "A.4" },
  PAY_VA: { points: 4, class: "AUTO", section: "A.4" },
  PAY_MAP: { points: 4, class: "SEMI", section: "A.4" },
  PAY_DOSSIER: { points: 4, class: "JURI", section: "A.4" },
  // A.5 Tindakan terverifikasi (milestone: hanya nilai tertinggi yang dihitung)
  ACT_TICKET: { points: 3, class: "SEMI", section: "A.5" },
  ACT_ADUAN: { points: 3, class: "SEMI", section: "A.5" },
  ACT_ACK: { points: 4, class: "SEMI", section: "A.5" },
  ACT_AD: { points: 5, class: "JURI", section: "A.5" },
  ACT_NXDOMAIN: { points: 5, class: "AUTO", section: "A.5" },
  ACT_BLOCK: { points: 5, class: "AUTO", section: "A.5" },
  ACT_MULTIRAIL: { points: 5, class: "SEMI", section: "A.5" },
  ACT_FULL: { points: 5, class: "JURI", section: "A.5" },
};

/** Poin bawaan per kode. */
export const DEFAULT_CATALOG = Object.fromEntries(Object.entries(ITEM_CATALOG).map(([k, v]) => [k, v.points]));
/** Kelas verifikasi bawaan per kode. */
export const DEFAULT_CLASSES = Object.fromEntries(Object.entries(ITEM_CATALOG).map(([k, v]) => [k, v.class]));

/** Kelompok ACT_* (A.5): tidak dijumlahkan, hanya nilai tertinggi yang dihitung. */
export const ACT_GROUP = Object.keys(ITEM_CATALOG).filter((k) => k.startsWith("ACT_"));

/** Semua kode yang dikenal sistem penilai. */
export const KNOWN_CODES = new Set(Object.keys(ITEM_CATALOG));

export class ScoringError extends Error {
  constructor(message) {
    super(message);
    this.name = "ScoringError";
  }
}

/**
 * Hitung skor. Urutan aturan (setiap aturan memakai hasil aturan sebelumnya):
 *   1. Item kelas JURI bernilai 0 bila tidak ada item kelas AUTO yang valid (poin > 0) di payload.
 *   2. Item bernilai 5 poin bernilai 0 bila tidak ada item valid bernilai 1-4 poin.
 *   3. Kelompok ACT_*: hanya nilai tertinggi yang dihitung (sisanya 0; seri = yang pertama).
 *   4. Total = jumlah poin efektif; skor berlaku = min(total, cap_per_cluster).
 *
 * Mengembalikan klaim dengan `points` (diklaim) dan `effective_points` (setelah aturan), serta `warnings`.
 */
export function scoreClaims(claims, scoring) {
  const catalog = { ...DEFAULT_CATALOG, ...(scoring.catalog ?? {}) };
  const classes = { ...DEFAULT_CLASSES, ...(scoring.item_classes ?? {}) };
  const warnings = [];

  const scored = claims.map((c, i) => {
    const known = KNOWN_CODES.has(c.item_code);
    if (!known) {
      if (scoring.strict_catalog) {
        throw new ScoringError(
          `item_code '${c.item_code}' tidak dikenal sistem penilai (mode strict_catalog aktif); pakai kode dari GET /v1/item-codes`,
        );
      }
      warnings.push({
        code: "unknown_item_code",
        path: `claims.${i}.item_code`,
        message: `'${c.item_code}' tidak ada di katalog GET /v1/item-codes; sistem audit penerima kemungkinan tidak menilainya`,
      });
    }
    const points = c.points ?? catalog[c.item_code];
    if (points === undefined) {
      throw new ScoringError(
        `item_code '${c.item_code}' tidak ada di katalog poin; isi field 'points' pada klaim ini`,
      );
    }
    return { ...c, points, effective_points: points, adjustment: null, item_class: classes[c.item_code] ?? null };
  });

  // 1. JURI butuh minimal satu AUTO valid.
  const hasAuto = scored.some((c) => c.item_class === "AUTO" && c.points > 0);
  if (!hasAuto) {
    for (const c of scored) {
      if (c.item_class === "JURI" && c.effective_points > 0) {
        c.effective_points = 0;
        c.adjustment = "kelas JURI bernilai 0: tidak ada item kelas AUTO yang valid di payload";
      }
    }
  }

  // 2. Item 5 poin butuh minimal satu item valid 1-4 poin (setelah aturan 1).
  const hasLow = scored.some((c) => c.effective_points >= 1 && c.effective_points <= 4);
  if (!hasLow) {
    for (const c of scored) {
      if (c.points === 5 && c.effective_points > 0) {
        c.effective_points = 0;
        c.adjustment = "item 5 poin bernilai 0: tidak ada item valid bernilai 1-4 poin di payload";
      }
    }
  }

  // 3. Kelompok ACT_*: hanya yang tertinggi.
  const act = scored.filter((c) => ACT_GROUP.includes(c.item_code) && c.effective_points > 0);
  if (act.length > 1) {
    const best = act.reduce((a, b) => (b.effective_points > a.effective_points ? b : a));
    for (const c of act) {
      if (c !== best) {
        c.effective_points = 0;
        c.adjustment = `kelompok ACT_* hanya menghitung nilai tertinggi (${best.item_code}, ${best.effective_points} poin)`;
      }
    }
  }

  const total = scored.reduce((sum, c) => sum + c.effective_points, 0);
  const declaredTotal = scored.reduce((sum, c) => sum + c.points, 0);
  const cap = scoring.cap_per_cluster;
  return {
    claims: scored,
    declaredTotal,
    total,
    cap,
    capped: Math.min(total, cap),
    overCap: total > cap,
    warnings,
  };
}
