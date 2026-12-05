# API Dossier PDF

Base URL produksi: `https://petanihandal-timeline-detector.hf.space` (HF Space). Lokal: `http://localhost:3000`.
Dokumen ini juga tersedia di `GET /docs`.

**Swagger UI**: `/swagger` (spesifikasi OpenAPI 3.1 di `/openapi.json`). Klik **Authorize**, isi API key, lalu *Try it out*.

## API key

Tidak ada key bawaan. Kamu yang membuatnya, mis. `openssl rand -hex 32`, lalu memasangnya sebagai secret GitHub
`DOSSIER_API_KEY`; saat deploy nilainya dipasang sebagai secret `API_KEY` di Space. Klien mengirimnya sebagai
`Authorization: Bearer <key>`. Halaman `/`, `/docs`, `/swagger`, `/openapi.json`, `/healthz` terbuka tanpa key. Semua body `POST` berupa JSON (`content-type: application/json`), maks 25 MB.

Bila server dijalankan dengan `API_KEY`, kirim header `Authorization: Bearer <API_KEY>` (kecuali `/healthz`).

## Endpoint

| Method | Path | Respons |
|---|---|---|
| GET | `/v1/item-codes` | daftar `item_code` valid + poin |
| GET | `/v1/example` | payload contoh siap kirim (`?kind=full` bawaan, 12 bagian; atau `minimal`) |
| POST | `/v1/validate` | **dry-run**: validasi payload + hitung poin, tanpa render (cepat) |
| POST | `/v1/dossier.pdf` | `application/pdf`. Header `X-Pages` = jumlah halaman |
| POST | `/v1/claims.json` | `claims.json` yang nomor halamannya cocok dengan PDF dari payload yang sama |
| POST | `/v1/dossier` | `{ submission_id, pages, claims, pdf_base64 }` — PDF dan claims dari satu render |
| POST | `/v1/dossier.html` | HTML mentah (debug layout) |
| POST | `/v1/dossiers` | render **dan simpan**; respons = metadata + `links` (bukan PDF). `?submit=true` = sekalian antrekan pengiriman |
| GET | `/v1/dossiers` · `/v1/dossiers/{id}` | daftar (dengan nomor urut `no`; `?order=asc\|desc&offset=&limit=`) / detail dossier tersimpan (`?rev=` memilih revisi, bawaan terbaru) |
| GET | `/v1/dossiers/by-number/{n}` (`/pdf`, `/claims.json`, `/payload.json`) | ambil dossier **ke-N** tanpa tahu `submission_id`; `n` = 1 (tertua) … atau `last` (terbaru) |
| GET | `/ui` | halaman web untuk melihat daftar dan mengunduh dossier (butuh API key, diketik di halaman) |
| GET | `/v1/dossiers/{id}/pdf` · `/claims.json` · `/payload.json` | unduh berkas tersimpan (`X-Sha256`, `X-Rev`) |
| DELETE | `/v1/dossiers/{id}` | hapus satu revisi (`?rev=`) atau semua; **permanen** |
| POST | `/v1/dossiers/{id}/submit` | antrekan pengiriman; `?run_at=<ISO-8601+offset>` = dijadwalkan |
| GET / DELETE | `/v1/jobs`, `/v1/jobs/{id}` | daftar/detail job; DELETE membatalkan job `pending` |
| GET | `/v1/storage` · `/v1/worker` | status penyimpanan (awet atau sementara) · status worker dan sink |
| GET | `/v1/schema.json` | JSON Schema payload (dibuat dari validator yang sama) |
| GET | `/healthz` | `{ "ok": true }` |
| GET | `/llms.txt` | panduan ringkas untuk agent (plain text) |
| GET | `/openapi.json`, `/swagger`, `/docs` | OpenAPI 3.1, Swagger UI, dokumen ini |

## Untuk agent

Mulai dari `GET /llms.txt`. Alur yang disarankan: `GET /v1/item-codes` → `GET /v1/example` (ubah isinya) → susun payload → `POST /v1/validate`
sampai `valid: true` → `POST /v1/dossier` (PDF base64 + claims dari satu render). Payload **strict**: field yang tidak
dikenal ditolak dengan `400`, jadi salah ketik (mis. `evidence_page` alih-alih `evidence_ref`) langsung ketahuan.
Setiap field di `/v1/schema.json` punya deskripsi.

## Payload minimal

File: `examples/minimal.json`

