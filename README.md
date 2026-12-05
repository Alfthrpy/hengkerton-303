# Dossier PDF service

Kirim data mentah submission (JSON) → dapat PDF "Dossier Temuan" dengan tata letak seperti `contoh-submission.pdf`.

Nilai tambah dibanding menulis PDF manual: **nomor halaman bukti dihitung otomatis**. Kolom "Bukti" di sampul dan
`evidence_page` di `claims.json` diisi dari posisi sebenarnya section/screenshot di PDF hasil render, jadi tidak
pernah meleset. Total poin dan cap per klaster (default 20) juga dihitung server.

## Menjalankan

```bash
npm install
CHROMIUM_PATH=/path/ke/chromium npm start     # CHROMIUM_PATH opsional bila browser Playwright sudah terpasang
npm run example                               # render examples/contoh-submission.json -> out/
npm test
```

Image Docker (`Dockerfile`, port 7860) dipakai untuk HF Spaces. Deploy otomatis lewat `.github/workflows/deploy-hf.yml`
saat push ke `main`: butuh secret GitHub `HF_TOKEN` (token tulis HF) dan `DOSSIER_API_KEY` (diset sebagai secret `API_KEY` di Space).
Dokumentasi API: [`docs/API.md`](docs/API.md). Penyimpanan PDF (Storage Bucket HF), worker, dan pengiriman terjadwal dijelaskan di bagian
"Penyimpanan, worker, dan pengiriman" di dokumen itu. Tujuan pengiriman belum ada: bawaannya `dry-run` (tidak mengirim keluar).

Memutar API key: ubah secret `DOSSIER_API_KEY` di GitHub, lalu jalankan ulang workflow (Actions → Run workflow). Secret hanya dibaca saat job dimulai,
menambah/mengubahnya tidak memicu deploy otomatis.

## Endpoint

Semua `POST` menerima JSON (skema di `src/schema.js`, contoh lengkap di `examples/contoh-submission.json`).

| Endpoint | Respons |
|---|---|
| `POST /v1/dossier.pdf` | PDF (header `X-Pages` = jumlah halaman) |
| `POST /v1/claims.json` | `claims.json` yang cocok dengan PDF yang sama |
| `POST /v1/dossier` | `{ pages, claims, pdf_base64 }` — PDF dan claims dari satu render |
| `POST /v1/dossier.html` | HTML mentah, untuk debug layout |
| `GET /healthz` | `{ ok: true }` |

```bash
curl -X POST localhost:3000/v1/dossier.pdf -H 'content-type: application/json' \
  --data @examples/contoh-submission.json -o dossier.pdf
```

Input tidak valid → `400` dengan daftar `issues` (path + pesan). `item_code` yang tidak ada di katalog poin dan tanpa
`points` → `422`.

## Bentuk input (ringkas)

- Metadata: `submission_id`, `team`, `seed_domain`, `category`, `found_at`, `submitted_at`, `cluster`, `data_classification`.
- `summary`, `integrity[]`, `closing_statement`.
- `claims[]`: `item_code`, `basis`, `evidence_ref` (id section/screenshot), opsional `points`, `ref_id`.
- `sections[]`: `id`, `title`, `page_break_before`, `blocks[]` dengan tipe `paragraph`, `note`, `bullets`, `code`, `kv`, `table`, `screenshot`.
- Untuk claims.json: `cluster_claim`, `tools_used`, `ai_used`, `contact`.
- Teks bebas mendukung `` `kode` `` → monospace. HTML selalu di-escape.
- Screenshot: isi `image` dengan data URI (`data:image/png;base64,...`); tanpa `image` dirender kotak placeholder.

Section 1 (`claims.json`) dibuat otomatis; section buatanmu bernomor mulai 2.

## Konfigurasi (env)

`PORT` (3000) · `API_KEY` (bila di-set, semua endpoint kecuali `/healthz` butuh `Authorization: Bearer <key>`) ·
`BODY_LIMIT_MB` (25) · `MAX_CONCURRENCY` (3) · `RENDER_TIMEOUT_MS` (30000) · `CHROMIUM_PATH` · `LOG_LEVEL`.

## Catatan keamanan

- Renderer tidak mengakses jaringan: JS dimatikan, hanya `data:` URI yang boleh dimuat, CSP ketat. Tidak ada fetch URL gambar.
- Body request tidak ditulis ke log.

## Yang perlu kamu cek

- Katalog resmi 40 `item_code` (poin dan kelas AUTO/SEMI/JURI) ada di `src/scoring.js` (`ITEM_CATALOG`); bisa ditimpa per request lewat `scoring.catalog` dan `scoring.item_classes`.
- Teks kop/footer acara bisa diubah lewat `branding`.


## Modul klaster (Python)

`python/cluster_validator`: normalisasi domain ke eTLD+1, validasi klaster berbasis sinyal, dan pelacak cap/pengali skor.
Dipakai lewat endpoint `/v1/domains/normalize`, `/v1/clusters/*` (lihat Swagger) atau CLI. Tes: `pip install -r python/requirements.txt pytest && python -m pytest python/tests`.
