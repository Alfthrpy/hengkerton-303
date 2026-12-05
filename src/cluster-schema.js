import { z } from "zod";

/** Kelas sinyal (disalin dari python/cluster_validator/signals.py; dites agar tetap sama). */
export const INDEPENDENT_SIGNALS = ["favicon_hash", "tracker_id", "tls_san", "apk_cert", "naming_pattern"];
export const WEAK_SIGNALS = ["ns_pair", "shared_ip", "asn"];

const domains = z
  .array(z.string().min(1).max(2048))
  .max(1000)
  .describe("Domain atau URL mentah. Boleh berisi skema, www., port, path, query, huruf kapital; server menormalisasi ke eTLD+1");

const signal = z.strictObject({
  signal_class: z
    .enum([...INDEPENDENT_SIGNALS, ...WEAK_SIGNALS])
    .describe(`Independen (kuat): ${INDEPENDENT_SIGNALS.join(", ")}. Lemah (tidak boleh berdiri sendiri): ${WEAK_SIGNALS.join(", ")}`),
  value: z.string().min(1).max(500).describe("Nilai sinyal, mis. hash favicon, `G-ABCDEF12`, `ca-pub-123...`, atau `ns1.x.com|ns2.x.com`"),
});

const claim = z.strictObject({
  item_code: z.string().regex(/^[A-Z0-9_]+$/, "huruf besar, angka, '_'").max(40).describe("Kode item, mis. PAY_BANK. Daftar: GET /v1/item-codes"),
  points: z.number().int().min(0).max(100).optional().describe("Opsional untuk 40 kode resmi (poin bawaan dipakai); wajib untuk kode lain"),
});

export const normalizeBody = z.strictObject({
  domains: domains.min(1),
});

export const validateBody = z.strictObject({
  domains: domains,
  signals: z.array(signal).max(500).describe("Sinyal pendukung klaster; sinyal ganda (kelas+nilai sama) dihitung sekali"),
});

export const trackBody = z.strictObject({
  seed_domain: z.string().min(1).max(2048).describe("Seed domain submission (URL mentah boleh; dinormalisasi). Unik per seed_domain untuk pengali submission"),
  cluster_id: z.string().regex(/^[A-Za-z0-9_.:-]{1,64}$/, "1-64 karakter: huruf, angka, '_', '.', ':', '-'").describe("ID klaster, mis. CL-00441. Urutan klaster = urutan pendaftaran pertama"),
  domains,
  signals: z.array(signal).max(500),
  claims: z.array(claim).max(100).default([]).describe("Klaim item klaster ini (untuk cap 20 poin dan pengali)"),
  commit: z
    .boolean()
    .default(false)
    .describe("false (bawaan) = HANYA hitung, state tidak berubah. true = simpan: klaster/submission terdaftar permanen dan memakai kuota pengali"),
});

export const issuesOf = (error) => error.issues.map((i) => ({ path: i.path.join("."), message: i.message }));