```json
{
  "submission_id": "SUB-000001",
  "team": { "name": "Tim Contoh", "members": 2 },
  "seed_domain": "contoh.example",
  "category": { "code": "judol", "label": "Judi daring" },
  "found_at": "2026-12-05T14:20:00+07:00",
  "submitted_at": "2026-12-05T15:02:00+07:00",
  "cluster": { "id": "CL-00001", "verified_domains": 1 },
  "data_classification": "Publik",
  "summary": "Situs `contoh.example` adalah portal judi daring.",
  "claims": [
    { "item_code": "EVID_BASIC", "basis": "Domain aktif + screenshot + ringkasan", "evidence_ref": "ss-01" }
  ],
  "cluster_claim": ["contoh.example"],
  "tools_used": ["curl"],
  "ai_used": ["model-contoh via api.example"],
  "contact": "ketua@example.com",
  "sections": [
    {
      "title": "Bukti situs aktif",
      "blocks": [
        { "type": "paragraph", "text": "Situs merespons `HTTP 200` saat diperiksa." },
        { "type": "screenshot", "id": "ss-01", "title": "Screenshot 01 | halaman utama",
          "caption": ["URL: https://contoh.example/ | diambil 5 Des 2026 14:21 WIB"] }
      ]
    }
  ]
}
```

```bash
BASE=https://petanihandal-timeline-detector.hf.space

curl -X POST "$BASE/v1/dossier.pdf" \
  -H 'content-type: application/json' -H "authorization: Bearer $API_KEY" \
  --data @examples/minimal.json -o dossier.pdf
```

Payload lengkap (12 section, 11 klaim, setara PDF contoh): `examples/contoh-submission.json`.

## Field

### Level atas

| Field | Tipe | Wajib | Keterangan |
|---|---|---|---|
| `submission_id` | string | ya | huruf besar/angka/`-`, mis. `SUB-000123` |
| `team` | `{name, members}` | ya | |
| `seed_domain` | string | ya | **satu domain huruf kecil**: tanpa `http://`, tanpa `www.`, tanpa path, tanpa port (mis. `contoh-slot123.xyz`) |
| `category` | `{code, label}` | ya | `code` ∈ `judol`, `penipuan`, `ilegal_lain`, `tidak_yakin` → `category_claim` di claims.json; `label` tampil di PDF |
| `found_at`, `submitted_at` | ISO-8601 **dengan offset** | ya | `+07:00` tampil "WIB", `+08:00` "WITA", `+09:00` "WIT". `found_at` tidak boleh setelah `submitted_at`, tidak lebih dari 24 jam sebelumnya, dan tidak di masa depan |
| `cluster` | `{id, verified_domains}` | ya | |
| `data_classification` | string | ya | |
| `summary` | string | ya | |
| `claims[]` | lihat bawah | ya | min. 1, `item_code` tidak boleh ganda |
| `integrity[]` | string[] | tidak | poin-poin "Pernyataan integritas" |
| `sections[]` | lihat bawah | ya | bernomor otomatis mulai 2 (section 1 = claims.json, otomatis) |
| `cluster_claim[]` | string[] | tidak | domain klaster di claims.json |
| `cluster_claim_note` | string | tidak | bawaan: catatan otomatis bila `cluster_claim` < `verified_domains` |
| `tools_used[]` | string[] | tidak | |
| `ai_used[]` | string[] | **ya, min. 1** | model/layanan AI yang dipakai; tampil di bagian "Metode" |
| `ai_role` | string | tidak | peran AI, ikut ke bagian "Metode" |
| `contact` | string | ya | |
| `closing_statement` | string | tidak | paragraf "Pernyataan penutup" |
| `scoring` | `{cap_per_cluster?, handbook_ref?, catalog?, item_classes?, strict_catalog?}` | tidak | bawaan cap 20, "Handbook Bagian 6", `strict_catalog=false` |
| `branding` | `{title?, subtitle?, footer?}` | tidak | teks kop dan footer. **Bila dikosongkan memakai bawaan Hackathon 303 / IMPHNEN**; isi sendiri untuk acara lain |

### `claims[]`

| Field | Keterangan |
|---|---|
| `item_code` | mis. `PAY_BANK` |
| `basis` | teks kolom "Dasar klaim" |
| `evidence_ref` | `id` dari section **atau** screenshot yang jadi bukti. Halamannya dihitung server |
| `points` | opsional bila `item_code` ada di katalog bawaan; **wajib** bila tidak |
| `ref_id` | opsional (mis. nomor tiket); ikut ke claims.json |

