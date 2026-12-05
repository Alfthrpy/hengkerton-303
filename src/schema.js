import { z } from "zod";

/**
 * Skema input "data mentah" submission.
 *
 * Teks bebas mendukung satu markup inline: `kode` (backtick) -> font monospace.
 * Semua teks di-escape sebelum masuk HTML, jadi tidak ada HTML yang bisa disisipkan.
 */

const id = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_-]*$/i, "hanya huruf, angka, '-' dan '_'")
  .max(64);

const text = z.string().max(20_000);
const shortText = z.string().max(500);

const isoDate = z.iso.datetime({ offset: true });

// ---- blok konten ---------------------------------------------------------

const paragraph = z.strictObject({
  type: z.literal("paragraph"),
  text,
});

const note = z.strictObject({
  type: z.literal("note"),
  text,
});

const bullets = z.strictObject({
  type: z.literal("bullets"),
  items: z.array(text).min(1).max(100),
});

const code = z.strictObject({
  type: z.literal("code"),
  text,
});

/** Tabel label/nilai tanpa header (mis. "Kata kunci promosi | ..."). */
const kv = z.strictObject({
  type: z.literal("kv"),
  rows: z.array(z.tuple([shortText, text])).min(1).max(200),
});

const table = z.strictObject({
  type: z.literal("table"),
  columns: z.array(shortText).min(1).max(12),
  rows: z.array(z.array(text).max(12)).max(1000),
  /** Indeks kolom (mulai 0) yang dirender monospace. */
  mono_columns: z.array(z.number().int().min(0)).max(12).optional(),
  /** Indeks kolom yang rata kanan. */
  right_columns: z.array(z.number().int().min(0)).max(12).optional(),
});

const screenshot = z.strictObject({
  type: z.literal("screenshot"),
  /** Dipakai sebagai `evidence_ref` pada klaim. */
  id: id.optional().describe("Beri id jika screenshot ini dirujuk dari claims[].evidence_ref"),
  /** Mis. "Screenshot 01 | halaman utama, viewport 1440x900, seluruh halaman". */
  title: shortText,
  /** Baris keterangan di bawah judul (URL, waktu ambil, dst). */
  caption: z.array(shortText).max(6).default([]),
  /**
   * Gambar sebagai data URI (data:image/png;base64,...). Jika kosong,
   * dirender kotak "SCREENSHOT PLACEHOLDER".
   */
  image: z
    .string()
    .regex(/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/, "harus data URI png/jpeg/webp base64")
    .optional()
    .describe("Gambar sebagai data URI base64 (png/jpeg/webp). URL TIDAK diambil server. Kosong = kotak placeholder"),
});

const block = z.discriminatedUnion("type", [
  paragraph,
  note,
  bullets,
  code,
  kv,
  table,
  screenshot,
]);

const section = z.strictObject({
  /** Dipakai sebagai `evidence_ref` pada klaim. */
  id: id.optional().describe("Beri id jika section ini dirujuk dari claims[].evidence_ref. Harus unik di seluruh section dan screenshot"),
  title: shortText,
  /** Paksa mulai di halaman baru. */
  page_break_before: z.boolean().default(false),
  blocks: z.array(block).max(200),
});

// ---- klaim ---------------------------------------------------------------

const claim = z.strictObject({
  item_code: z.string().regex(/^[A-Z0-9_]+$/, "huruf besar, angka, '_'").max(40).describe("Kode item klaim, mis. PAY_BANK. Daftar valid: GET /v1/item-codes"),
  /** Kolom "Dasar klaim" di tabel klaim. */
  basis: shortText,
  /** Wajib untuk item_code yang tidak ada di katalog poin bawaan. */
  points: z.number().int().min(0).max(100).optional().describe("Poin klaim. Opsional jika item_code ada di katalog (GET /v1/item-codes); WAJIB jika tidak"),
  /** `id` section atau screenshot yang menjadi bukti; halaman dihitung otomatis. */
  evidence_ref: id.describe("id section ATAU screenshot yang menjadi bukti. Nomor halaman dihitung server; jangan isi nomor halaman sendiri"),
  /** Mis. nomor tiket abuse. Ikut ke claims.json. */
  ref_id: shortText.optional(),
});

// ---- dokumen utama -------------------------------------------------------

