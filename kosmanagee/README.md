# KosManage

Aplikasi pencatat keuangan anak kos: transaksi, tagihan kos, tabungan, anggaran, dan laporan.
Frontend (`public/`) + backend (`server.js`) dengan database SQLite.

## Cara menjalankan

1. Install **Node.js 22.13 atau lebih baru** (https://nodejs.org). Cek dengan `node -v`.
2. Buka terminal di folder ini, lalu:

   ```
   node server.js
   ```
3. Buka **http://localhost:3000** di browser.

Tidak perlu `npm install`. Data tersimpan di `data/kosmanage.db` (dibuat otomatis).

> Penting: buka lewat `http://localhost:3000`, **bukan** dengan membuka `index.html` langsung.
> Kalau dibuka langsung, frontend otomatis pakai mode lokal (localStorage) dan tidak terhubung ke backend.

## Konfigurasi (opsional, lewat environment variable)

| Variabel     | Fungsi                         | Default                           |
|--------------|--------------------------------|-----------------------------------|
| `PORT`       | Port server                    | `3000`                            |
| `JWT_SECRET` | Kunci penanda token login      | dibuat otomatis di `data/.secret` |
| `DATA_DIR`   | Lokasi folder database         | `./data`                          |

## Daftar API

Semua kecuali `health`, `register`, dan `login` butuh header `Authorization: Bearer <token>`.

| Method | Endpoint                        | Fungsi                              |
|--------|---------------------------------|-------------------------------------|
| GET    | `/api/health`                   | Cek server hidup                    |
| POST   | `/api/auth/register`            | Daftar `{nama, email, password}`    |
| POST   | `/api/auth/login`               | Masuk `{email, password}`           |
| GET    | `/api/state`                    | Ambil semua data milik user         |
| POST   | `/api/transactions`             | Tambah transaksi                    |
| DELETE | `/api/transactions/:id`         | Hapus transaksi                     |
| POST   | `/api/bills`                    | Tambah tagihan                      |
| PATCH  | `/api/bills/:id`                | Ubah status `{status: lunas/belum}` |
| DELETE | `/api/bills/:id`                | Hapus tagihan                       |
| POST   | `/api/bills/generate-recurring` | Buat tagihan bulan berikutnya       |
| POST   | `/api/savings`                  | Tambah target tabungan              |
| POST   | `/api/savings/:id/deposit`      | Setor `{amount}`                    |
| DELETE | `/api/savings/:id`              | Hapus target tabungan               |

## Jadi aplikasi di HP (PWA)

KosManage sudah berupa PWA: bisa di-install ke layar utama dan tampil layar penuh seperti aplikasi.

Syarat: diakses lewat **HTTPS** (atau `localhost`). Jadi agar bisa di-install dari HP, aplikasi harus
sudah di-deploy online (lihat bagian bawah).

- **Android (Chrome):** buka alamat aplikasi, ketuk menu ⋮ lalu **Instal aplikasi** / **Tambahkan ke layar utama**.
- **iPhone (Safari):** buka alamat aplikasi, ketuk **Bagikan** lalu **Tambahkan ke Layar Utama**.

Catatan offline: tampilan aplikasi tetap terbuka tanpa internet, tetapi data keuangan
butuh koneksi ke server (data tidak di-cache supaya selalu terbaru).

Setelah mengubah `index.html`, naikkan `VERSION` di `public/sw.js` (mis. `v1` -> `v2`)
agar pengguna mendapat versi terbaru.

## Deploy online

Karena tanpa dependensi, mudah di-deploy ke VPS / Railway / Render / Fly.io:
pastikan Node >= 22.13, jalankan `node server.js`, set `PORT` dan `JWT_SECRET`,
dan **pasang volume/disk permanen** untuk folder `data/` supaya database tidak hilang saat restart.
Pasang HTTPS (biasanya sudah otomatis di platform tersebut).