Katalog bawaan: `EVID_BASIC`=1, `LINK_ALT`=2, `KLASTER_SIG2`=2, `KLASTER_3`=3, `PAY_BANK`/`PAY_QRIS`/`PAY_VA`=4,
`ADS_NETWORK`/`ADS_REDIRECT`/`DEEP_ENV`/`ACT_TICKET`=3. Total di atas `cap_per_cluster` otomatis dipotong dan
catatan cap ditampilkan.

### `sections[]`

`{ id?, title, page_break_before?, blocks[] }`. Beri `id` bila ingin dirujuk dari `evidence_ref`.

### Tipe blok

| `type` | Field | Hasil |
|---|---|---|
| `paragraph` | `text` | paragraf |
| `note` | `text` | catatan miring kecil |
| `bullets` | `items[]` | daftar |
| `code` | `text` | blok monospace (baris baru dipertahankan) |
| `kv` | `rows: [[label, nilai], ...]` | tabel label/nilai |
| `table` | `columns[]`, `rows[][]`, `mono_columns?`, `right_columns?` | tabel dengan header; kolom diindeks dari 0 |
| `screenshot` | `id?`, `title`, `caption[]?`, `image?` | gambar, atau kotak placeholder bila `image` kosong |

Semua teks mendukung satu markup: `` `kode` `` → monospace. HTML selalu di-escape.

`image` = data URI `data:image/png;base64,...` (png/jpeg/webp). URL tidak diambil server. Tinggi maksimum 150 mm,
proporsi dijaga.

## Penyimpanan, worker, dan pengiriman

Endpoint render biasa (`/v1/dossier*`) **tidak menyimpan apa pun**. Untuk menyimpan, pakai `POST /v1/dossiers`.
Tiap pemanggilan membuat **revisi baru** (`rev`, mis. `20261205T134500Z-ab12`); revisi lama tidak ditimpa.

Tata letak di `DATA_DIR`:

```
dossiers/<submission_id>/<rev>/{dossier.pdf, payload.json, claims.json, meta.json}
jobs/<job_id>.json
```

### Mengambil dossier secara manual

Dossier tidak hanya untuk worker; kamu bisa mengunduhnya kapan saja:

- **Halaman web:** buka `/ui`, tempel API key, klik **Muat daftar**. Tabel menampilkan nomor, submission, tim/domain, halaman, poin, waktu, status kirim, dan tombol unduh
  (PDF, `claims.json`, `payload.json`; dossier dengan beberapa revisi punya tombol **Revisi**). Kotak **Unduh dossier nomor** mengambil yang ke-N langsung.
  API key hanya disimpan di tab itu (`sessionStorage`) dan hanya dikirim ke server ini.
- **Nomor urut `no`:** 1 = dossier tertua (berdasarkan revisi pertamanya), jadi bila ada 3 dossier, `no` 2 = yang kedua terlama.
  Membuat revisi baru dari `submission_id` yang sama **tidak** memindahkan nomornya; **menghapus** dossier menggeser nomor di atasnya.
  Untuk rujukan yang tidak berubah, simpan `submission_id` + `rev`.
- **API:**
  ```bash
  # daftar; no=1 tertua
  curl -H "authorization: Bearer $API_KEY" "$BASE/v1/dossiers"
  # unduh yang ke-2
  curl -H "authorization: Bearer $API_KEY" -o dossier-2.pdf "$BASE/v1/dossiers/by-number/2/pdf"
  # unduh yang terbaru
  curl -H "authorization: Bearer $API_KEY" -o terbaru.pdf "$BASE/v1/dossiers/by-number/last/pdf"
  ```
  Respons unduhan membawa header `X-Submission-Id`, `X-Rev`, dan `X-Sha256` (untuk memeriksa keutuhan berkas).
  Nomor di luar rentang → `404` dengan petunjuk jumlah dossier saat ini.

### Penyimpanan awet di HF Space (Storage Bucket)

Disk Space bersifat sementara (hilang saat restart/redeploy). Supaya awet, mount **Storage Bucket** HF sebagai volume:

