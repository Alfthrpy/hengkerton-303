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

/**
 * Kelas verifikasi tiap item: AUTO (diverifikasi mesin), SEMI, JURI (butuh penilaian juri).
 * PENTING: hanya JURI yang berasal dari spesifikasi tugas (PAY_DOSSIER, ACT_AD, ACT_FULL).
 * Pengelompokan AUTO/SEMI untuk kode lain adalah ASUMSI dari contoh dossier; cocokkan dengan Handbook
 * atau timpa per request lewat `scoring.item_classes`.
 */
export const DEFAULT_CLASSES = {
  EVID_BASIC: "AUTO",
  LINK_ALT: "AUTO",
  KLASTER_SIG2: "AUTO",
  KLASTER_3: "AUTO",
  ADS_NETWORK: "AUTO",
  ADS_REDIRECT: "AUTO",
  DEEP_ENV: "AUTO",
  PAY_BANK: "SEMI",
  PAY_QRIS: "SEMI",
  PAY_VA: "SEMI",
  PAY_DOSSIER: "JURI",
  ACT_AD: "JURI",
  ACT_FULL: "JURI",
};

/** Kelompok ACT_*: hanya nilai tertinggi yang dihitung (bukan dijumlahkan). */
export const ACT_GROUP = [
  "ACT_TICKET",
  "ACT_ADUAN",
  "ACT_ACK",
  "ACT_AD",
  "ACT_NXDOMAIN",
  "ACT_BLOCK",
  "ACT_MULTIRAIL",
  "ACT_FULL",
];

/** Semua kode yang dikenal sistem penilai (punya poin bawaan, kelas, atau anggota kelompok ACT). */
export const KNOWN_CODES = new Set([...Object.keys(DEFAULT_CATALOG), ...Object.keys(DEFAULT_CLASSES), ...ACT_GROUP]);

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