export const dossierSchema = z
  .object({
    submission_id: z.string().regex(/^[A-Z0-9-]+$/, "mis. SUB-000123").max(40).describe("ID submission: huruf besar, angka, '-'. Mis. SUB-000123"),
    team: z.strictObject({
      name: shortText,
      members: z.number().int().min(1).max(50),
    }),
    seed_domain: z.string().min(1).max(253),
    category: z.strictObject({
      /** Nilai untuk `category_claim` di claims.json, mis. "judol". */
      code: z.string().max(40),
      /** Label yang tampil, mis. "Judi daring". */
      label: shortText,
    }),
    found_at: isoDate.describe("Waktu temuan, ISO-8601 DENGAN offset zona. Mis. 2026-12-05T14:20:00+07:00 (+07:00 tampil WIB)"),
    submitted_at: isoDate.describe("Waktu submit, ISO-8601 dengan offset zona"),
    cluster: z.strictObject({
      id: shortText,
      verified_domains: z.number().int().min(1).max(10_000),
    }),
    data_classification: shortText,

    summary: text.describe("Ringkasan temuan (satu paragraf). Markup inline: `kode` jadi monospace; HTML di-escape"),
    claims: z.array(claim).min(1).max(100).describe("Klaim poin. item_code tidak boleh ganda; tiap evidence_ref harus menunjuk id section/screenshot yang ada di payload. Halaman bukti dihitung server"),
    integrity: z.array(text).max(20).default([]),

    sections: z.array(section).min(1).max(50).describe("Bagian dokumen sesuai urutan. Dinomori otomatis mulai 2 (bagian 1 = blok claims.json, dibuat otomatis)"),

    // field tambahan untuk claims.json
    cluster_claim: z.array(z.string().max(253)).max(500).default([]),
    cluster_claim_note: text.optional(),
    tools_used: z.array(shortText).max(50).default([]),
    ai_used: z.array(shortText).max(50).default([]),
    contact: shortText,

    /** Teks kop/footer. Semua opsional; bawaan mengikuti contoh dossier. */
    branding: z
      .object({
        title: shortText.default("HACKATHON 303 | BERANTAS WEB ILEGAL DI INDO"),
        subtitle: shortText.default("IMPHNEN | didukung AMD dan Netra Runtime"),
        footer: shortText.default("Hackathon 303 | IMPHNEN | IMPHNEN 2026"),
      })
      .default({
        title: "HACKATHON 303 | BERANTAS WEB ILEGAL DI INDO",
        subtitle: "IMPHNEN | didukung AMD dan Netra Runtime",
        footer: "Hackathon 303 | IMPHNEN | IMPHNEN 2026",
      }),

    /** Paragraf pernyataan penutup. Kosongkan untuk tidak menampilkan. */
    closing_statement: text.optional(),

    /** Opsional: timpa konfigurasi skor. */
    scoring: z
      .object({
        cap_per_cluster: z.number().int().min(1).max(1000).default(20),
        handbook_ref: shortText.default("Handbook Bagian 6"),
        /** Tambahan/timpaan katalog poin: { ITEM_CODE: poin }. */
        catalog: z.record(z.string(), z.number().int().min(0).max(100)).optional(),
      })
      .default({ cap_per_cluster: 20, handbook_ref: "Handbook Bagian 6" }),
  })
  .superRefine((doc, ctx) => {
    // id section + screenshot harus unik
    const seen = new Map();
    const register = (refId, path) => {
      if (!refId) return;
      if (seen.has(refId)) {
        ctx.addIssue({
          code: "custom",
          path,
          message: `id '${refId}' dipakai ganda (juga di ${seen.get(refId)})`,
        });
      } else {
        seen.set(refId, path.join("."));
      }
    };
    doc.sections.forEach((s, si) => {
      register(s.id, ["sections", si, "id"]);
      s.blocks.forEach((b, bi) => {
        if (b.type === "screenshot") register(b.id, ["sections", si, "blocks", bi, "id"]);
      });
    });
    doc.claims.forEach((c, ci) => {
      if (!seen.has(c.evidence_ref)) {
        ctx.addIssue({
          code: "custom",
          path: ["claims", ci, "evidence_ref"],
          message: `tidak ada section/screenshot dengan id '${c.evidence_ref}'`,
        });
      }
    });
    const codes = new Set();
    doc.claims.forEach((c, ci) => {
      if (codes.has(c.item_code)) {
        ctx.addIssue({
          code: "custom",
          path: ["claims", ci, "item_code"],
          message: `item_code '${c.item_code}' diklaim ganda`,
        });
      }
      codes.add(c.item_code);
    });
  });
