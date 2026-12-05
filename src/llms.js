import { readFileSync } from "node:fs";

const minimal = readFileSync(new URL("../examples/minimal.json", import.meta.url), "utf8").trim();

/** Panduan ringkas untuk agent (format llms.txt). `base` = URL dasar layanan, `auth` = apakah API key dipakai. */
export function buildLlmsTxt(base, auth) {
  return `# Dossier PDF API

> Kirim JSON data mentah submission, terima PDF "Dossier Temuan" dan claims.json. Nomor halaman bukti dihitung server dari hasil render, jadi PDF dan claims.json selalu konsisten.

Base URL: ${base}
Auth: ${auth ? "header \`Authorization: Bearer <API_KEY>\` wajib untuk semua /v1/*. Halaman informasi (/, /llms.txt, /docs, /swagger, /openapi.json, /ui, /healthz) terbuka." : "tidak ada"}
OpenAPI 3.1: ${base}/openapi.json
Swagger UI: ${base}/swagger
Dokumen lengkap: ${base}/docs
JSON Schema payload: ${base}/v1/schema.json (dengan deskripsi tiap field)

## Alur yang disarankan
1. GET /v1/item-codes -> item_code valid beserta poinnya.
2. Susun payload. Mulai dari contoh: GET /v1/example (lengkap, 12 bagian, semua tipe blok) atau GET /v1/example?kind=minimal; ubah isinya, jangan mengarang struktur. Contoh minimal juga ada di bagian bawah halaman ini.
3. POST /v1/validate -> cepat, TANPA render dan tidak dihitung sebagai render (aman dipanggil berulang). Ulangi sampai {"valid": true}. Baca issues[].path dan hint untuk memperbaiki.
4. Render. Pilih salah satu:
   - POST /v1/dossier -> {"pages", "claims", "pdf_base64"}. PDF dan claims dari satu render yang sama. Pilih ini bila Anda butuh PDF DAN claims.json sekaligus (disarankan untuk agent).
   - POST /v1/dossier.pdf -> biner PDF (header X-Pages). Pilih ini bila hanya butuh berkas PDF dan bisa langsung menyimpannya.
   - POST /v1/claims.json -> hanya claims.json.
   - POST /v1/dossiers -> render DAN simpan di server (lihat bagian di bawah); dipakai bila dossier akan dikirim ke tujuan akhir.
5. Pakai hasil server apa adanya (PDF + claims.json). Jangan menghitung atau mengisi evidence_page sendiri. Langkah ini TIDAK mengirim apa pun ke tujuan akhir; pengiriman hanya terjadi lewat POST /v1/dossiers/{id}/submit (lihat bagian di bawah).

## Menyimpan dan mengirim (opsional)
- POST /v1/dossiers -> render + SIMPAN sebagai revisi baru; respons berisi metadata dan links (pdf, claims, payload, submit). Tambahkan ?submit=true untuk langsung mengantrekan pengiriman.
- GET /v1/dossiers (tiap item punya "no": 1 = tertua; ?order=asc|desc&offset=&limit=), GET /v1/dossiers/{id}[?rev=], GET /v1/dossiers/{id}/pdf, DELETE /v1/dossiers/{id}[?rev=] (permanen).
- Ambil dossier ke-N: GET /v1/dossiers/by-number/{n} (atau .../pdf, .../claims.json); n=1 tertua, n=last terbaru. Nomor bergeser bila ada yang dihapus; untuk rujukan tetap pakai submission_id + rev.
- Manusia bisa melihat dan mengunduh lewat halaman web ${base}/ui (API key diketik di halaman).
- POST /v1/dossiers/{id}/submit[?rev=&run_at=ISO8601+offset] -> antrekan pengiriman, opsional terjadwal. GET /v1/jobs, GET /v1/jobs/{id}, DELETE /v1/jobs/{id} (batalkan yang pending).
- BATAS LAJU: tujuan hanya menerima 1 submission per 5 menit, global untuk semua dossier. Job diantrekan dan dikirim satu per satu; N dossier butuh sekitar N x 5 menit. Respons submit memuat estimated_submit_at; GET /v1/worker memuat next_submit_allowed_at dan pending_jobs. Jangan mengulang-ulang submit: job aktif yang sama tidak digandakan.
- Pengiriman memakai sink yang dikonfigurasi server. Bawaan "dry-run": TIDAK mengirim ke mana pun, hanya menandai submission.state="dry_run". Cek GET /v1/worker untuk sink aktif.
- Cek GET /v1/storage sebelum mengandalkan data tersimpan: durable=false berarti data hilang saat server restart.

## Aturan payload (penyebab 400 paling sering)
- Opsional "branding" (title, subtitle, footer): bila dikosongkan, kop dan footer memakai bawaan "HACKATHON 303 | BERANTAS WEB ILEGAL DI INDO / IMPHNEN ...". Isi sendiri bila acaranya lain.
- Strict: field yang tidak dikenal DITOLAK. Periksa ejaan; gunakan evidence_ref (bukan evidence_page).
- seed_domain: SATU domain huruf kecil, tanpa http://, tanpa www., tanpa path, tanpa port (mis. contoh-slot123.xyz).
- category.code hanya: judol | penipuan | ilegal_lain | tidak_yakin.
- found_at tidak boleh setelah submitted_at, tidak lebih dari 24 jam sebelumnya, dan tidak di masa depan.
- ai_used WAJIB minimal 1 entri (tampil di bagian "Metode"; ai_role opsional untuk peran AI).
- Skor: JURI (PAY_DOSSIER, ACT_AD, ACT_FULL) = 0 tanpa item AUTO; item 5 poin = 0 tanpa item 1-4 poin; kelompok ACT_* hanya nilai tertinggi; skor berlaku = min(total efektif, 20). Lihat effective_points dan adjustment di /v1/validate.
- item_code di luar /v1/item-codes -> warnings[] (periksa selalu); scoring.strict_catalog=true menolaknya.
- Setiap claims[].evidence_ref harus sama dengan id sebuah section atau screenshot di payload yang sama.
- item_code tidak boleh ganda. Katalog resmi 40 kode (poin bawaan + kelas AUTO/SEMI/JURI) ada di /v1/item-codes; "points" hanya perlu untuk kode di luar katalog atau menimpa poin bawaan.
- found_at dan submitted_at: ISO-8601 dengan offset zona, mis. 2026-12-05T14:20:00+07:00.
- Teks bebas: hanya markup \`kode\` (monospace). HTML tidak dirender, selalu di-escape.
- Tipe blok section: paragraph, note, bullets, code, kv, table, screenshot. Bagian 1 (claims.json) dibuat otomatis; section buatan Anda bernomor mulai 2.
- Screenshot: "image" = data URI base64 (png/jpeg/webp). URL tidak diambil. Tanpa image muncul kotak placeholder.
- Batas: body 25 MB; PDF final maks 25 MB (gambar dikompres otomatis bila besar, lalu 413 payload_too_large bila tetap melebihi), 1 render sekitar 1 detik, maks 3 render paralel (sisanya antre).

## Format error
HTTP 4xx/5xx dengan JSON: {"error": "<pesan>", "code": "<kode>", "hint": "<langkah perbaikan>", "issues": [{"path": "claims.0.evidence_ref", "message": "..."}]}
- 400 invalid_payload / invalid_json  -> perbaiki sesuai issues[].path
- 401 unauthorized                     -> periksa header Authorization
- 413 payload_too_large                -> kecilkan gambar
- 422 unknown_item_code                -> isi "points" atau pakai kode dari /v1/item-codes
- 500 render_failed                    -> coba lagi; jika berulang, laporkan ke pemilik layanan

## Contoh payload minimal
${minimal}
`;
}