1. Settings Space → **Storage Buckets** → buat bucket baru (**private**, karena isi dossier sensitif) atau pilih yang ada.
2. Mount path `/data`, mode **read-write** (bawaan; `DATA_DIR` di image memang `/data`).
3. Restart Space, lalu cek `GET /v1/storage`: `durable: true` berarti volume ter-mount dan bisa ditulis.

Bila mount ada tapi tidak bisa ditulis oleh proses aplikasi (ada laporan mount tampil sebagai `nobody:nogroup`), server **tidak crash**:
ia turun ke disk sementara dan `GET /v1/storage` menampilkan `fell_back_to_temp: true` beserta peringatan.
`durable` adalah heuristik (apakah `DATA_DIR` berada di perangkat berbeda dari induknya), bukan jaminan.

### Worker dan pengiriman

`POST /v1/dossiers/{id}/submit` membuat **job**. Worker (satu loop di proses yang sama, tiap `WORKER_INTERVAL_SECONDS`)
mengambil job yang jatuh tempo dan mengirimnya lewat **sink**. `?run_at=` menjadwalkan pengiriman di masa depan.
Status job: `pending → running → done | failed` (`cancelled` bila dibatalkan). Gagal sementara (timeout, 5xx, 408, 429)
diulang dengan backoff 30 dtk, 1 mnt, 2 mnt, ... (maks 1 jam), sampai `SUBMIT_MAX_ATTEMPTS`; 4xx lain dan redirect langsung `failed`.
Job yang tertinggal `running` saat crash dikembalikan ke `pending` ketika server naik.

### Batas laju: 1 submission per 5 menit

Tujuan pengiriman membatasi **1 submission per 5 menit**. Worker menegakkannya secara **global** (berlaku untuk semua dossier, bukan per dossier):

- Antrean diproses satu per satu; job yang tidak mendapat jendela tetap `pending`. Mengantrekan 10 dossier berarti ±50 menit sampai semuanya terkirim.
- Setiap **percobaan** pengiriman memakai jendela, berhasil maupun gagal, dan dicatat **sebelum** dikirim (jadi crash di tengah kirim tetap dihitung).
  Retry setelah gagal tidak menyalip batas: jarak antar-percobaan tetap ≥ 5 menit.
- Jendela disimpan di `DATA_DIR/state.json`, jadi restart/redeploy tidak membuka jendela baru. (Tanpa volume awet, `state.json` ikut hilang saat restart: mount bucket sebelum memakai pengiriman sungguhan.)
- Bila tujuan membalas `429` dengan `Retry-After` yang lebih lama dari 5 menit, semua pengiriman ditunda sampai waktu itu (maks 1 jam).
- Job yang dossiernya sudah dihapus gagal tanpa memakai jendela.
- `sink` `dry-run` mengikuti aturan yang sama, supaya antrean berperilaku seperti sebenarnya.
- `POST .../submit` mengembalikan `estimated_submit_at` (perkiraan; retry dan kegagalan bisa menggesernya). `GET /v1/worker` menunjukkan
  `next_submit_allowed_at`, `can_submit_now`, `blocked_until`, dan `pending_jobs`.

**Tujuan pengiriman belum ada**, jadi sink bawaannya `dry-run`: tidak mengirim apa pun keluar, hanya menandai
`submission.state = "dry_run"`. Sink `webhook` sudah disiapkan sebagai adaptor generik:
`POST` multipart (`meta`, `claims`, `dossier`) ke `SUBMIT_URL` dengan `Authorization: Bearer <SUBMIT_TOKEN>` dan
`Idempotency-Key: <submission_id>:<rev>`. Bila tujuan nyata punya format lain, tambahkan sink baru di `src/sinks.js`.

| Env | Bawaan | Fungsi |
|---|---|---|
| `DATA_DIR` | `./data` (image: `/data`) | lokasi penyimpanan |
| `WORKER_ENABLED` | `true` | `false` = worker tidak berjalan |
| `WORKER_INTERVAL_SECONDS` | `30` | selang pengecekan job |
| `AUTO_SUBMIT` | `false` | `true` = tiap `POST /v1/dossiers` otomatis mengantrekan pengiriman |
| `SUBMIT_SINK` | `dry-run` | `dry-run` atau `webhook` |
| `SUBMIT_URL`, `SUBMIT_TOKEN` | – | untuk sink `webhook` (URL harus `https`; token opsional) |
| `SUBMIT_MAX_ATTEMPTS` | `5` | maksimum percobaan per job |
| `SUBMIT_MIN_INTERVAL_SECONDS` | `300` | jarak minimum antar-submission (batas laju tujuan: 1 per 5 menit). Jangan dikecilkan kecuali pemilik tujuan mengubah batasnya |

