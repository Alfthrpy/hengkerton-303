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
1. GET /v1/item-codes -> item_code valid beserta poinnya. Untuk klaster/domain: lihat bagian "Domain, klaster, dan kuota skor" di bawah.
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

## Domain, klaster, dan kuota skor (modul cluster_validator)
Dipakai SEBELUM menyusun payload dossier, untuk mengisi \`cluster_claim\`, \`cluster.verified_domains\`, dan klaim KLASTER_*.
Alur: (1) GET /v1/clusters/signal-classes -> (2) POST /v1/domains/normalize -> (3) POST /v1/clusters/validate -> (4) POST /v1/clusters/track (preview) -> (5) POST /v1/clusters/track dengan commit=true -> (6) GET /v1/clusters/{cluster_id}/export?seed_domain=... -> salin hasilnya ke payload dossier.
- Normalisasi: URL mentah (skema, www., port, path, huruf kapital) -> normalized_host + etld_plus_one (mis. m.slot123.xyz dan rtp.slot123.xyz -> slot123.xyz). unique_etld_plus_one siap dipakai sebagai cluster_claim. IP dan host tanpa domain terdaftar masuk "rejected" dengan kode.
- Sinyal independen/kuat: favicon_hash, tracker_id (G-, GTM-, ca-pub-, Pixel), tls_san, apk_cert, naming_pattern. Sinyal LEMAH: ns_pair, shared_ip, asn. Sinyal lemah TIDAK boleh berdiri sendiri: klaster yang hanya punya sinyal lemah = INVALID (HTTP tetap 200; baca "valid" dan "errors").
- Format sinyal: {"signal_class":"favicon_hash","value":"9f3b1c7a"}. signal_class di luar daftar ditolak (400).
- recommended_item_codes (semua yang syaratnya terpenuhi): KLASTER_SIG1 (>=1 sinyal independen, 1 poin); KLASTER_SIG2 (>=2 sinyal dari >=2 kelas independen, 2 poin); KLASTER_3 (>=3 domain eTLD+1 unik + >=2 kelas, 3 poin); KLASTER_10 (>=10 domain unik + >=2 kelas, 3 poin). Domain dihitung per eTLD+1, bukan per host: 3 subdomain dari satu domain = 1 domain.
- Cap dan pengali (POST /v1/clusters/track): total poin klaim satu klaster maks 20 (kelebihan dipotong + warning cap_exceeded). Klaster ke-1..4 = 1.0x, ke-5 dst. = 0.5x. Submission ke-1..60 (unik per seed_domain) = 1.0x, ke-61 dst. = 0.5x. effective_points = capped_points x kedua pengali.
- PENTING: track TANPA commit=true hanyalah PREVIEW (state tidak berubah; aman diulang). commit=true mendaftarkan klaster/submission PERMANEN dan memakai kuota pengali; TIDAK ada endpoint pembatalan. Jangan commit untuk uji coba. GET /v1/clusters/state menampilkan next_cluster_multiplier dan next_submission_multiplier.
- track memakai katalog resmi + aturan skor dossier lebih dulu (points opsional untuk 40 kode resmi). Klaim KLASTER_* yang tidak didukung data klaster muncul di cluster_claims_unsupported dan warnings.
- Hasil export (cluster_claim, item_codes) disalin ke payload dossier: cluster_claim -> field cluster_claim; item_codes -> klaim di claims[] (isi basis dan evidence_ref sendiri).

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
- Isi section BEBAS: section = {id?, title, page_break_before?, blocks[]}; tidak ada skema khusus per jenis temuan (bukti aktif, pembayaran, "Pemeriksaan lebih dalam", dst. semuanya hanya section berisi blok). Tambahkan blok sebanyak perlu; urutan dipertahankan. Maks 200 blok/section, 50 section. Jangan menulis nomor di title: server menomori mulai 2.
- Contoh nyata semua tipe blok: GET /v1/example. Rincian lengkap + resep lampiran: ${base}/docs (bagian "Referensi tipe blok").

## Tipe blok (field wajib; field lain ditolak)
- {"type":"paragraph","text":"..."}  paragraf.
- {"type":"note","text":"..."}  catatan miring kecil.
- {"type":"bullets","items":["...","..."]}  daftar (1-100 butir).
- {"type":"code","text":"baris1\\nbaris2"}  monospace, isi MENTAH apa adanya (cocok untuk .env, .git/config, log, header HTTP, JSON). Maks 20.000 karakter per blok; pecah bila lebih. Sampai 40 baris dijaga utuh di satu halaman, lebih panjang boleh terbelah.
- {"type":"kv","rows":[["NAMA","nilai"],["APP_ENV","\`production\`"]]}  tabel label/nilai tanpa header (1-200 baris). Rapi untuk daftar variabel.
- {"type":"table","columns":["Target","Hasil","Keterangan"],"rows":[["/.env","200 OK","..."]],"mono_columns":[0],"right_columns":[]}  tabel ber-header, 1-12 kolom, maks 1000 baris; kolom diindeks dari 0; sel boleh lebih sedikit dari kolom, tidak boleh lebih.
- {"type":"screenshot","id":"ss-05","title":"Screenshot 05 | ...","caption":["URL ... | diambil ..."],"image":"data:image/png;base64,..."}  gambar. image = data URI base64 png/jpeg/webp; URL TIDAK diambil server. Tanpa image muncul kotak placeholder. Maks 6 baris caption.

## Markup dan pemrosesan teks
- Satu-satunya markup: \`kode\` (monospace). Berlaku di paragraph, note, bullets, nilai kv, sel table, dan title section. TIDAK berlaku di blok code (apa adanya), label kv, header kolom table, serta title/caption screenshot. HTML selalu di-escape.
- Server TIDAK menyensor atau menyamarkan isi apa pun: kredensial/token/data pribadi yang Anda kirim tercetak apa adanya. Samarkan sendiri bila perlu.

## Resep lampiran
- Isi .env / variabel lingkungan: paragraph pengantar + satu blok code berisi isi mentah, atau blok kv (NAMA -> nilai) bila ingin rapi.
- Beberapa target diperiksa (/.env, /.git/config, /phpmyadmin/): satu blok table (Target | Hasil | Keterangan), mono_columns [0].
- Cuplikan log / respons / header HTTP: blok code. Rantai pengalihan: table (Hop | URL | Status). Rekening/QRIS/VA: table (Metode | Detail | Atas nama | Catatan) + screenshot ber-id.

## Bukti klaim (evidence_ref)
- evidence_ref HANYA bisa menunjuk id SECTION atau SCREENSHOT, bukan blok code/kv/table. evidence_page = halaman tempat JUDUL section itu (atau judul screenshot itu) tampil.
- Bila bukti Anda adalah blok di tengah section yang panjang, halaman judul bisa berbeda dari halaman blok. Letakkan bukti penting di awal section, di section kecil bersendiri (beri id), atau sertakan screenshot ber-id tepat di bawahnya.
- Beberapa klaim boleh merujuk id yang sama; setiap klaim wajib merujuk satu id yang ada.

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
