# Dagangku Laris (Warung Stok)

Aplikasi kasir & stok untuk warung: kasir (scan barcode, tunai/QRIS/kasbon, struk, grosir & diskon, bisa jualan saat offline),
produk & stok (isi otomatis dari barcode / foto kemasan, stok opname), kasbon pelanggan, tutup kasir, keuangan, dan laporan.
Bisa dipakai banyak warung; data tiap warung terpisah.

## Variabel di Railway
- Volume dengan mount path `/data` (wajib, supaya data tidak hilang saat deploy). `DATA_DIR` otomatis memakai volume itu.
- `KODE_DAFTAR_WARUNG` = kode untuk mendaftarkan warung baru (kosong = siapa saja bisa daftar)
- `APP_PASSWORD` = kode setup untuk warung lama (sebelum ada banyak warung) yang belum punya pemilik
- `ANTHROPIC_API_KEY` = opsional, untuk baca foto barang / kemasan
- `ADMIN_APLIKASI` = nama akun admin aplikasi (pisahkan koma), default `majubersama`. Admin aplikasi bisa melihat semua warung & pengguna dan menghapus transaksi.
- `TZ_OFFSET_HOURS` = opsional, zona waktu (default 7 = WIB)

## Penyimpanan data
Data semua warung disimpan di database SQLite `/data/dagangku.db` (bawaan Node 22, tanpa layanan tambahan).
Setiap perubahan hanya menulis baris yang berubah, dalam satu transaksi. Versi lama (file `db.json`) dipindahkan otomatis
saat pertama jalan, diperiksa harus sama persis, lalu file lama diganti nama `db.json.sudah-dipindah-ke-database` (tidak dihapus).

Cadangan otomatis harian disimpan di `/data/cadangan` (14 hari) dan bisa dipulihkan dari menu Pengaturan (pemilik).