Salah konfigurasi sink tidak membuat server gagal start: ia memakai `dry-run` dan melaporkan alasannya di `GET /v1/worker` (`sink_error`).

## Error

Semua error berbentuk `{ "error", "code", "hint", "issues"? }`; `hint` berisi langkah perbaikan, `issues[]` (hanya
untuk `400`) berisi `path` field yang salah dan `message`.

| Status | `code` | Penyebab |
|---|---|---|
| 400 | `invalid_payload` | payload tidak valid / ada field tak dikenal, mis. `{"path":"claims.0.evidence_ref","message":"tidak ada section/screenshot dengan id 'nope'"}` |
| 400 | `invalid_json` | body bukan JSON valid |
| 401 | `unauthorized` | `API_KEY` salah/kosong |
| 400 | `invalid_id`, `invalid_rev`, `invalid_run_at`, `invalid_state`, `invalid_order`, `invalid_number` | parameter path/query salah format |
| 404 | `not_found` | dossier/job/rute tidak ada |
| 409 | `job_not_cancellable` | job bukan `pending` |
| 413 | `payload_too_large` | body > 25 MB, atau PDF final > 25 MB walau gambar sudah dikompres otomatis |
| 422 | `unknown_item_code` | `item_code` tak dikenal dan `points` tidak diisi |
| 500 | `render_failed` | render gagal; coba lagi |

## Catatan

- Nomor halaman bukti dihitung dari hasil render (render diulang sampai stabil). Pakai `/v1/claims.json` atau
  `/v1/dossier` untuk mendapat `claims.json` yang dijamin cocok dengan PDF. Jangan menyalin angka dari payload lain.
- Section yang `page_break_before: true` mulai di halaman baru; lainnya mengalir. Screenshot dan baris tabel tidak
  dipotong di tengah, jadi bisa meninggalkan ruang kosong di akhir halaman.
- Satu render memakan ±0,5–1 detik. Maks `MAX_CONCURRENCY` (3) render paralel; sisanya antre.


## Aturan skor

`POST /v1/validate` dan render memakai aturan yang sama (urutan penting). Detail per klaim: `points` (diklaim),
`effective_points` (setelah aturan), `adjustment` (alasan bila berbeda).

1. Item kelas **JURI** (`PAY_DOSSIER`, `ACT_AD`, `ACT_FULL`) bernilai 0 bila tidak ada item kelas **AUTO** yang valid (poin > 0) di payload.
2. Item bernilai **5 poin** bernilai 0 bila tidak ada item valid bernilai 1-4 poin.
3. Kelompok **ACT_*** (`ACT_TICKET`, `ACT_ADUAN`, `ACT_ACK`, `ACT_AD`, `ACT_NXDOMAIN`, `ACT_BLOCK`, `ACT_MULTIRAIL`, `ACT_FULL`) tidak dijumlahkan: hanya nilai tertinggi (seri = yang pertama).
4. `total_points` = jumlah poin efektif; `capped_points` = `min(total_points, cap_per_cluster)` (satu submission = satu klaster).

Katalog resmi berisi **40 `item_code`** (A.1 Bukti dasar, A.2 Klaster, A.3 Akses lebih dalam, A.4 Uang dan legal, A.5 Tindakan),
masing-masing dengan poin bawaan dan kelas verifikasi (23 AUTO, 14 SEMI, 3 JURI). Daftar lengkap: `GET /v1/item-codes`.
Field `points` pada klaim hanya perlu diisi untuk kode di luar katalog atau untuk menimpa poin bawaan; kelas bisa ditimpa lewat `scoring.item_classes`.

**Peringatan katalog:** `item_code` di luar daftar menghasilkan `warnings[]` (di `/v1/validate` dan `/v1/dossier`) karena sistem audit penerima
kemungkinan tidak menilainya. Setel `scoring.strict_catalog: true` untuk menolaknya dengan `422`.

## Ukuran PDF

Bila PDF final melewati 20 MB, gambar screenshot dikompres otomatis (resize bertahap + JPEG) dan dirender ulang;
`images_compressed` di respons `/v1/dossier` menunjukkan jumlah tahap. Bila tetap > 25 MB: `413 payload_too_large`.
