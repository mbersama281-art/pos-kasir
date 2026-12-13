const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const app = express();
// Pulihkan cadangan bisa berukuran besar; permintaan lain cukup 8 MB
const jsonBesar = express.json({ limit: '60mb' }), jsonBiasa = express.json({ limit: '8mb' });
app.use((req, res, next) => (req.path === '/api/pulihkan' ? jsonBesar : jsonBiasa)(req, res, next));

// Volume Railway otomatis dipakai kalau DATA_DIR tidak diisi
const VOL = process.env.RAILWAY_VOLUME_MOUNT_PATH || '';
const DATA_DIR = process.env.DATA_DIR || VOL || path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const PASS = process.env.APP_PASSWORD || '';
const MODEL = process.env.ANTHROPIC_MODEL || 'claude-haiku-5-5';
fs.mkdirSync(DATA_DIR, { recursive: true });
// Tanpa Volume, data disimpan di folder aplikasi dan HILANG setiap deploy
const DATA_SEMENTARA = process.env.RAILWAY_ENVIRONMENT ? !(VOL && (path.resolve(DATA_DIR) + '/').startsWith(path.resolve(VOL) + '/')) : !process.env.DATA_DIR;
if (DATA_SEMENTARA) console.warn('PERINGATAN: data tidak disimpan di Volume. Data akan hilang setiap deploy. Pasang Volume di Railway (mount path /data).');

// ---- Database ----
// Data disimpan di database SQLite (DATA_DIR/dagangku.db), lihat penyimpanan.js.
// Versi lama memakai satu file db.json: saat pertama jalan, isinya dipindahkan otomatis ke database,
// diperiksa harus sama persis, lalu file lama diberi nama db.json.sudah-dipindah (tidak dihapus).
const { buka: bukaDatabase, teksBaku } = require('./penyimpanan.js');
const DB_SQLITE = path.join(DATA_DIR, 'dagangku.db');
function bacaDb(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }
const BAK_FILE = DB_FILE + '.bak';
// Baca db.json lama. Kalau rusak, JANGAN mulai dari kosong: coba db.json.bak; kalau itu juga rusak, hentikan server supaya data bisa diselamatkan.
function bacaJsonLama() {
  if (fs.existsSync(DB_FILE)) {
    try { return bacaDb(DB_FILE); }
    catch (e) {
      const rusak = DB_FILE + '.rusak-' + Date.now();
      fs.copyFileSync(DB_FILE, rusak);
      console.error('db.json rusak (' + e.message + '), disalin ke ' + rusak);
      try { const r = bacaDb(BAK_FILE); console.error('Memakai cadangan ' + BAK_FILE); return r; }
      catch (e2) { console.error('Cadangan juga tidak bisa dibaca. Server dihentikan supaya data tidak tertimpa.'); process.exit(1); }
    }
  }
  // Server mati di tengah penyimpanan sebelum db.json baru selesai: pakai cadangan
  if (fs.existsSync(BAK_FILE)) { try { return bacaDb(BAK_FILE); } catch (e) { console.error('db.json tidak ada dan cadangan rusak. Server dihentikan.'); process.exit(1); } }
  return null;
}
const DB = bukaDatabase(DB_SQLITE);
let root, dariJson = false;
if (DB.kosong()) {
  // Database baru (atau pemindahan sebelumnya belum selesai): kosongkan sisa, lalu ambil dari db.json kalau ada
  DB.db.exec('DELETE FROM catatan; DELETE FROM warung; DELETE FROM info;');
  root = bacaJsonLama();
  dariJson = !!root;
  if (!root || typeof root !== 'object' || Array.isArray(root)) root = { toko: {}, users: [], sessions: [] };
} else root = DB.muat();
// ---- Banyak warung: tiap warung punya data sendiri di root.toko[id]; akun & sesi disimpan bersama ----
// Format lama (satu warung, data langsung di akar file) dipindahkan otomatis ke warung "utama".
const TENANT = ['items', 'tx', 'orders', 'kontak', 'profil', 'sales', 'expenses', 'kategori', 'audit', 'qris', 'integrasi', 'pendaftaran', 'kasbon', 'tutupKasir', 'opname', 'utangDagang'];
let pindahLama = false;
if (!root.toko) {
  root.toko = {};
  if (TENANT.some(k => root[k] && (!Array.isArray(root[k]) || root[k].length)) || (root.users || []).length) {
    root.toko.utama = {}; for (const k of TENANT) if (k in root) root.toko.utama[k] = root[k];
    pindahLama = true;
  }
  for (const k of TENANT) delete root[k];
}
if (!Array.isArray(root.users)) root.users = [];
if (!Array.isArray(root.sessions)) root.sessions = [];
for (const u of root.users) if (!u.tokoId) u.tokoId = 'utama';
function rapikanToko(t) {
  for (const k of ['items', 'tx', 'orders', 'kontak', 'sales', 'expenses', 'kategori', 'audit', 'qris', 'kasbon', 'tutupKasir', 'opname', 'utangDagang']) if (!Array.isArray(t[k])) t[k] = [];
  if (!t.profil) t.profil = {};
  if (!t.integrasi) t.integrasi = { token: '' };
  if (!t.pendaftaran) t.pendaftaran = { kode: '' };
  return t;
}
Object.values(root.toko).forEach(rapikanToko);
// Data warung yang sedang dipakai di request ini (dipilih dari akun yang login), aman juga untuk kode async
const { AsyncLocalStorage } = require('async_hooks');
const als = new AsyncLocalStorage();
const T = () => { const t = als.getStore(); if (!t) throw new Error('Warung belum dipilih'); return t; };
// Darurat lupa password pemilik: set RESET_USERS=1 di Railway, deploy, buat akun baru, LALU HAPUS variabelnya.
if (process.env.RESET_USERS === '1') { root.users = []; root.sessions = []; }
// Simpan: hanya data yang berubah ditulis ke database, dalam satu transaksi (semua tersimpan atau tidak sama sekali)
function save() {
  DB.simpan(root);
  cadanganHarian();
}
// Cadangan otomatis harian: salinan db.json per hari (WIB) di folder cadangan/, disimpan 14 hari terakhir.
const CADANGAN_DIR = path.join(DATA_DIR, 'cadangan'), SIMPAN_HARI = 14;
const tglWib = (t = Date.now()) => new Date(t + (+process.env.TZ_OFFSET_HOURS || 7) * 36e5).toISOString().slice(0, 10);
let cadanganTerakhir = '';
function cadanganHarian() {
  try {
    const tgl = tglWib(); if (cadanganTerakhir === tgl) return;
    fs.mkdirSync(CADANGAN_DIR, { recursive: true });
    const f = path.join(CADANGAN_DIR, 'db-' + tgl + '.json');
    // Salinan harian tetap berupa file JSON (bisa dibuka & dipulihkan walau database bermasalah)
    if (!fs.existsSync(f)) { const tmp = f + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(root)); fs.renameSync(tmp, f); }
    cadanganTerakhir = tgl;
    daftarCadangan().slice(SIMPAN_HARI).forEach(t => fs.unlinkSync(path.join(CADANGAN_DIR, 'db-' + t + '.json')));
  } catch (e) { console.error('Cadangan harian gagal: ' + e.message); }
}
// Tanggal cadangan yang ada, terbaru dulu
function daftarCadangan() {
  try { return fs.readdirSync(CADANGAN_DIR).map(f => (f.match(/^db-(\d{4}-\d{2}-\d{2})\.json$/) || [])[1]).filter(Boolean).sort().reverse(); } catch (e) { return []; }
}
cadanganHarian();
// Stok cukup satu: stok gudang (versi lama) digabung ke stok. Semua dalam satuan kecil, jadi tinggal dijumlah.
let digabung = 0;
for (const t of Object.values(root.toko)) for (const i of t.items) { if (+i.gudang > 0) { i.stok = (+i.stok || 0) + (+i.gudang); digabung++; } delete i.gudang; }
if (digabung || pindahLama) { save(); console.log('Data lama dirapikan (stok gudang digabung: ' + digabung + ', pindah ke warung utama: ' + pindahLama + ')'); }
// Hapus tuntas data contoh (simulasi) sekali per warung: barang "(contoh)", transaksi, penjualan, pesanan,
// kategori "Contoh", dan catatan aktivitasnya. Fitur isi contoh sudah dihapus, jadi tidak muncul lagi.
const isContoh = n => /\(contoh\)\s*$/i.test(String(n || ''));
let contohDihapus = 0, adaBaru = false;
for (const t of Object.values(root.toko)) {
  if (t.contohDihapus) continue;
  const ids = new Set(t.items.filter(i => isContoh(i.nama)).map(i => i.id)), kena = l => ids.has(l.itemId) || isContoh(l.nama);
  contohDihapus += ids.size;
  t.items = t.items.filter(i => !ids.has(i.id));
  t.tx = t.tx.filter(x => !kena(x));
  t.sales = t.sales.filter(s => {
    const sisa = (s.lines || []).filter(l => !kena(l));
    if (sisa.length === (s.lines || []).length) return true;
    if (!sisa.length) return false;
    s.lines = sisa; s.total = sisa.reduce((a, l) => a + (l.harga || 0) * (l.qty || 0), 0); return true;
  });
  t.orders = t.orders.filter(o => { o.lines = (o.lines || []).filter(l => !kena(l)); return o.lines.length > 0; });
  t.kategori = t.kategori.filter(k => k.nama !== 'Contoh');
  t.audit = t.audit.filter(a => !/\(contoh\)/i.test(a.detail || '') && !(/kategori/i.test(a.aksi) && a.detail === 'Contoh'));
  t.contohDihapus = true; adaBaru = true;
}
if (adaBaru) { save(); console.log('Data contoh dihapus: ' + contohDihapus + ' barang'); }
// Kategori umum warung + merek (lihat kategori-standar.js). Ditambahkan ke setiap warung sekali per versi daftar;
// kategori yang sudah ada (nama sama) hanya ditambah mereknya, dan yang sudah dihapus pemilik tidak dibuat ulang di versi yang sama.
const KATEGORI_STANDAR = require('./kategori-standar.js'), VERSI_KATEGORI = 3;
function isiKategoriStandar(t) {
  if ((t.kategoriStandar || 0) >= VERSI_KATEGORI) return false;
  for (const ks of KATEGORI_STANDAR) {
    let k = t.kategori.find(x => x.nama.toLowerCase() === ks.nama.toLowerCase());
    // Kategori dibuat sekali saja: saat warung belum pernah dapat versi tempat kategori itu muncul (ks.sejak).
    // Versi berikutnya cuma menambah merek, jadi kategori yang sudah dihapus pemilik tidak muncul lagi.
    if (!k && (t.kategoriStandar || 0) >= (ks.sejak || 1)) continue;
    if (!k) { k = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 8), nama: ks.nama }; t.kategori.push(k); }
    const ada = new Set((k.merek || []).map(m => m.toLowerCase()));
    k.merek = (k.merek || []).concat(ks.merek.filter(m => !ada.has(m.toLowerCase())));
  }
  t.kategoriStandar = VERSI_KATEGORI; return true;
}
if (Object.values(root.toko).map(isiKategoriStandar).some(Boolean)) { save(); console.log('Kategori umum warung ditambahkan'); }
// Kemasan besar per barang (dus/slop/...). Rokok lama yang belum punya isian jadi slop.
for (const t of Object.values(root.toko)) for (const i of t.items) if (!i.besar) i.besar = /rokok/i.test(i.kategori || '') ? 'slop' : 'dus';
// Simpan semua perapian di atas. Kalau data baru dipindah dari db.json: baca ulang dari database dan pastikan sama persis.
DB.simpan(root);
if (DB.kosong()) {
  if (dariJson) {
    const cek = bukaDatabase(DB_SQLITE), hasil = cek.muat(); cek.tutup();
    if (teksBaku(hasil) !== teksBaku(root)) {
      console.error('Pemindahan db.json ke database TIDAK sama persis. db.json tidak diubah; server dihentikan supaya tidak ada data yang hilang.');
      process.exit(1);
    }
    const jml = (k) => Object.values(root.toko).reduce((a, t) => a + t[k].length, 0);
    DB.setInfo('dipindah', new Date().toISOString() + ' dari db.json: ' + Object.keys(root.toko).length + ' warung, ' + root.users.length + ' akun, ' + jml('items') + ' barang, ' + jml('sales') + ' penjualan');
  }
  DB.setInfo('versi', 1);
  if (dariJson) {
    // File lama tidak dihapus, hanya diberi nama baru supaya jelas sudah tidak dipakai
    const akhiran = '.sudah-dipindah-ke-database';
    for (const f of [DB_FILE, BAK_FILE]) if (fs.existsSync(f)) { try { fs.renameSync(f, f + akhiran); } catch (e) { console.error('Gagal mengganti nama ' + f + ': ' + e.message); } }
    console.log('Data dipindah dari db.json ke database: ' + DB.info('dipindah'));
  }
}
const daftarObj = v => Array.isArray(v) ? v.filter(x => x && typeof x === 'object' && !Array.isArray(x)) : []; // isi body yang harus berupa daftar
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

// ---- Login nama + password, dengan peran: pemilik / admin / kasir ----
const sha = x => crypto.createHash('sha256').update(String(x)).digest('hex');
const hashPw = (pw, salt) => crypto.scryptSync(String(pw), salt, 32).toString('hex');
const cekPw = (u, pw) => { try { return crypto.timingSafeEqual(Buffer.from(hashPw(pw, u.salt), 'hex'), Buffer.from(u.hash, 'hex')); } catch (e) { return false; } };
function buatUser(nama, password, role) { const salt = crypto.randomBytes(16).toString('hex'); return { id: uid(), nama, role, salt, hash: hashPw(password, salt), dibuat: Date.now() }; }
// Admin aplikasi (pengelola Dagangku Laris, bukan pemilik warung): bisa melihat semua warung & pengguna dan menghapus transaksi.
// Nama akunnya diatur lewat env ADMIN_APLIKASI (pisahkan dengan koma); kalau kosong, akun "majubersama".
const ADMIN_APLIKASI = (process.env.ADMIN_APLIKASI || 'majubersama').split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
const adminAplikasi = u => !!u && ADMIN_APLIKASI.includes(String(u.nama).toLowerCase());
function buatSesi(u) {
  const tok = crypto.randomBytes(32).toString('hex');
  root.sessions = root.sessions.filter(x => x.exp > Date.now());
  u.masuk = Date.now(); u.jumlahMasuk = (u.jumlahMasuk || 0) + 1; // dicatat untuk halaman Data Pengguna Aplikasi
  root.sessions.push({ h: sha(tok), uid: u.id, exp: Date.now() + 30 * 864e5 }); save(); return tok;
}
const gagal = new Map();
// IP asli pengguna: ambil entri PALING KANAN dari X-Forwarded-For (ditambahkan proxy Railway).
// Entri kiri bisa diisi sembarangan oleh pengirim, jadi tidak dipakai untuk batas percobaan.
function ipKlien(req) { const x = (req.get('x-forwarded-for') || '').split(',').map(s => s.trim()).filter(Boolean); return x[x.length - 1] || req.socket.remoteAddress || ''; }
function terkunci(key, maks) { const g = gagal.get(key); return !!(g && g.until > Date.now() && g.n >= maks); }
function catatGagal(key, ms) {
  const g = gagal.get(key), aktif = g && g.until > Date.now();
  gagal.set(key, { n: (aktif ? g.n : 0) + 1, until: Date.now() + ms });
  if (gagal.size > 5000) for (const [k, v] of gagal) if (v.until <= Date.now()) gagal.delete(k);
}
const PUBLIC = new Set(['GET /auth/status', 'POST /auth/login', 'POST /auth/setup', 'POST /auth/daftar', 'POST /auth/daftar-warung', 'POST /webhook/qris']);
function izin(u, req) {
  if (u.role === 'pemilik') return true;
  const k = req.method + ' ' + req.path.replace(/\/(?=[a-z0-9]*\d)[a-z0-9]{8,}/g, '/:id');
  if (k.startsWith('POST /auth/') || k === 'GET /auth/me') return true;
  if (u.role === 'admin') return !k.includes(' /users') && !k.includes(' /pendaftaran') && k !== 'GET /backup' && !k.includes(' /pulihkan') && !k.includes(' /cadangan') && !k.includes(' /hapus-transaksi');
  return ['GET /items', 'POST /items/:id/ketengan', 'GET /kategori', 'GET /sales', 'GET /profil', 'GET /qris', 'POST /scan', 'GET /kasbon', 'GET /kasbon/:id', 'POST /kasbon/:id/bayar', 'GET /tutup-kasir', 'POST /tutup-kasir'].includes(k) || (k === 'POST /checkout' && !(req.body && req.body.type === 'in'));
}
// Catatan aktivitas per warung
function audit(t, aksi, detail, oleh) { if (!t) return; t.audit.push({ t: Date.now(), aksi, detail: String(detail || '').slice(0, 200), oleh: String(oleh || '').slice(0, 40) }); if (t.audit.length > 10000) t.audit.splice(0, t.audit.length - 10000); }
const AKSI = { 'POST /items': 'Tambah barang', 'PUT /items/:id': 'Ubah barang', 'DELETE /items/:id': 'Hapus barang', 'POST /items/:id/move': 'Stok masuk/keluar', 'POST /checkout': 'Penjualan', 'POST /orders': 'Pesanan gudang dibuat', 'POST /orders/:id/done': 'Pesanan gudang datang', 'DELETE /orders/:id': 'Pesanan dihapus', 'POST /kontak': 'Tambah kontak', 'DELETE /kontak/:id': 'Hapus kontak', 'PUT /profil': 'Ubah profil', 'POST /kategori': 'Tambah kategori', 'DELETE /kategori/:id': 'Hapus kategori', 'PUT /kategori/:id': 'Ubah kategori', 'POST /sales/:id/batal': 'Transaksi dibatalkan', 'POST /pengeluaran': 'Catat pengeluaran', 'DELETE /pengeluaran/:id': 'Hapus pengeluaran', 'POST /auth/login': 'Masuk', 'POST /auth/logout': 'Keluar', 'POST /auth/setup': 'Buat akun pemilik', 'POST /auth/daftar-warung': 'Warung didaftarkan', 'POST /auth/password': 'Ganti password', 'POST /users': 'Tambah pengguna', 'DELETE /users/:id': 'Hapus pengguna', 'POST /users/:id/reset': 'Reset password pengguna', 'POST /webhook/qris': 'Pembayaran QRIS masuk', 'POST /integrasi/token': 'Buat token notifikasi baru', 'POST /qris/simulasi': 'Tes notifikasi QRIS', 'POST /auth/daftar': 'Daftar akun baru', 'POST /pendaftaran': 'Ubah kode pendaftaran', 'PUT /users/:id/role': 'Ubah peran pengguna', 'DELETE /qris/simulasi': 'Hapus notifikasi tes' };
// Catat otomatis semua perubahan yang berhasil. Kunci dihitung di sini: req.path masih tanpa awalan /api.
app.use('/api', (req, res, next) => {
  if (req.method === 'GET' || req.path === '/scan') return next(); // baca foto tidak mengubah data, jadi tidak dicatat
  const key = req.method + ' ' + req.path.replace(/\/(?=[a-z0-9]*\d)[a-z0-9]{8,}/g, '/:id'), j = res.json.bind(res);
  res.json = b => {
    if ((res.statusCode || 200) < 400 && !res.locals.sudahDicatat) {
      let aksi = AKSI[key] || key;
      if (key === 'POST /checkout' && req.body && req.body.type === 'in') aksi = 'Barang masuk';
      audit(als.getStore() || req.t, aksi, (req.body && (req.body.nama || req.body.keterangan)) || (b && b.total != null ? (b.sale && b.sale.no ? 'Struk #' + b.sale.no + ' · ' : '') + 'Rp ' + b.total + ' · ' + (b.bayar === 'qris' ? 'QRIS' : 'Tunai') : ''), req.user ? req.user.nama : String((req.body && req.body.nama) || ''));
      save();
    }
    return j(b);
  };
  next();
});
// Wajib login. Semua route setelah ini hanya melihat data warung milik akun yang login.
app.use('/api', (req, res, next) => {
  if (PUBLIC.has(req.method + ' ' + req.path)) return next();
  const tok = req.get('x-token') || '', h = tok && sha(tok);
  const sesi = h && root.sessions.find(x => x.h === h && x.exp > Date.now());
  const user = sesi && root.users.find(u => u.id === sesi.uid);
  const toko = user && root.toko[user.tokoId];
  if (!user || !toko) return res.status(401).json({ error: 'Silakan masuk dulu' });
  req.user = user;
  if (!izin(user, req)) return res.status(403).json({ error: 'Peran ' + user.role + ' tidak punya akses ke fitur ini' });
  als.run(toko, next);
});
const infoUser = u => ({ nama: u.nama, role: u.role, warung: (root.toko[u.tokoId] && root.toko[u.tokoId].profil.warung) || '', ...(adminAplikasi(u) ? { adminAplikasi: true } : {}) });
const cekNamaPw = b => {
  const nama = String(b.nama || '').trim().slice(0, 40);
  if (!nama) return { error: 'Nama wajib diisi' };
  if (String(b.password || '').length < 6) return { error: 'Password minimal 6 karakter' };
  if (root.users.some(u => u.nama.toLowerCase() === nama.toLowerCase())) return { error: 'Nama pengguna itu sudah dipakai, coba nama lain (misal tambah nama warung)' };
  return { nama };
};
// Warung lama (dari sebelum ada banyak warung) yang belum punya pemilik bisa diklaim dengan kode setup APP_PASSWORD
const utamaTanpaPemilik = () => !!root.toko.utama && !root.users.some(u => u.tokoId === 'utama');
const BUKA_DAFTAR_WARUNG = process.env.KODE_DAFTAR_WARUNG || '';
app.get('/api/auth/status', (req, res) => res.json({ setup: utamaTanpaPemilik(), kodeSetup: !!PASS, daftarWarungPakaiKode: !!BUKA_DAFTAR_WARUNG, dataSementara: DATA_SEMENTARA }));
app.post('/api/auth/setup', (req, res) => {
  const b = req.body || {};
  if (!utamaTanpaPemilik()) return res.status(400).json({ error: 'Akun pemilik sudah dibuat' });
  if (!PASS) return res.status(500).json({ error: 'Isi APP_PASSWORD di Railway dulu (dipakai sebagai kode setup)' });
  if (b.kode !== PASS) return res.status(403).json({ error: 'Kode setup salah' });
  const c = cekNamaPw(b); if (c.error) return res.status(400).json(c);
  const u = { ...buatUser(c.nama, b.password, 'pemilik'), tokoId: 'utama' }; root.users.push(u); req.t = root.toko.utama;
  res.json({ token: buatSesi(u), user: infoUser(u) });
});
// Daftar warung baru: siapa pun bisa membuat warung sendiri dengan data yang terpisah, dan jadi pemiliknya
app.post('/api/auth/daftar-warung', (req, res) => {
  const b = req.body || {}, key = 'warung|' + ipKlien(req);
  if (terkunci(key, 5)) return res.status(429).json({ error: 'Terlalu banyak pendaftaran dari jaringan ini. Coba lagi nanti.' });
  if (BUKA_DAFTAR_WARUNG && String(b.kode || '').trim() !== BUKA_DAFTAR_WARUNG) { catatGagal(key, 60 * 60e3); return res.status(403).json({ error: 'Kode pendaftaran warung salah' }); }
  const warung = String(b.warung || '').trim().slice(0, 80);
  if (!warung) return res.status(400).json({ error: 'Nama warung wajib diisi' });
  const c = cekNamaPw(b); if (c.error) return res.status(400).json(c);
  let id; do id = 'w' + crypto.randomBytes(6).toString('hex'); while (root.toko[id]);
  root.toko[id] = rapikanToko({ profil: { warung, pemilik: c.nama }, contohDihapus: true, dibuat: Date.now() }); isiKategoriStandar(root.toko[id]);
  const u = { ...buatUser(c.nama, b.password, 'pemilik'), tokoId: id }; root.users.push(u); req.t = root.toko[id];
  catatGagal(key, 60 * 60e3); // dihitung juga yang berhasil: maks 5 warung baru per jam per jaringan
  res.json({ token: buatSesi(u), user: infoUser(u) });
});
app.post('/api/auth/login', (req, res) => {
  const b = req.body || {}, nm = String(b.nama || '').trim().toLowerCase(), kIp = 'masuk|' + ipKlien(req) + '|' + nm, kNama = 'nama|' + nm;
  // 5 salah per IP+nama (5 menit), dan 20 salah per nama dari mana pun (15 menit) supaya ganti-ganti IP tidak membantu
  if (terkunci(kIp, 5) || terkunci(kNama, 20)) return res.status(429).json({ error: 'Terlalu banyak percobaan. Coba lagi beberapa menit lagi.' });
  const u = root.users.find(x => x.nama.toLowerCase() === nm);
  if (u) req.t = root.toko[u.tokoId];
  if (!u || !cekPw(u, b.password || '')) {
    catatGagal(kIp, 5 * 60e3); catatGagal(kNama, 15 * 60e3);
    if (u) { audit(req.t, 'Gagal masuk', u.nama, u.nama); save(); }
    return res.status(401).json({ error: 'Nama atau password salah' });
  }
  gagal.delete(kIp);
  res.json({ token: buatSesi(u), user: infoUser(u) });
});
app.post('/api/auth/logout', (req, res) => { const h = sha(req.get('x-token') || ''); root.sessions = root.sessions.filter(x => x.h !== h); save(); res.json({ ok: true }); });
app.get('/api/auth/me', (req, res) => res.json(infoUser(req.user)));
app.post('/api/auth/password', (req, res) => {
  const b = req.body || {};
  if (!cekPw(req.user, b.lama || '')) return res.status(400).json({ error: 'Password lama salah' });
  if (String(b.baru || '').length < 6) return res.status(400).json({ error: 'Password baru minimal 6 karakter' });
  const n = buatUser(req.user.nama, b.baru, req.user.role); req.user.salt = n.salt; req.user.hash = n.hash;
  const h = sha(req.get('x-token') || ''); root.sessions = root.sessions.filter(x => x.uid !== req.user.id || x.h === h);
  save(); res.json({ ok: true });
});
// Karyawan bergabung ke warung memakai kode pendaftaran dari pemilik warung itu; akun baru selalu kasir
app.post('/api/auth/daftar', (req, res) => {
  const b = req.body || {}, key = 'daftar|' + ipKlien(req);
  if (terkunci(key, 5)) return res.status(429).json({ error: 'Terlalu banyak percobaan. Coba lagi beberapa menit lagi.' });
  const kode = String(b.kode || '').trim();
  const id = kode && Object.keys(root.toko).find(k => root.toko[k].pendaftaran.kode && sha(root.toko[k].pendaftaran.kode) === sha(kode));
  if (!id) { catatGagal(key, 10 * 60e3); return res.status(403).json({ error: 'Kode pendaftaran salah atau pendaftaran warung itu sedang ditutup' }); }
  const c = cekNamaPw(b); if (c.error) return res.status(400).json(c);
  const u = { ...buatUser(c.nama, b.password, 'kasir'), tokoId: id }; root.users.push(u); req.t = root.toko[id];
  res.json({ token: buatSesi(u), user: infoUser(u) });
});
app.get('/api/pendaftaran', (req, res) => res.json({ kode: T().pendaftaran.kode }));
app.post('/api/pendaftaran', (req, res) => {
  const k = String((req.body || {}).kode || '').trim().slice(0, 30);
  if (k && k.length < 6) return res.status(400).json({ error: 'Kode minimal 6 karakter (kosongkan untuk menutup pendaftaran)' });
  if (k && Object.values(root.toko).some(t => t !== T() && t.pendaftaran.kode === k)) return res.status(400).json({ error: 'Kode itu sudah dipakai warung lain, pakai kode lain (tombol Kode acak)' });
  T().pendaftaran.kode = k; save(); res.json({ kode: k });
});
// Pengelolaan pengguna: hanya akun di warung yang sama
const userWarung = req => root.users.filter(u => u.tokoId === req.user.tokoId);
app.put('/api/users/:id/role', (req, res) => {
  const u = userWarung(req).find(x => x.id === req.params.id), role = (req.body || {}).role;
  if (!u) return res.status(404).json({ error: 'Pengguna tidak ada' });
  if (!['pemilik', 'admin', 'kasir'].includes(role)) return res.status(400).json({ error: 'Peran tidak valid' });
  if (u.role === 'pemilik' && role !== 'pemilik' && userWarung(req).filter(x => x.role === 'pemilik').length < 2) return res.status(400).json({ error: 'Harus ada minimal satu pemilik' });
  const lama = u.role; u.role = role;
  audit(T(), 'Ubah peran pengguna', u.nama + ': ' + lama + ' → ' + role, req.user.nama); res.locals.sudahDicatat = true; save(); res.json({ ok: true });
});
app.get('/api/users', (req, res) => res.json(userWarung(req).map(u => ({ id: u.id, nama: u.nama, role: u.role }))));
app.post('/api/users', (req, res) => {
  const b = req.body || {};
  if (!['pemilik', 'admin', 'kasir'].includes(b.role)) return res.status(400).json({ error: 'Peran tidak valid' });
  const c = cekNamaPw(b); if (c.error) return res.status(400).json(c);
  const u = { ...buatUser(c.nama, b.password, b.role), tokoId: req.user.tokoId }; root.users.push(u);
  audit(T(), 'Tambah pengguna', u.nama + ' (' + u.role + ')', req.user.nama); res.locals.sudahDicatat = true; save(); res.json({ id: u.id, nama: u.nama, role: u.role });
});
app.delete('/api/users/:id', (req, res) => {
  const u = userWarung(req).find(x => x.id === req.params.id);
  if (!u) return res.status(404).json({ error: 'Pengguna tidak ada' });
  if (u.id === req.user.id) return res.status(400).json({ error: 'Tidak bisa menghapus akun yang sedang dipakai' });
  if (u.role === 'pemilik' && userWarung(req).filter(x => x.role === 'pemilik').length < 2) return res.status(400).json({ error: 'Harus ada minimal satu pemilik' });
  root.users = root.users.filter(x => x.id !== u.id); root.sessions = root.sessions.filter(x => x.uid !== u.id);
  audit(T(), 'Hapus pengguna', u.nama + ' (' + u.role + ')', req.user.nama); res.locals.sudahDicatat = true; save(); res.json({ ok: true });
});
app.post('/api/users/:id/reset', (req, res) => {
  const u = userWarung(req).find(x => x.id === req.params.id), pw = String((req.body || {}).password || '');
  if (!u) return res.status(404).json({ error: 'Pengguna tidak ada' });
  if (pw.length < 6) return res.status(400).json({ error: 'Password minimal 6 karakter' });
  const n = buatUser(u.nama, pw, u.role); u.salt = n.salt; u.hash = n.hash; root.sessions = root.sessions.filter(x => x.uid !== u.id);
  audit(T(), 'Reset password pengguna', u.nama, req.user.nama); res.locals.sudahDicatat = true; save(); res.json({ ok: true });
});

// Kasir tidak perlu (dan tidak boleh) tahu harga modal
const tanpaModal = it => { const { beli, beliDus, ...x } = it; return x; };
const itemsUntuk = req => req.user && req.user.role === 'kasir' ? T().items.map(tanpaModal) : T().items;
app.get('/api/items', (req, res) => res.json(itemsUntuk(req)));

const normNama = x => String(x).toLowerCase().replace(/\s+/g, ' ').trim();
// Tanggal kedaluwarsa terdekat (YYYY-MM-DD), kosong kalau tidak diisi / tidak valid
function tglValid(x){const m=String(x||'').match(/^(\d{4})-(\d{2})-(\d{2})$/);if(!m)return '';const d=new Date(Date.UTC(+m[1],+m[2]-1,+m[3]));return d.getUTCFullYear()===+m[1]&&d.getUTCMonth()===+m[2]-1&&d.getUTCDate()===+m[3]&&+m[1]>=2000&&+m[1]<=2100?m[0]:''}
function clean(b){
  const n=v=>Math.max(0,+v||0), t=v=>String(v==null?'':v).trim();
  const o={nama:t(b.nama),satuan:t(b.satuan)||'pcs',isi:n(b.isi),beliDus:n(b.beliDus),beli:n(b.beli),jual:n(b.jual),jualDus:n(b.jualDus),stok:n(b.stok),gudang:n(b.gudang),min:n(b.min),kode:t(b.kode),kodeDus:t(b.kodeDus),kategori:t(b.kategori),besar:t(b.besar).slice(0,20)||(/rokok/i.test(t(b.kategori))?'slop':'dus'),exp:tglValid(t(b.exp))};
  // Harga grosir (per satuan kecil): beli minimal sekian, harga per satuan jadi lebih murah. Maks. 3 tingkat.
  o.grosir=(Array.isArray(b.grosir)?b.grosir:[]).map(g=>({min:n(g&&g.min),harga:n(g&&g.harga)})).filter(g=>g.min>1&&g.harga>0).sort((a,c)=>a.min-c.min).slice(0,3);
  o.stok+=o.gudang; delete o.gudang; // stok cuma satu (gudang lama ikut digabung)
  if(o.isi<=0){o.isi=0;o.beliDus=0;o.jualDus=0;o.kodeDus='';}
  // Jual ketengan: 1 satuan kecil (mis. 1 bungkus rokok) isi sekian batang, dijual per batang dengan harga sendiri.
  o.ecer=Math.min(Math.round(n(b.ecer)),1000);o.jualEcer=n(b.jualEcer);o.ecerNama=t(b.ecerNama).slice(0,15)||'batang';
  if(o.ecer<2){o.ecer=0;o.jualEcer=0;o.ecerNama='';}
  else o.stok=Math.round(o.stok*o.ecer)/o.ecer;
  if(/rokok/i.test(o.kategori))o.besar='slop'; // rokok selalu per slop
  else if(o.beliDus&&!o.beli)o.beli=o.beliDus/o.isi;
  return o;
}
function kodeError(o,id){
  if(o.kode&&o.kode===o.kodeDus) return 'Barcode satuan dan dus tidak boleh sama';
  const ks=[o.kode,o.kodeDus].filter(Boolean);
  const d=T().items.find(i=>i.id!==id&&ks.some(k=>i.kode===k||i.kodeDus===k));
  return d?'Barcode itu sudah dipakai '+d.nama:'';
}
app.post('/api/items',(req,res)=>{
  const o=clean(req.body);
  if(!o.nama) return res.status(400).json({error:'Nama wajib diisi'});
  const e=kodeError(o); if(e) return res.status(400).json({error:e});
  if(T().items.some(i=>normNama(i.nama)===normNama(o.nama))) return res.status(400).json({error:'Barang bernama "'+o.nama+'" sudah ada. Nama barang harus unik supaya bisa dikenali saat scan.'});
  const item={id:uid(),...o}; T().items.push(item);
  catatStok(req,res,'Tambah barang',o.nama+' · stok awal '+o.stok+' '+o.satuan);
  save(); res.json(item);
});
app.put('/api/items/:id',(req,res)=>{
  const it=T().items.find(i=>i.id===req.params.id);
  if(!it) return res.status(404).json({error:'Tidak ada'});
  const o=clean({...it,...req.body});
  if(!o.nama) return res.status(400).json({error:'Nama wajib diisi'});
  const e=kodeError(o,it.id); if(e) return res.status(400).json({error:e});
  if(T().items.some(i=>i.id!==it.id&&normNama(i.nama)===normNama(o.nama))) return res.status(400).json({error:'Barang bernama "'+o.nama+'" sudah ada. Nama barang harus unik.'});
  const stokLama=it.stok; Object.assign(it,o);
  catatStok(req,res,'Ubah barang',o.nama+(stokLama!==o.stok?' · stok diubah manual '+teksStok({...it,stok:stokLama})+' → '+teksStok(it):''));
  save(); res.json(it);
});
app.delete('/api/items/:id',(req,res)=>{
  const it=T().items.find(i=>i.id===req.params.id);
  if(!it) return res.status(404).json({error:'Barang tidak ada'});
  T().items=T().items.filter(i=>i.id!==it.id);
  catatStok(req,res,'Hapus barang',it.nama+' · sisa stok '+it.stok+' '+it.satuan);
  save(); res.json({ok:true});
});
function snap(){return {s:T().items.map(i=>[i.id,i.stok]),t:T().tx.length}}
function restore(x){x.s.forEach(([id,st])=>{const i=T().items.find(z=>z.id===id);if(i)i.stok=st});T().tx.length=x.t}
// Catat perubahan stok ke Riwayat Aktivitas dengan rincian barangnya (menggantikan catatan otomatis yang kurang rinci).
function catatStok(req,res,aksi,detail){audit(T(),aksi,detail,req.user?req.user.nama:'');res.locals.sudahDicatat=true}
const rincian=(lines)=>lines.map(l=>{const it=T().items.find(i=>i.id===l.itemId)||{};return l.qty+' '+(l.unit==='dus'?(l.besar||it.besar||'dus'):l.unit==='ecer'?(it.ecerNama||l.ecerNama||'batang'):(it.satuan||l.satuan||''))+' '+(it.nama||l.nama||'')+(it.id?' (stok jadi '+teksStok(it)+')':'')}).join(', ');
// Unit baris: 'dus' (kemasan besar), 'satuan' (satuan kecil), atau 'ecer' (ketengan, mis. per batang)
const unitValid=u=>u==='dus'||u==='ecer'?u:'satuan';
// Jumlah dalam satuan kecil (stok selalu disimpan dalam satuan kecil; 1 batang = 1/isi bungkus)
function baseQty(it,unit,qty){return unit==='dus'?qty*it.isi:unit==='ecer'?qty/it.ecer:qty}
// Rapikan stok: barang ketengan dibulatkan ke batang terdekat, lainnya ke 2 angka desimal (hindari 0.30000000004)
function rapiStok(it){it.stok=it.ecer>0?Math.round((+it.stok||0)*it.ecer)/it.ecer:Math.round((+it.stok||0)*100)/100}
// Stok untuk dibaca orang: "12 bungkus 5 batang"
function teksStok(it){const st=+it.stok||0;if(!(it.ecer>0))return st+' '+it.satuan;const neg=st<0,a=Math.abs(st),w=Math.floor(a+1e-9),r=Math.round((a-w)*it.ecer);return (neg?'-':'')+w+' '+it.satuan+(r?' '+r+' '+(it.ecerNama||'batang'):'')}
function cekUnit(it,unit){
  if(unit==='dus'&&!(it.isi>0)) return it.nama+': isi per '+(it.besar||'dus')+' belum diisi';
  if(unit==='ecer'&&!(it.ecer>0)) return it.nama+' belum diatur untuk dijual ketengan (isi per '+it.satuan+' belum diisi)';
  return '';
}
// Harga jual per unit baris: per kemasan besar, per ketengan, atau per satuan kecil (pakai harga grosir kalau jumlahnya cukup)
function hargaJual(it,unit,qty){
  if(unit==='dus') return it.jualDus||it.jual*it.isi;
  if(unit==='ecer') return it.jualEcer||Math.ceil((+it.jual||0)/it.ecer);
  let h=it.jual; for(const g of (it.grosir||[])) if(qty>=g.min&&g.harga<h) h=g.harga;
  return h;
}
// Stok cuma satu, disimpan dalam satuan kecil. Jual/masuk per dus = isi x satuan.
function applyMove(type,it,unit,qty,saleId,t,bolehMinus){
  const err=cekUnit(it,unit); if(err) throw new Error(err);
  const base=baseQty(it,unit,qty);
  if(type==='out'){
    if(base>it.stok+1e-9&&!bolehMinus) throw new Error('Stok '+it.nama+' kurang (sisa '+teksStok(it)+')');
    it.stok-=base;
  } else it.stok+=base;
  rapiStok(it);
  // harga disimpan per satuan kecil, supaya omzet = jual × qty dan untung = (jual − modal) × qty tetap benar
  const jual=unit==='dus'?hargaJual(it,'dus',qty)/it.isi:unit==='ecer'?hargaJual(it,'ecer',qty)*it.ecer:hargaJual(it,'satuan',qty);
  T().tx.push({id:uid(),t:t||Date.now(),itemId:it.id,nama:it.nama,type,qty:base,jual,beli:it.beli,...(saleId?{saleId}:{})});
}
app.post('/api/items/:id/move',(req,res)=>{
  const it=T().items.find(i=>i.id===req.params.id);
  if(!it) return res.status(404).json({error:'Tidak ada'});
  const qty=Math.abs(+req.body.qty||0);
  if(!qty) return res.status(400).json({error:'Jumlah tidak valid'});
  const sn=snap();
  try{ applyMove(req.body.type==='in'?'in':'out',it,req.body.unit==='dus'?'dus':'satuan',qty); }
  catch(e){ restore(sn); return res.status(400).json({error:e.message}); }
  catatStok(req,res,req.body.type==='in'?'Barang masuk':'Stok keluar (jual cepat)',rincian([{itemId:it.id,unit:req.body.unit==='dus'?'dus':'satuan',qty}]));
  save(); res.json(it);
});
// Atur jual ketengan langsung dari Kasir (isi batang per bungkus + harga per batang).
// Kasir boleh mengatur pertama kali (supaya bisa langsung jualan); mengubah yang sudah ada hanya pemilik/admin.
app.post('/api/items/:id/ketengan',(req,res)=>{
  const it=T().items.find(i=>i.id===req.params.id);
  if(!it) return res.status(404).json({error:'Barang tidak ada'});
  if(req.user.role==='kasir'&&it.ecer>0) return res.status(403).json({error:'Harga ketengan sudah diatur. Minta pemilik untuk mengubahnya.'});
  const b=req.body||{}, ecer=Math.round(+b.ecer||0), jualEcer=Math.round(+b.jualEcer||0);
  if(!(ecer>=2&&ecer<=1000)) return res.status(400).json({error:'Isi per '+it.satuan+' harus 2 atau lebih'});
  if(!(jualEcer>0&&jualEcer<1e7)) return res.status(400).json({error:'Isi harga per batang'});
  const lama=it.ecer>0?it.ecer+' / Rp '+it.jualEcer:'belum ada';
  Object.assign(it,{ecer,jualEcer,ecerNama:String(b.ecerNama||it.ecerNama||'batang').trim().slice(0,15)||'batang'}); rapiStok(it);
  catatStok(req,res,'Atur jual ketengan',it.nama+' · 1 '+it.satuan+' = '+ecer+' '+it.ecerNama+' · Rp '+jualEcer+'/'+it.ecerNama+' (sebelumnya '+lama+')');
  save(); res.json(it);
});
// Buang barang rusak / kedaluwarsa: stok berkurang, TIDAK dihitung penjualan. Nilai modalnya masuk laporan laba rugi sebagai kerugian.
app.post('/api/items/:id/buang',(req,res)=>{
  const it=T().items.find(i=>i.id===req.params.id);
  if(!it) return res.status(404).json({error:'Barang tidak ada'});
  const b=req.body||{}, unit=b.unit==='dus'?'dus':'satuan', qty=+b.qty;
  if(!(qty>0)||qty>1e7) return res.status(400).json({error:'Jumlah tidak valid'});
  if(unit==='dus'&&!(it.isi>0)) return res.status(400).json({error:it.nama+': isi per '+(it.besar||'dus')+' belum diisi'});
  const base=Math.round((unit==='dus'?qty*it.isi:qty)*100)/100;
  if(base>(+it.stok||0)) return res.status(400).json({error:'Stok '+it.nama+' cuma '+teksStok(it)});
  const alasan=String(b.alasan||'').trim().slice(0,100)||'rusak/kedaluwarsa';
  it.stok=(+it.stok||0)-base;rapiStok(it);
  if(b.hapusExp) it.exp='';
  T().tx.push({id:uid(),t:Date.now(),itemId:it.id,nama:it.nama,type:'buang',qty:base,jual:0,beli:+it.beli||0,alasan});
  catatStok(req,res,'Barang dibuang',it.nama+' · '+base+' '+it.satuan+' · '+alasan+' · rugi modal Rp '+Math.round(base*(+it.beli||0))+' (stok jadi '+teksStok(it)+')');
  save(); res.json(it);
});
app.post('/api/checkout',(req,res)=>{
  const type=req.body.type==='in'?'in':'out';
  // Kunci unik per transaksi dari HP: kalau terkirim dua kali (tombol diketuk 2x / sinyal putus lalu dikirim ulang), tidak dicatat dobel
  const kunci=String(req.body.kunci||'').slice(0,60);
  if(kunci){
    const ada=type==='out'?T().sales.find(x=>x.kunci===kunci):(T().masukKunci||[]).includes(kunci);
    if(ada){res.locals.sudahDicatat=true;return res.json({ok:true,duplikat:true,total:ada.total||0,bayar:ada.bayar,terdeteksi:!!ada.qrisId,sale:type==='out'?ada:null});}
  }
  const lines=daftarObj(req.body.lines).map(l=>({itemId:l.itemId,unit:unitValid(l.unit),qty:+l.qty})).filter(l=>l.qty>0&&l.qty<=1e7);
  if(!lines.length) return res.status(400).json({error:'Daftar kosong'});
  for(const l of lines){
    const it=T().items.find(i=>i.id===l.itemId);
    if(!it) return res.status(400).json({error:'Ada barang yang sudah dihapus'});
    const err=cekUnit(it,l.unit); if(err) return res.status(400).json({error:err});
    if(l.unit==='ecer'&&l.qty!==Math.floor(l.qty)) return res.status(400).json({error:it.nama+': jumlah '+(it.ecerNama||'batang')+' harus angka bulat'});
  }
  let total=0; const bayar=['qris','kasbon'].includes(req.body.bayar)?req.body.bayar:'tunai';
  // Kasbon: wajib ada nama pelanggan; kalau belum ada di daftar Pelanggan, dibuat otomatis
  // Diskon per transaksi (rupiah): hanya pemilik/admin
  const diskon=type==='out'?Math.max(0,Math.round(+req.body.diskon||0)):0;
  if(diskon&&req.user.role==='kasir') return res.status(403).json({error:'Diskon hanya bisa diberikan pemilik/admin'});
  if(diskon&&diskon>lines.reduce((n,l)=>n+hargaJual(T().items.find(i=>i.id===l.itemId),l.unit,l.qty)*l.qty,0)) return res.status(400).json({error:'Diskon lebih besar dari total belanja'});
  let pel=null,pelBaru='';
  if(type==='out'&&bayar==='kasbon'){
    pel=T().kontak.find(k=>k.jenis==='pelanggan'&&k.id===req.body.pelangganId);
    const nm=String(req.body.pelangganNama||'').trim().slice(0,60);
    if(!pel&&nm) pel=T().kontak.find(k=>k.jenis==='pelanggan'&&k.nama.toLowerCase()===nm.toLowerCase());
    if(!pel&&!nm) return res.status(400).json({error:'Kasbon: pilih atau tulis nama pelanggannya dulu'});
    if(!pel) pelBaru=nm;
  }
  // Penjualan yang tersimpan di HP saat internet putus: barangnya sudah terjual, jadi tetap dicatat (stok boleh minus, nanti dicek lewat stok opname)
  // dan memakai jam transaksi aslinya (maks. 7 hari ke belakang).
  const offline=type==='out'&&!!req.body.offline, w=+req.body.waktu, waktu=offline&&w>Date.now()-7*864e5&&w<=Date.now()?w:Date.now();
  const sn=snap(), saleId=type==='out'?uid():'';
  try{ for(const l of lines) applyMove(type,T().items.find(i=>i.id===l.itemId),l.unit,l.qty,saleId,waktu,offline); }
  catch(e){ restore(sn); return res.status(400).json({error:e.message}); }
  if(pelBaru){pel={id:uid(),jenis:'pelanggan',nama:pelBaru,hp:'',catatan:''};T().kontak.push(pel);}
  if(type==='out'){
    const sl=lines.map(l=>{const it=T().items.find(i=>i.id===l.itemId);const harga=hargaJual(it,l.unit,l.qty);total+=harga*l.qty;return{itemId:it.id,nama:it.nama,unit:l.unit,satuan:it.satuan,besar:it.besar||'dus',...(l.unit==='ecer'?{ecerNama:it.ecerNama||'batang'}:{}),qty:l.qty,base:baseQty(it,l.unit,l.qty),harga}});
    if(diskon){
      // Diskon dibagi rata ke harga tiap barang, jadi omzet & untung di laporan otomatis sudah dikurangi diskon
      const f=(total-diskon)/total; T().tx.filter(x=>x.saleId===saleId).forEach(x=>{x.jual=x.jual*f});
    }
    const subtotal=total; total=total-diskon;
    const no=T().sales.reduce((m,x)=>Math.max(m,x.no||0),0)+1;
    const sale={id:saleId,no,t:waktu,...(offline?{masuk:Date.now()}:{}),...(kunci?{kunci}:{}),...(offline?{offline:true}:{}),...(pel?{pelangganId:pel.id,pelanggan:pel.nama}:{}),...(diskon?{subtotal,diskon}:{}),bayar,total,diterima:+req.body.diterima||0,kasir:req.user?req.user.nama:'',lines:sl};
    // QRIS: cocokkan otomatis dengan pembayaran masuk (nominal sama, 30 menit terakhir, bukan simulasi)
    if(bayar==='qris'){const q=T().qris.find(x=>!x.matched&&!x.simulasi&&x.nominal===total&&Date.now()-x.t<30*60e3);if(q){q.matched=true;q.saleId=sale.id;sale.qrisId=q.id;}}
    T().sales.push(sale);
    if(pel) T().kasbon.push({id:uid(),t:waktu,kontakId:pel.id,jenis:'hutang',jumlah:total,saleId:sale.id,ket:'Struk #'+no,oleh:req.user?req.user.nama:''});
  }
  const sale=type==='out'?T().sales[T().sales.length-1]:null;
  if(type==='in'&&kunci){T().masukKunci=(T().masukKunci||[]).concat(kunci).slice(-200);}
  catatStok(req,res,type==='in'?'Barang masuk':offline?'Penjualan (offline)':'Penjualan',(sale?'Struk #'+sale.no+' · Rp '+total+' · '+(bayar==='qris'?'QRIS':bayar==='kasbon'?'Kasbon '+pel.nama:'Tunai')+' · ':'')+rincian(lines));
  save(); res.json({ok:true,total,bayar,terdeteksi:!!(sale&&sale.qrisId),sale});
});
// Batalkan penjualan: stok dikembalikan persis seperti sebelum dijual, dan tidak dihitung lagi di laporan.
// Hanya pemilik/admin (kasir ditolak oleh izin()). Selalu dicatat di Riwayat Aktivitas lengkap dengan alasannya.
app.post('/api/sales/:id/batal',(req,res)=>{
  const s=T().sales.find(x=>x.id===req.params.id);
  if(!s) return res.status(404).json({error:'Transaksi tidak ditemukan'});
  if(s.batal) return res.status(400).json({error:'Transaksi ini sudah dibatalkan sebelumnya'});
  const alasan=String((req.body||{}).alasan||'').trim().slice(0,100);
  // transaksi stok milik penjualan ini (data lama belum punya saleId: cocokkan barang & waktunya)
  let txs=T().tx.filter(t=>t.saleId===s.id);
  if(!txs.length){const ids=new Set(s.lines.map(l=>l.itemId));txs=T().tx.filter(t=>t.type==='out'&&!t.batal&&!t.saleId&&ids.has(t.itemId)&&t.t<=s.t&&s.t-t.t<5000);}
  const hilang=[];
  for(const l of s.lines){
    const it=T().items.find(i=>i.id===l.itemId);
    if(!it){hilang.push(l.nama);continue}
    const tx=txs.find(t=>t.itemId===l.itemId&&!t._pakai);
    const base=tx?tx.qty:(l.base!=null?l.base:(l.unit==='dus'?l.qty*(it.isi||0):l.qty));
    if(tx) tx._pakai=true;
    it.stok+=base; rapiStok(it);
  }
  txs.forEach(t=>{delete t._pakai;t.batal=true});
  s.batal={t:Date.now(),oleh:req.user?req.user.nama:'',alasan};
  T().kasbon.filter(k=>k.saleId===s.id&&!k.batal).forEach(k=>{k.batal={t:Date.now(),oleh:s.batal.oleh,alasan:'Penjualan dibatalkan'}});
  const nomor=s.no?'#'+s.no:'#'+s.id.slice(-6).toUpperCase();
  audit(T(),'Transaksi dibatalkan','Struk '+nomor+' · '+jamWib(s.t)+' · Rp '+s.total+' · Alasan: '+(alasan||'-')+' · stok dikembalikan'+(hilang.length?' (kecuali barang terhapus: '+hilang.join(', ')+')':'')+' · '+s.lines.map(l=>l.qty+' '+(l.unit==='dus'?(l.besar||'dus'):l.unit==='ecer'?(l.ecerNama||'batang'):l.satuan)+' '+l.nama).join(', '),req.user?req.user.nama:'');
  res.locals.sudahDicatat=true;
  save(); res.json(s);
});
function jamWib(t){const d=new Date(t+(+process.env.TZ_OFFSET_HOURS||7)*36e5);return d.toISOString().slice(0,16).replace('T',' ')}

app.get('/api/report', (req, res) => {
  // hari dihitung pakai zona waktu WIB (UTC+7), ubah lewat TZ_OFFSET_HOURS kalau perlu
  const OFF = (+process.env.TZ_OFFSET_HOURS || 7) * 36e5;
  const dayStart = t => Math.floor((t + OFF) / 864e5) * 864e5 - OFF;
  const start = dayStart(Date.now());
  const week = start - 6 * 864e5;
  const out = T().tx.filter(t => t.type === 'out' && !t.batal);
  const sum = list => ({
    omzet: list.reduce((a, t) => a + t.jual * t.qty, 0),
    untung: list.reduce((a, t) => a + (t.jual - t.beli) * t.qty, 0),
    terjual: list.reduce((a, t) => a + t.qty, 0)
  });
  const top = {};
  out.filter(t => t.t >= week).forEach(t => top[t.nama] = (top[t.nama] || 0) + t.qty);
  const harian = [];
  for (let k = 6; k >= 0; k--) {
    const a = start - k * 864e5, e = a + 864e5;
    harian.push({ tgl: new Date(a + OFF).toISOString().slice(0, 10), ...sum(out.filter(t => t.t >= a && t.t < e)) });
  }
  const dm = new Date(Date.now() + OFF), mulaiBulan = Date.UTC(dm.getUTCFullYear(), dm.getUTCMonth(), 1) - OFF;
  const sh = T().sales.filter(x => x.t >= start && !x.batal);
  const sb = c => sh.filter(x => x.bayar === c).reduce((a, x) => a + x.total, 0);
  res.json({
    bayarHariIni: { tunai: sb('tunai'), qris: sb('qris'), kasbon: sb('kasbon') }, transaksiHariIni: sh.length,
    bulanIni: sum(out.filter(t => t.t >= mulaiBulan)),
    harian,
    hariIni: sum(out.filter(t => t.t >= start)),
    mingguIni: sum(out.filter(t => t.t >= week)),
    terlaris: Object.entries(top).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([nama, qty]) => ({ nama, qty })),
    nilaiStok: T().items.reduce((a, i) => a + (+i.beli || 0) * Math.max(0, +i.stok || 0), 0),
    tanggal: tglWib(), utangSupplier: ringkasUtangSupplier()
  });
});

// Scan foto -> AI vision
// ---- Kenali barang: dari barcode (database online Open Food Facts) atau dari foto kemasan (AI) ----
// Tebak kategori & merek dari daftar kategori warung ini: merek yang cocok paling panjang di nama/merek produk.
function tebakKategoriMerek(nama, merek) {
  const n = ' ' + String(nama || '').toLowerCase() + ' ', m = String(merek || '').toLowerCase().trim();
  let best = null;
  for (const k of T().kategori) for (const mk of (k.merek || [])) {
    const x = mk.toLowerCase();
    // merek yang tertulis di nama produk paling diutamakan, lalu yang sama dengan merek dari database/AI
    const skor = n.includes(' ' + x + ' ') ? 1000 + x.length : (m && (m === x || m.startsWith(x + ' '))) ? x.length : 0;
    if (skor && (!best || skor > best.skor)) best = { kategori: k.nama, merek: mk, skor };
  }
  return best && { kategori: best.kategori, merek: best.merek };
}
// Kategori Open Food Facts -> kategori umum warung (urutan penting: yang lebih khusus dulu)
const PETA_KATEGORI = [
  [/energy-drinks/, 'Minuman Energi & Serbuk'], [/waters/, 'Air Mineral'], [/instant-noodles|noodles|pastas/, 'Mie Instan'],
  [/coffees|teas|tea-bags/, 'Kopi & Teh Seduh'], [/ice-creams/, 'Es Krim'], [/milks|dairies|yogurts|creamers/, 'Susu'],
  [/biscuits|breads|wafers|cakes|cookies/, 'Biskuit & Roti'], [/candies|chocolates|confectioneries|chewing-gum/, 'Permen & Cokelat'],
  [/chips|crisps|snacks|crackers|nuts/, 'Makanan Ringan'], [/sauces|condiments|spices|seasonings|soy-sauces|ketchup/, 'Bumbu Dapur'],
  [/canned|instant-soups|sardines/, 'Makanan Kaleng & Instan'], [/rices|sugars|oils|flours|eggs|salts/, 'Sembako'],
  [/beverages|sodas|juices|drinks/, 'Minuman Botol & Kaleng'], [/soaps|shampoos|toothpastes|hygiene/, 'Sabun & Perlengkapan Mandi'], [/detergents|cleaning/, 'Deterjen & Kebersihan']
];
function kategoriDariTag(tags) {
  const t = (tags || []).join(' ');
  for (const [re, nama] of PETA_KATEGORI) if (re.test(t)) { const k = T().kategori.find(x => x.nama.toLowerCase() === nama.toLowerCase()); if (k) return k.nama; }
  return '';
}
const cacheBarcode = new Map(); // kode -> {t, data}; hasil "tidak ketemu" juga disimpan supaya tidak bertanya berulang
const BARCODE_TIMEOUT = +process.env.BARCODE_TIMEOUT_MS || 7000;
async function cariOnline(kode) {
  const c = cacheBarcode.get(kode);
  if (c && Date.now() - c.t < (c.data ? 7 : 1) * 864e5) return c.data;
  const ac = new AbortController(), tm = setTimeout(() => ac.abort(), BARCODE_TIMEOUT);
  try {
    const url = (process.env.BARCODE_API_URL || 'https://world.openfoodfacts.org/api/v2/product/') + encodeURIComponent(kode) + '?fields=product_name,product_name_id,product_name_en,generic_name,brands,quantity,categories_tags';
    const r = await fetch(url, { signal: ac.signal, headers: { 'user-agent': 'DagangkuLaris/1.0 (aplikasi kasir warung)' } });
    if (r.status === 404) { cacheBarcode.set(kode, { t: Date.now(), data: null }); return null; }
    if (!r.ok) throw new Error('database barcode sedang bermasalah (' + r.status + ')');
    const j = await r.json(), p = j && j.status === 1 && j.product;
    const nama = p && String(p.product_name_id || p.product_name || p.product_name_en || p.generic_name || '').trim();
    const data = nama ? { nama, merek: String(p.brands || '').split(',')[0].trim(), ukuran: String(p.quantity || '').trim(), tags: p.categories_tags || [] } : null;
    cacheBarcode.set(kode, { t: Date.now(), data });
    if (cacheBarcode.size > 5000) cacheBarcode.delete(cacheBarcode.keys().next().value);
    return data;
  } catch (e) {
    throw new Error(e.name === 'AbortError' ? 'database barcode online tidak menjawab (internet lambat?)' : /bermasalah/.test(e.message) ? e.message : 'tidak bisa terhubung ke database barcode online');
  } finally { clearTimeout(tm); }
}
app.get('/api/barcode/:kode', async (req, res) => {
  const kode = String(req.params.kode || '').replace(/\D/g, '');
  if (kode.length < 6 || kode.length > 14) return res.status(400).json({ error: 'Barcode harus 6–14 angka' });
  const ada = T().items.find(i => [i.kode, i.kodeDus].some(k => k && String(k).replace(/\D/g, '').replace(/^0+/, '') === kode.replace(/^0+/, '')));
  if (ada) return res.json({ ketemu: false, sudahAda: { id: ada.id, nama: ada.nama } });
  let d;
  try { d = await cariOnline(kode); } catch (e) { return res.json({ ketemu: false, gagal: e.message }); }
  if (!d) return res.json({ ketemu: false });
  let nama = d.nama;
  if (d.merek && !nama.toLowerCase().includes(d.merek.toLowerCase())) nama = d.merek + ' ' + nama;
  if (d.ukuran && !nama.toLowerCase().replace(/\s/g, '').includes(d.ukuran.toLowerCase().replace(/\s/g, ''))) nama += ' ' + d.ukuran;
  nama = nama.replace(/\s+/g, ' ').slice(0, 80);
  const km = tebakKategoriMerek(nama, d.merek);
  res.json({ ketemu: true, sumber: 'Open Food Facts', nama, merek: km ? km.merek : d.merek, kategori: km ? km.kategori : kategoriDariTag(d.tags) });
});

// Scan foto -> AI vision. mode "barang": untuk form tambah barang (nama, merek, kategori, satuan dari kemasan).
app.post('/api/scan', async (req, res) => {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) return res.status(503).json({ error: 'Fitur baca foto belum aktif (ANTHROPIC_API_KEY belum diisi di Railway). Isi nama barang manual dulu.' });
  const m0 = String(req.body.image || '').match(/^data:(image\/(?:jpeg|png|webp|gif));base64,/), media = m0 ? m0[1] : 'image/jpeg';
  const data = String(req.body.image || '').replace(/^data:image\/\w+;base64,/, '');
  if (!data) return res.status(400).json({ error: 'Foto kosong' });
  const barang = req.body.mode === 'barang', kats = T().kategori.map(k => k.nama);
  const teks = barang
    ? 'Ini foto kemasan barang dagangan warung di Indonesia. Baca tulisan di kemasannya. Balas HANYA JSON tanpa teks lain: ' +
      '{"nama":"merek + nama produk + varian/rasa + ukuran persis seperti di kemasan, contoh: Indomie Mi Goreng Rendang 91g","merek":"merek saja, contoh: Indomie",' +
      '"kategori":"pilih SATU yang paling cocok dari daftar ini, atau kosong kalau tidak ada yang cocok: ' + kats.join(' | ') + '",' +
      '"satuan":"satuan jual terkecil: pcs/bungkus/botol/sachet/kaleng/kg/liter","barcode":"angka barcode kalau terlihat jelas, kalau tidak kosong","yakin":"tinggi/sedang/rendah"}. ' +
      'Jangan mengarang: kalau tulisan tidak terbaca atau ini bukan kemasan produk, isi nama dengan "".'
    : 'Ini foto barang dagangan warung di Indonesia. Kenali produknya. ' +
      'Balas HANYA JSON tanpa teks lain: {"nama":"nama produk + merek + ukuran, contoh: Indomie Goreng 85g",' +
      '"satuan":"pcs/bungkus/slop/botol/renteng/dus/kg/liter","barcode":"angka barcode jika terbaca, kalau tidak kosong",' +
      '"yakin":"tinggi/sedang/rendah"}. Jika bukan produk, isi nama dengan "".';
  const ac = new AbortController(), tm = setTimeout(() => ac.abort(), 45000);
  try {
    const r = await fetch((process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com') + '/v1/messages', {
      method: 'POST', signal: ac.signal,
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: MODEL, max_tokens: 400, messages: [{ role: 'user', content: [
        { type: 'image', source: { type: 'base64', media_type: media, data } }, { type: 'text', text: teks }] }] })
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) return res.status(502).json({ error: 'AI gagal membaca foto: ' + ((j.error && j.error.message) || r.status) });
    const txt = (j.content || []).map(c => c.text || '').join('');
    const m = txt.match(/\{[\s\S]*\}/);
    let out; try { out = m && JSON.parse(m[0]); } catch (e) { out = null; }
    if (!out) return res.status(502).json({ error: 'AI tidak memberi hasil yang bisa dibaca. Coba foto lagi lebih dekat & terang.' });
    out.nama = String(out.nama || '').trim().slice(0, 80);
    if (barang) {
      const km = tebakKategoriMerek(out.nama, out.merek);
      const kat = kats.find(k => k.toLowerCase() === String(out.kategori || '').toLowerCase().trim());
      return res.json({ nama: out.nama, merek: km ? km.merek : String(out.merek || '').trim().slice(0, 60), kategori: km ? km.kategori : (kat || ''),
        satuan: String(out.satuan || '').toLowerCase().trim(), barcode: String(out.barcode || '').replace(/\D/g, ''), yakin: out.yakin || '' });
    }
    const nama = out.nama.toLowerCase();
    const match = nama && T().items.find(i => { const n = i.nama.toLowerCase(); return n === nama || n.includes(nama) || nama.includes(n); });
    res.json({ ...out, match: match ? (req.user.role === 'kasir' ? tanpaModal(match) : match) : null });
  } catch (e) {
    res.status(502).json({ error: e.name === 'AbortError' ? 'AI terlalu lama menjawab. Coba lagi, atau isi manual.' : 'Tidak bisa menghubungi AI saat ini. Coba lagi sebentar lagi, atau isi manual.' });
  } finally { clearTimeout(tm); }
});


// ---- Pesanan ke gudang / supplier ----
app.get('/api/orders', (req, res) => res.json(T().orders.slice().reverse()));

app.post('/api/orders', (req, res) => {
  const b = req.body;
  if (!String(b.nama || '').trim() && !b.kontakId) return res.status(400).json({ error: 'Nama gudang / supplier wajib diisi' });
  const lines = daftarObj(b.lines).map(l => {
    const it = T().items.find(i => i.id === l.itemId);
    if (!it || !(+l.qty > 0)) return null;
    const unit = l.unit === 'dus' && it.isi > 0 ? 'dus' : 'satuan';
    return { itemId: it.id, nama: it.nama, satuan: it.satuan, besar: it.besar || 'dus', unit, qty: +l.qty,
      harga: unit === 'dus' ? (it.beliDus || it.beli * it.isi) : it.beli };
  }).filter(Boolean);
  if (!lines.length) return res.status(400).json({ error: 'Pilih minimal 1 barang' });
  // Pesanan selalu terhubung ke data Supplier: pilih yang ada, atau dibuat otomatis dari nama yang ditulis
  const sp = cariAtauBuatSupplier(b.kontakId, b.nama);
  if (!sp) return res.status(400).json({ error: 'Nama gudang / supplier wajib diisi' });
  const o = { id: uid(), t: Date.now(), nama: sp.nama, kontakId: sp.id, catatan: String(b.catatan || '').trim().slice(0, 150), lines, status: 'baru', gudang: true };
  T().orders.push(o); save(); res.json(o);
});

// Barang dari gudang sudah datang -> stok bertambah
app.post('/api/orders/:id/done', (req, res) => {
  const o = T().orders.find(x => x.id === req.params.id);
  if (!o) return res.status(404).json({ error: 'Pesanan tidak ada' });
  if (!o.gudang) return res.status(400).json({ error: 'Ini pesanan format lama (pelanggan). Hapus saja.' });
  if (o.status === 'selesai') return res.status(400).json({ error: 'Sudah ditandai datang' });
  for (const l of o.lines) {
    if (!T().items.find(i => i.id === l.itemId)) return res.status(400).json({ error: l.nama + ' sudah dihapus dari stok' });
  }
  // Pembayaran ke supplier: lunas (default, sama seperti versi lama) atau utang/tempo (boleh dengan uang muka)
  const b = req.body || {}, perkiraan = Math.round(o.lines.reduce((a, l) => a + (l.harga || 0) * l.qty, 0));
  const total = b.total == null || b.total === '' ? perkiraan : Math.round(+b.total);
  if (!(total >= 0) || total > 1e11) return res.status(400).json({ error: 'Total belanja tidak valid' });
  let cara = b.bayar === 'utang' ? 'utang' : 'lunas', dibayar = cara === 'lunas' ? total : Math.max(0, Math.round(+b.dibayar || 0));
  if (cara === 'utang' && dibayar > total) return res.status(400).json({ error: 'Uang muka tidak bisa lebih dari total belanja' });
  if (cara === 'utang' && !(total > 0)) return res.status(400).json({ error: 'Isi total belanja dulu supaya utangnya tercatat' });
  if (cara === 'utang' && dibayar === total) cara = 'lunas';
  const tempo = tglValid(b.jatuhTempo);
  let sp = null;
  if (cara === 'utang') { sp = cariAtauBuatSupplier(o.kontakId, o.nama); if (!sp) return res.status(400).json({ error: 'Supplier pesanan ini tidak ditemukan' }); }
  const sn = snap();
  try { for (const l of o.lines) applyMove('in', T().items.find(i => i.id === l.itemId), l.unit || 'satuan', l.qty); }
  catch (e) { restore(sn); return res.status(400).json({ error: e.message }); }
  o.status = 'selesai'; o.tglDatang = Date.now(); o.totalBeli = total; o.dibayar = dibayar; o.bayar = cara;
  if (sp) {
    o.kontakId = sp.id;
    T().utangDagang.push({ id: uid(), t: o.tglDatang, kontakId: sp.id, jenis: 'utang', jumlah: total - dibayar, orderId: o.id, ket: 'Pesanan tgl ' + tglWib(o.t).split('-').reverse().join('/') + (dibayar ? ' · total Rp ' + total + ', DP Rp ' + dibayar : ''), ...(tempo ? { jatuhTempo: tempo } : {}), oleh: req.user.nama });
  }
  catatStok(req, res, 'Barang masuk', 'Pesanan dari ' + o.nama + ' datang · Rp ' + total + ' · ' + (cara === 'lunas' ? 'lunas' : 'utang Rp ' + (total - dibayar) + (tempo ? ' jatuh tempo ' + tempo : '')) + ' · ' + rincian(o.lines));
  save(); res.json(o);
});

app.delete('/api/orders/:id', (req, res) => {
  const o = T().orders.find(x => x.id === req.params.id);
  if (!o) return res.status(404).json({ error: 'Pesanan tidak ada' });
  T().orders = T().orders.filter(x => x.id !== o.id);
  audit(T(), 'Pesanan dihapus', o.nama + ' (' + (o.status === 'selesai' ? 'sudah datang' : 'belum datang') + ') · ' + o.lines.map(l => l.qty + ' ' + l.nama).join(', '), req.user ? req.user.nama : ''); res.locals.sudahDicatat = true;
  save(); res.json({ ok: true });
});

app.get('/api/tx', (req, res) => {
  const n = Math.min(+(req.query && req.query.n) || 30, 500);
  res.json(T().tx.slice(-n).reverse());
});
app.get('/api/kontak', (req, res) => {
  const j = req.query && req.query.jenis;
  res.json(T().kontak.filter(k => !j || k.jenis === j));
});
app.post('/api/kontak', (req, res) => {
  const b = req.body;
  if (!String(b.nama || '').trim()) return res.status(400).json({ error: 'Nama wajib diisi' });
  const k = { id: uid(), jenis: b.jenis === 'supplier' ? 'supplier' : 'pelanggan', nama: String(b.nama).trim(), hp: String(b.hp || '').trim(), catatan: String(b.catatan || '').trim() };
  T().kontak.push(k); save(); res.json(k);
});
// Ubah nama / no. HP / catatan kontak
app.put('/api/kontak/:id', (req, res) => {
  const k = T().kontak.find(x => x.id === req.params.id);
  if (!k) return res.status(404).json({ error: 'Kontak tidak ada' });
  const b = req.body || {}, nama = String(b.nama ?? k.nama).trim().slice(0, 60);
  if (!nama) return res.status(400).json({ error: 'Nama wajib diisi' });
  if (T().kontak.some(x => x.id !== k.id && x.jenis === k.jenis && x.nama.toLowerCase() === nama.toLowerCase())) return res.status(400).json({ error: 'Nama itu sudah ada di daftar ' + k.jenis });
  k.nama = nama; k.hp = String(b.hp ?? k.hp ?? '').trim().slice(0, 30); k.catatan = String(b.catatan ?? k.catatan ?? '').trim().slice(0, 150);
  audit(T(), 'Ubah kontak', k.nama + ' (' + k.jenis + ')', req.user.nama); res.locals.sudahDicatat = true;
  save(); res.json(k);
});
app.delete('/api/kontak/:id', (req, res) => {
  const k = T().kontak.find(x => x.id === req.params.id);
  if (!k) return res.status(404).json({ error: 'Kontak tidak ada' });
  if (k.jenis === 'pelanggan' && saldoKasbon(k.id) > 0) return res.status(400).json({ error: k.nama + ' masih punya kasbon. Lunasi dulu sebelum dihapus.' });
  if (k.jenis === 'supplier' && saldoUtang(k.id) > 0) return res.status(400).json({ error: 'Masih ada utang ke ' + k.nama + '. Lunasi dulu sebelum dihapus.' });
  T().kontak = T().kontak.filter(x => x.id !== k.id);
  audit(T(), 'Hapus kontak', k.nama + ' (' + k.jenis + ')', req.user ? req.user.nama : ''); res.locals.sudahDicatat = true;
  save(); res.json({ ok: true });
});

app.get('/api/profil', (req, res) => res.json(T().profil));
app.put('/api/profil', (req, res) => {
  const b = req.body || {}, t = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
  const foto = typeof b.foto === 'string' && b.foto.startsWith('data:image/') && b.foto.length < 200000 ? b.foto : '';
  const qris = typeof b.qris === 'string' && b.qris.startsWith('data:image/') && b.qris.length < 400000 ? b.qris : '';
  T().profil = { pemilik: t(b.pemilik, 80), warung: t(b.warung, 80), hp: t(b.hp, 30), alamat: t(b.alamat, 200), foto,
    bank: t(b.bank, 40), rekening: t(b.rekening, 30).replace(/[^0-9 \-]/g, ''), atasNama: t(b.atasNama, 80), qris };
  save(); res.json(T().profil);
});

const OFFH = (+process.env.TZ_OFFSET_HOURS || 7) * 36e5;
const lim = req => Math.min(+(req.query && req.query.n) || 50, 500);
app.get('/api/sales', (req, res) => res.json(T().sales.slice(-lim(req)).reverse()));
app.get('/api/audit', (req, res) => res.json(T().audit.slice(-Math.min(+(req.query && req.query.n) || 100, 10000)).reverse()));
app.get('/api/kategori', (req, res) => res.json(T().kategori));
app.post('/api/kategori', (req, res) => {
  const n = String((req.body || {}).nama || '').trim().slice(0, 50);
  if (!n) return res.status(400).json({ error: 'Nama kategori wajib diisi' });
  if (T().kategori.some(k => k.nama.toLowerCase() === n.toLowerCase())) return res.status(400).json({ error: 'Kategori itu sudah ada' });
  const k = { id: uid(), nama: n }; T().kategori.push(k); save(); res.json(k);
});
app.put('/api/kategori/:id', (req, res) => {
  const k = T().kategori.find(x => x.id === req.params.id);
  if (!k) return res.status(404).json({ error: 'Kategori tidak ditemukan' });
  if (Array.isArray((req.body || {}).merek) && req.body.nama == null) {
    const seen = new Set(); k.merek = req.body.merek.map(m => String(m).trim().slice(0, 60)).filter(m => m && !seen.has(m.toLowerCase()) && seen.add(m.toLowerCase())).slice(0, 300);
    audit(T(), 'Ubah merek kategori', k.nama + ' (' + k.merek.length + ' merek)', req.user ? req.user.nama : ''); res.locals.sudahDicatat = true;
    save(); return res.json(k);
  }
  const n = String((req.body || {}).nama || '').trim().slice(0, 50);
  if (!n) return res.status(400).json({ error: 'Nama kategori wajib diisi' });
  if (T().kategori.some(x => x.id !== k.id && x.nama.toLowerCase() === n.toLowerCase())) return res.status(400).json({ error: 'Kategori itu sudah ada' });
  const lama = k.nama, jml = T().items.filter(i => i.kategori === lama).length;
  T().items.forEach(i => { if (i.kategori === lama) i.kategori = n; });
  k.nama = n;
  audit(T(), 'Ubah kategori', lama + ' → ' + n + ' (' + jml + ' barang ikut pindah)', req.user ? req.user.nama : ''); res.locals.sudahDicatat = true;
  save(); res.json(k);
});
app.delete('/api/kategori/:id', (req, res) => {
  const k = T().kategori.find(x => x.id === req.params.id);
  if (!k) return res.status(404).json({ error: 'Kategori tidak ditemukan' });
  const jml = T().items.filter(i => i.kategori === k.nama).length;
  T().items.forEach(i => { if (i.kategori === k.nama) i.kategori = ''; });
  T().kategori = T().kategori.filter(x => x.id !== req.params.id);
  audit(T(), 'Hapus kategori', k.nama + (jml ? ' (' + jml + ' barang jadi tanpa kategori)' : ''), req.user ? req.user.nama : ''); res.locals.sudahDicatat = true;
  save(); res.json({ ok: true });
});
app.get('/api/pengeluaran', (req, res) => res.json(T().expenses.slice(-100).reverse()));
app.post('/api/pengeluaran', (req, res) => {
  const b = req.body || {}, jumlah = +b.jumlah, ket = String(b.keterangan || '').trim().slice(0, 100);
  if (!ket) return res.status(400).json({ error: 'Keterangan wajib diisi' });
  if (!(jumlah > 0)) return res.status(400).json({ error: 'Jumlah harus lebih dari 0' });
  const e = { id: uid(), t: Date.now(), keterangan: ket, jumlah, kategori: String(b.kategori || '').trim().slice(0, 40) };
  T().expenses.push(e); save(); res.json(e);
});
app.delete('/api/pengeluaran/:id', (req, res) => {
  const e = T().expenses.find(x => x.id === req.params.id);
  if (!e) return res.status(404).json({ error: 'Pengeluaran tidak ada' });
  T().expenses = T().expenses.filter(x => x.id !== e.id);
  audit(T(), 'Hapus pengeluaran', e.keterangan + ' · Rp ' + e.jumlah + ' · tgl ' + tglWib(e.t), req.user ? req.user.nama : ''); res.locals.sudahDicatat = true;
  save(); res.json({ ok: true });
});
// Arus kas bulan ini (WIB): pemasukan dari penjualan, pengeluaran toko, dan pembelian ke gudang
app.get('/api/kas', (req, res) => {
  const d = new Date(Date.now() + OFFH), mulai = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) - OFFH;
  const sm = T().sales.filter(x => x.t >= mulai && !x.batal), sum = (a, f) => a.reduce((t, x) => t + f(x), 0);
  const masukTunai = sum(sm.filter(x => x.bayar === 'tunai'), x => x.total), masukQris = sum(sm.filter(x => x.bayar === 'qris'), x => x.total);
  const masukKasbon = sum(T().kasbon.filter(k => k.jenis === 'bayar' && !k.batal && k.t >= mulai), k => k.jumlah), kasbonBaru = sum(sm.filter(x => x.bayar === 'kasbon'), x => x.total);
  const keluarPengeluaran = sum(T().expenses.filter(x => x.t >= mulai), x => x.jumlah);
  // Pembelian ke gudang: yang dibayar saat barang datang (lunas / uang muka). Yang diutang baru dihitung keluar saat dibayar ke supplier.
  const keluarPembelian = sum(T().orders.filter(o => o.status === 'selesai' && (o.tglDatang || 0) >= mulai), o => o.dibayar != null ? o.dibayar : sum(o.lines, l => (l.harga || 0) * l.qty));
  const keluarBayarSupplier = sum(T().utangDagang.filter(k => k.jenis === 'bayar' && !k.batal && k.t >= mulai), k => k.jumlah);
  const utangSupplier = T().kontak.filter(k => k.jenis === 'supplier').reduce((a, k) => a + Math.max(0, saldoUtang(k.id)), 0);
  res.json({ masukTunai, masukQris, masukKasbon, kasbonBaru, keluarPengeluaran, keluarPembelian, keluarBayarSupplier, utangSupplier, bersih: masukTunai + masukQris + masukKasbon - keluarPengeluaran - keluarPembelian - keluarBayarSupplier });
});

// ---- Laporan per minggu / bulan (harian) atau per tahun (bulanan), zona waktu WIB ----
const BLN_PANJANG = ['Januari','Februari','Maret','April','Mei','Juni','Juli','Agustus','September','Oktober','November','Desember'];
const HARI_PENDEK = ['Min','Sen','Sel','Rab','Kam','Jum','Sab'];
app.get('/api/laporan', (req, res) => {
  const q = req.query || {}, mode = ['tahun', 'minggu', 'rentang'].includes(q.mode) ? q.mode : 'bulan';
  const y = Math.min(Math.max(parseInt(q.tahun) || new Date().getUTCFullYear(), 2000), 2100), m = Math.min(Math.max(parseInt(q.bulan) || 1, 1), 12);
  const p2 = n => String(n).padStart(2, '0'), tglUtc = ms => new Date(ms).toISOString().slice(0, 10);
  let mulai, akhir, judul;
  const rows = [], idx = {};
  let perBulan = mode === 'tahun';
  const baris = (k, label) => { const r = { key: k, label, omzet: 0, untung: 0, transaksi: 0, terjual: 0 }; rows.push(r); idx[k] = r; };
  if (mode === 'minggu') {
    // Minggu Senin–Minggu. Tanggal mulai dari ?mulai=YYYY-MM-DD (dibulatkan ke Senin), kalau kosong minggu ini.
    const tg = tglValid(q.mulai) || tglWib(), d0 = Date.UTC(+tg.slice(0, 4), +tg.slice(5, 7) - 1, +tg.slice(8, 10)), senin = d0 - ((new Date(d0).getUTCDay() + 6) % 7) * 864e5;
    mulai = senin - OFFH; akhir = mulai + 7 * 864e5;
    for (let i = 0; i < 7; i++) { const d = new Date(senin + i * 864e5); baris(tglUtc(d.getTime()), HARI_PENDEK[d.getUTCDay()] + ' ' + d.getUTCDate()); }
    const fmt = ms => { const d = new Date(ms); return d.getUTCDate() + ' ' + BLN_PANJANG[d.getUTCMonth()].slice(0, 3) + ' ' + d.getUTCFullYear(); };
    judul = 'Minggu ' + fmt(senin) + ' – ' + fmt(senin + 6 * 864e5);
  } else if (mode === 'rentang') {
    // Rentang bebas: ?dari=YYYY-MM-DD&sampai=YYYY-MM-DD (maks. 5 tahun). Sampai 2 bulan dirinci per hari, lebih dari itu per bulan.
    let dari = tglValid(q.dari), sampai = tglValid(q.sampai) || tglWib();
    if (!dari) return res.status(400).json({ error: 'Pilih tanggal mulai dulu' });
    if (dari > sampai) [dari, sampai] = [sampai, dari];
    const ms = x => Date.UTC(+x.slice(0, 4), +x.slice(5, 7) - 1, +x.slice(8, 10)), d0 = ms(dari), d1 = ms(sampai);
    if (d1 - d0 > 5 * 366 * 864e5) return res.status(400).json({ error: 'Rentang paling panjang 5 tahun' });
    mulai = d0 - OFFH; akhir = d1 + 864e5 - OFFH;
    const fmt = ms => { const d = new Date(ms); return d.getUTCDate() + ' ' + BLN_PANJANG[d.getUTCMonth()].slice(0, 3) + ' ' + d.getUTCFullYear(); };
    judul = fmt(d0) + ' – ' + fmt(d1);
    perBulan = d1 - d0 > 62 * 864e5;
    if (perBulan) for (let a = new Date(d0); a.getTime() <= d1; a = new Date(Date.UTC(a.getUTCFullYear(), a.getUTCMonth() + 1, 1))) baris(a.getUTCFullYear() + '-' + p2(a.getUTCMonth() + 1), BLN_PANJANG[a.getUTCMonth()].slice(0, 3) + ' ' + String(a.getUTCFullYear()).slice(2));
    else for (let a = d0; a <= d1; a += 864e5) { const d = new Date(a); baris(tglUtc(a), d.getUTCDate() + ' ' + BLN_PANJANG[d.getUTCMonth()].slice(0, 3)); }
    q.dari = dari; q.sampai = sampai;
  } else if (mode === 'tahun') {
    mulai = Date.UTC(y, 0, 1) - OFFH; akhir = Date.UTC(y + 1, 0, 1) - OFFH; judul = 'Tahun ' + y;
    for (let i = 1; i <= 12; i++) baris(y + '-' + p2(i), BLN_PANJANG[i - 1].slice(0, 3));
  } else {
    mulai = Date.UTC(y, m - 1, 1) - OFFH; akhir = Date.UTC(y, m, 1) - OFFH; judul = BLN_PANJANG[m - 1] + ' ' + y;
    const jml = new Date(Date.UTC(y, m, 0)).getUTCDate();
    for (let i = 1; i <= jml; i++) baris(y + '-' + p2(m) + '-' + p2(i), String(i));
  }
  const dalam = t => t >= mulai && t < akhir, kunci = t => new Date(t + OFFH).toISOString().slice(0, perBulan ? 7 : 10);
  const total = { omzet: 0, untung: 0, transaksi: 0, terjual: 0, tunai: 0, qris: 0, kasbon: 0, pelunasan: 0, pengeluaran: 0, diskon: 0, dibuang: 0, tanpaModal: 0 };
  const laris = {}, perKat = {}, katItem = new Map(T().items.map(i => [i.id, i.kategori || '']));
  for (const t of T().tx) {
    if (t.batal || !dalam(t.t)) continue;
    if (t.type === 'buang') { total.dibuang += (+t.beli || 0) * t.qty; continue; }
    if (t.type !== 'out') continue;
    const r = idx[kunci(t.t)], o = t.jual * t.qty, u = (t.jual - t.beli) * t.qty;
    if (r) { r.omzet += o; r.untung += u; r.terjual += t.qty; }
    total.omzet += o; total.untung += u; total.terjual += t.qty; if (!(+t.beli > 0)) total.tanpaModal++;
    const L = laris[t.itemId || t.nama] || (laris[t.itemId || t.nama] = { nama: t.nama, qty: 0, omzet: 0, untung: 0 });
    L.qty += t.qty; L.omzet += o; L.untung += u; L.nama = t.nama;
    const kn = katItem.has(t.itemId) ? (katItem.get(t.itemId) || 'Tanpa kategori') : 'Barang sudah dihapus';
    const K = perKat[kn] || (perKat[kn] = { nama: kn, qty: 0, omzet: 0, untung: 0 }); K.qty += t.qty; K.omzet += o; K.untung += u;
  }
  for (const s of T().sales) { if (s.batal || !dalam(s.t)) continue; const r = idx[kunci(s.t)]; if (r) r.transaksi++; total.transaksi++; total[['qris', 'kasbon'].includes(s.bayar) ? s.bayar : 'tunai'] += s.total; total.diskon += +s.diskon || 0; }
  for (const k of T().kasbon) if (k.jenis === 'bayar' && !k.batal && dalam(k.t)) total.pelunasan += k.jumlah;
  const pengKat = {};
  for (const e of T().expenses) if (dalam(e.t)) { total.pengeluaran += e.jumlah; const kn = e.kategori || 'Lain-lain'; pengKat[kn] = (pengKat[kn] || 0) + e.jumlah; }
  const bulat = o => { for (const k of ['omzet', 'untung']) o[k] = Math.round(o[k]); o.qty != null && (o.qty = Math.round(o.qty * 100) / 100); return o; };
  rows.forEach(bulat); bulat(total); rows.forEach(r => r.terjual = Math.round(r.terjual * 100) / 100); total.terjual = Math.round(total.terjual * 100) / 100; total.dibuang = Math.round(total.dibuang);
  // Laba rugi: penjualan − modal barang terjual = laba kotor; − pengeluaran toko − barang dibuang = laba bersih
  const labaRugi = { penjualanKotor: total.omzet + total.diskon, diskon: total.diskon, penjualan: total.omzet, modal: total.omzet - total.untung, labaKotor: total.untung,
    pengeluaran: Object.entries(pengKat).sort((a, b) => b[1] - a[1]).map(([nama, jumlah]) => ({ nama, jumlah })), totalPengeluaran: total.pengeluaran, dibuang: total.dibuang,
    labaBersih: total.untung - total.pengeluaran - total.dibuang };
  const L = Object.values(laris).map(bulat);
  res.json({ mode, tahun: y, bulan: m, mulai: tglUtc(mulai + OFFH), ...(mode === 'rentang' ? { dari: q.dari, sampai: q.sampai, perBulan } : {}), judul, rows, total, labaRugi,
    terlaris: L.slice().sort((a, b) => b.qty - a.qty || b.omzet - a.omzet).slice(0, 10),
    palingUntung: L.slice().sort((a, b) => b.untung - a.untung).slice(0, 10),
    perKategori: Object.values(perKat).map(bulat).sort((a, b) => b.omzet - a.omzet) });
});

// ---- Kasbon (hutang pelanggan) ----
// Catatan per pelanggan: 'hutang' (dari penjualan kasbon / catatan manual) dan 'bayar' (pelunasan / cicilan). Saldo = hutang - bayar.
const saldoKasbon = id => T().kasbon.filter(k => k.kontakId === id && !k.batal).reduce((a, k) => a + (k.jenis === 'bayar' ? -k.jumlah : k.jumlah), 0);
const pelanggan = id => T().kontak.find(k => k.jenis === 'pelanggan' && k.id === id);
app.get('/api/kasbon', (req, res) => {
  const daftar = T().kontak.filter(k => k.jenis === 'pelanggan').map(k => {
    const e = T().kasbon.filter(x => x.kontakId === k.id && !x.batal);
    return { id: k.id, nama: k.nama, hp: k.hp, saldo: saldoKasbon(k.id), terakhir: e.length ? e[e.length - 1].t : 0 };
  }).sort((a, b) => b.saldo - a.saldo || b.terakhir - a.terakhir);
  res.json({ pelanggan: daftar, total: daftar.reduce((a, p) => a + Math.max(0, p.saldo), 0) });
});
app.get('/api/kasbon/:id', (req, res) => {
  const p = pelanggan(req.params.id); if (!p) return res.status(404).json({ error: 'Pelanggan tidak ada' });
  res.json({ pelanggan: { id: p.id, nama: p.nama, hp: p.hp }, saldo: saldoKasbon(p.id), riwayat: T().kasbon.filter(k => k.kontakId === p.id).slice(-300).reverse() });
});
function catatKasbon(req, res, jenis) {
  const p = pelanggan(req.params.id); if (!p) return res.status(404).json({ error: 'Pelanggan tidak ada' });
  const b = req.body || {}, jumlah = Math.round(+b.jumlah), ket = String(b.ket || '').trim().slice(0, 100);
  if (!(jumlah > 0) || jumlah > 1e10) return res.status(400).json({ error: 'Jumlah harus lebih dari 0' });
  const saldo = saldoKasbon(p.id);
  if (jenis === 'bayar' && jumlah > saldo) return res.status(400).json({ error: 'Pembayaran lebih besar dari sisa kasbon (' + saldo + ')' });
  const via = jenis === 'bayar' && b.via === 'qris' ? 'qris' : 'tunai';
  T().kasbon.push({ id: uid(), t: Date.now(), kontakId: p.id, jenis, jumlah, ...(jenis === 'bayar' ? { via } : {}), ket, oleh: req.user.nama });
  audit(T(), jenis === 'bayar' ? 'Kasbon dibayar' : 'Kasbon dicatat manual', p.nama + ' · Rp ' + jumlah + (jenis === 'bayar' ? ' (' + via + ')' : '') + (ket ? ' · ' + ket : '') + ' · sisa Rp ' + saldoKasbon(p.id), req.user.nama); res.locals.sudahDicatat = true;
  save(); res.json({ ok: true, saldo: saldoKasbon(p.id) });
}
app.post('/api/kasbon/:id/bayar', (req, res) => catatKasbon(req, res, 'bayar'));
app.post('/api/kasbon/:id/hutang', (req, res) => catatKasbon(req, res, 'hutang'));
app.post('/api/kasbon/entri/:id/batal', (req, res) => {
  const e = T().kasbon.find(k => k.id === req.params.id); if (!e) return res.status(404).json({ error: 'Catatan tidak ada' });
  if (e.batal) return res.status(400).json({ error: 'Sudah dibatalkan' });
  if (e.saleId) return res.status(400).json({ error: 'Kasbon dari penjualan dibatalkan lewat menu Penjualan (supaya stok ikut kembali)' });
  e.batal = { t: Date.now(), oleh: req.user.nama };
  const p = pelanggan(e.kontakId);
  audit(T(), 'Catatan kasbon dibatalkan', (p ? p.nama : '-') + ' · ' + (e.jenis === 'bayar' ? 'pembayaran' : 'kasbon') + ' Rp ' + e.jumlah, req.user.nama); res.locals.sudahDicatat = true;
  save(); res.json({ ok: true });
});

// ---- Utang dagang (utang warung ke supplier) ----
// Ringkasan untuk Beranda: total utang, dan berapa supplier yang jatuh temponya lewat / 3 hari lagi
function ringkasUtangSupplier() {
  const h = tglWib(), batas = tglWib(Date.now() + 3 * 864e5);
  let total = 0, telat = 0, segera = 0;
  for (const k of T().kontak) if (k.jenis === 'supplier') { const sd = saldoUtang(k.id); if (sd <= 0) continue; total += sd; const tp = rincianUtang(k.id).tempo; if (tp && tp < h) telat++; else if (tp && tp <= batas) segera++; }
  return { total, telat, segera };
}
// Catatan per supplier: 'utang' (dari pesanan yang dibayar tempo / catatan manual) dan 'bayar' (pelunasan / cicilan). Saldo = utang - bayar.
const supplier = id => T().kontak.find(k => k.jenis === 'supplier' && k.id === id);
function cariAtauBuatSupplier(id, nama) {
  let sp = id && supplier(id);
  const nm = String(nama || '').trim().slice(0, 60);
  if (!sp && nm) sp = T().kontak.find(k => k.jenis === 'supplier' && k.nama.toLowerCase() === nm.toLowerCase());
  if (!sp && nm) { sp = { id: uid(), jenis: 'supplier', nama: nm, hp: '', catatan: '' }; T().kontak.push(sp); }
  return sp || null;
}
const saldoUtang = id => Math.round(T().utangDagang.filter(k => k.kontakId === id && !k.batal).reduce((a, k) => a + (k.jenis === 'bayar' ? -k.jumlah : k.jumlah), 0));
// Utang yang belum lunas, per catatan: pembayaran dipakai untuk melunasi utang paling lama dulu.
// Hasilnya dipakai untuk tahu jatuh tempo terdekat yang masih ada sisanya.
function rincianUtang(id) {
  const e = T().utangDagang.filter(k => k.kontakId === id && !k.batal);
  let bayar = e.filter(k => k.jenis === 'bayar').reduce((a, k) => a + k.jumlah, 0);
  const sisa = [];
  for (const u of e.filter(k => k.jenis === 'utang')) { const pakai = Math.min(bayar, u.jumlah); bayar -= pakai; if (u.jumlah - pakai > 0) sisa.push({ id: u.id, t: u.t, sisa: u.jumlah - pakai, jatuhTempo: u.jatuhTempo || '', ket: u.ket }); }
  const tempo = sisa.map(x => x.jatuhTempo).filter(Boolean).sort()[0] || '';
  return { sisa, tempo };
}
function ringkasSupplier(k) {
  const e = T().utangDagang.filter(x => x.kontakId === k.id && !x.batal), r = rincianUtang(k.id);
  return { id: k.id, nama: k.nama, hp: k.hp, catatan: k.catatan, saldo: saldoUtang(k.id), jatuhTempo: r.tempo, terakhir: e.length ? e[e.length - 1].t : 0,
    pesanan: T().orders.filter(o => o.kontakId === k.id).length };
}
app.get('/api/supplier', (req, res) => {
  const daftar = T().kontak.filter(k => k.jenis === 'supplier').map(ringkasSupplier)
    .sort((a, b) => (b.saldo > 0) - (a.saldo > 0) || (a.jatuhTempo || '9') .localeCompare(b.jatuhTempo || '9') || b.saldo - a.saldo || a.nama.localeCompare(b.nama));
  res.json({ supplier: daftar, total: daftar.reduce((a, p) => a + Math.max(0, p.saldo), 0), hariIni: tglWib() });
});
app.get('/api/supplier/:id', (req, res) => {
  const k = supplier(req.params.id); if (!k) return res.status(404).json({ error: 'Supplier tidak ada' });
  res.json({ supplier: ringkasSupplier(k), belumLunas: rincianUtang(k.id).sisa, riwayat: T().utangDagang.filter(x => x.kontakId === k.id).slice(-300).reverse(),
    pesanan: T().orders.filter(o => o.kontakId === k.id || (!o.kontakId && String(o.nama || '').toLowerCase() === k.nama.toLowerCase())).slice(-30).reverse(), hariIni: tglWib() });
});
function catatUtang(req, res, jenis) {
  const k = supplier(req.params.id); if (!k) return res.status(404).json({ error: 'Supplier tidak ada' });
  const b = req.body || {}, jumlah = Math.round(+b.jumlah), ket = String(b.ket || '').trim().slice(0, 100);
  if (!(jumlah > 0) || jumlah > 1e11) return res.status(400).json({ error: 'Jumlah harus lebih dari 0' });
  const saldo = saldoUtang(k.id);
  if (jenis === 'bayar' && jumlah > saldo) return res.status(400).json({ error: 'Pembayaran lebih besar dari sisa utang (Rp ' + saldo.toLocaleString('id-ID') + ')' });
  const via = jenis === 'bayar' ? (b.via === 'transfer' ? 'transfer' : 'tunai') : '';
  const tempo = jenis === 'utang' ? tglValid(b.jatuhTempo) : '';
  T().utangDagang.push({ id: uid(), t: Date.now(), kontakId: k.id, jenis, jumlah, ...(via ? { via } : {}), ...(tempo ? { jatuhTempo: tempo } : {}), ket, oleh: req.user.nama });
  audit(T(), jenis === 'bayar' ? 'Bayar utang supplier' : 'Utang supplier dicatat', k.nama + ' · Rp ' + jumlah + (via ? ' (' + via + ')' : '') + (tempo ? ' · jatuh tempo ' + tempo : '') + (ket ? ' · ' + ket : '') + ' · sisa utang Rp ' + saldoUtang(k.id), req.user.nama); res.locals.sudahDicatat = true;
  save(); res.json({ ok: true, saldo: saldoUtang(k.id) });
}
app.post('/api/supplier/:id/bayar', (req, res) => catatUtang(req, res, 'bayar'));
app.post('/api/supplier/:id/utang', (req, res) => catatUtang(req, res, 'utang'));
app.post('/api/supplier/entri/:id/batal', (req, res) => {
  const e = T().utangDagang.find(k => k.id === req.params.id); if (!e) return res.status(404).json({ error: 'Catatan tidak ada' });
  if (e.batal) return res.status(400).json({ error: 'Sudah dibatalkan' });
  if (e.jenis === 'utang' && saldoUtang(e.kontakId) - e.jumlah < 0) return res.status(400).json({ error: 'Utang ini sudah (sebagian) dibayar. Batalkan dulu pembayarannya.' });
  e.batal = { t: Date.now(), oleh: req.user.nama };
  const k = supplier(e.kontakId);
  audit(T(), 'Catatan utang supplier dibatalkan', (k ? k.nama : '-') + ' · ' + (e.jenis === 'bayar' ? 'pembayaran' : 'utang') + ' Rp ' + e.jumlah + (e.orderId ? ' (dari pesanan)' : ''), req.user.nama); res.locals.sudahDicatat = true;
  save(); res.json({ ok: true, saldo: saldoUtang(e.kontakId) });
});

// ---- Tutup kasir: cocokkan uang di laci dengan catatan aplikasi ----
// Periode = sejak tutup kasir terakhir (atau awal hari ini kalau belum pernah). Uang yang seharusnya ada di laci =
// modal awal + penjualan tunai + kasbon dibayar tunai − pengeluaran toko (dianggap diambil dari laci).
function hitungLaci() {
  const t = T(), akhir = t.tutupKasir[t.tutupKasir.length - 1];
  const OFF = (+process.env.TZ_OFFSET_HOURS || 7) * 36e5, awalHari = Math.floor((Date.now() + OFF) / 864e5) * 864e5 - OFF;
  const sejak = akhir ? akhir.t : awalHari, modalAwal = akhir ? (akhir.modalBesok || 0) : 0;
  // Penjualan offline yang baru terkirim dihitung saat masuk ke server (bukan jam jualnya), supaya tidak terlewat dari hitungan laci
  const sl = t.sales.filter(x => (x.masuk || x.t) > sejak && !x.batal), sum = (a, f) => a.reduce((n, x) => n + f(x), 0);
  const tunai = sum(sl.filter(x => x.bayar === 'tunai'), x => x.total), qris = sum(sl.filter(x => x.bayar === 'qris'), x => x.total), kasbon = sum(sl.filter(x => x.bayar === 'kasbon'), x => x.total);
  const pelunasan = sum(t.kasbon.filter(k => k.jenis === 'bayar' && !k.batal && (k.via || 'tunai') === 'tunai' && k.t > sejak), k => k.jumlah);
  const pengeluaran = sum(t.expenses.filter(e => e.t > sejak), e => e.jumlah);
  return { sejak, modalAwal, transaksi: sl.length, tunai, qris, kasbon, pelunasan, pengeluaran, harusAda: modalAwal + tunai + pelunasan - pengeluaran };
}
app.get('/api/tutup-kasir', (req, res) => res.json({ sekarang: hitungLaci(), riwayat: T().tutupKasir.slice(-30).reverse() }));
app.post('/api/tutup-kasir', (req, res) => {
  const b = req.body || {}, dihitung = Math.round(+b.dihitung), modalBesok = Math.max(0, Math.round(+b.modalBesok || 0));
  if (!(dihitung >= 0) || String(b.dihitung ?? '') === '') return res.status(400).json({ error: 'Isi jumlah uang yang dihitung di laci' });
  if (modalBesok > dihitung) return res.status(400).json({ error: 'Uang yang ditinggal di laci tidak bisa lebih dari uang yang dihitung' });
  const h = hitungLaci(), r = { id: uid(), t: Date.now(), ...h, dihitung, selisih: dihitung - h.harusAda, modalBesok, disetor: dihitung - modalBesok, catatan: String(b.catatan || '').trim().slice(0, 150), oleh: req.user.nama };
  T().tutupKasir.push(r); if (T().tutupKasir.length > 1000) T().tutupKasir.splice(0, T().tutupKasir.length - 1000);
  audit(T(), 'Tutup kasir', 'Seharusnya Rp ' + r.harusAda + ' · dihitung Rp ' + dihitung + ' · ' + (r.selisih === 0 ? 'pas' : (r.selisih > 0 ? 'lebih' : 'kurang') + ' Rp ' + Math.abs(r.selisih)) + ' · disetor Rp ' + r.disetor + (r.catatan ? ' · ' + r.catatan : ''), req.user.nama); res.locals.sudahDicatat = true;
  save(); res.json(r);
});

// ---- Stok opname: hitung stok fisik, samakan stok di aplikasi, catat selisihnya ----
app.get('/api/opname', (req, res) => res.json(T().opname.slice(-30).reverse()));
app.post('/api/opname', (req, res) => {
  const b = req.body || {}, baris = [];
  for (const l of daftarObj(b.lines)) {
    const it = T().items.find(i => i.id === l.itemId), fisik = +l.fisik;
    if (!it || String(l.fisik ?? '') === '' || !(fisik >= 0)) continue;
    const selisih = Math.round((fisik - (+it.stok || 0)) * 100) / 100;
    baris.push({ itemId: it.id, nama: it.nama, satuan: it.satuan, sistem: +it.stok || 0, fisik, selisih, nilai: Math.round(selisih * (+it.beli || 0)) });
    it.stok = fisik;
  }
  if (!baris.length) return res.status(400).json({ error: 'Belum ada stok fisik yang diisi' });
  const o = { id: uid(), t: Date.now(), oleh: req.user.nama, catatan: String(b.catatan || '').trim().slice(0, 150), lines: baris, nilai: baris.reduce((a, l) => a + l.nilai, 0) };
  T().opname.push(o); if (T().opname.length > 300) T().opname.splice(0, T().opname.length - 300);
  const beda = baris.filter(l => l.selisih);
  audit(T(), 'Stok opname', baris.length + ' barang dicek, ' + beda.length + ' beda' + (beda.length ? ' · selisih modal Rp ' + o.nilai + ' · ' + beda.slice(0, 15).map(l => l.nama + ' ' + (l.selisih > 0 ? '+' : '') + l.selisih).join(', ') : ''), req.user.nama); res.locals.sudahDicatat = true;
  save(); res.json(o);
});

// ---- Notifikasi pembayaran QRIS (penerima webhook) ----
function tokenIntegrasi() { if (!T().integrasi.token) { T().integrasi.token = crypto.randomBytes(24).toString('hex'); save(); } return T().integrasi.token; }
// Token notifikasi unik per warung, jadi dari token itu kita tahu pembayaran masuk ke warung mana
const tokoDariToken = tok => tok && Object.values(root.toko).find(t => t.integrasi.token && crypto.timingSafeEqual(Buffer.from(sha(tok), 'hex'), Buffer.from(sha(t.integrasi.token), 'hex')));
function catatQris(nominal, pengirim, ref, simulasi) {
  const p = { id: uid(), t: Date.now(), nominal, pengirim, ref, matched: false, simulasi: !!simulasi };
  T().qris.push(p); if (T().qris.length > 1000) T().qris.splice(0, T().qris.length - 1000); save(); return p;
}
app.get('/api/integrasi', (req, res) => res.json({ token: tokenIntegrasi() }));
app.post('/api/integrasi/token', (req, res) => { T().integrasi.token = crypto.randomBytes(24).toString('hex'); save(); res.json({ token: T().integrasi.token }); });
app.get('/api/qris', (req, res) => res.json(T().qris.slice(-lim(req)).reverse()));
app.post('/api/qris/simulasi', (req, res) => res.json({ ok: true, id: catatQris(10000, 'Tes (simulasi)', '', true).id }));
// Hapus notifikasi tes (simulasi). Pembayaran QRIS asli tidak ikut terhapus.
app.delete('/api/qris/simulasi', (req, res) => { const n = T().qris.length; T().qris = T().qris.filter(x => !x.simulasi); save(); res.json({ ok: true, dihapus: n - T().qris.length }); });
app.post('/api/webhook/qris', (req, res) => {
  const b = req.body || {}, q = req.query || {}, tok = String(req.get('x-webhook-token') || q.token || b.token || '');
  const toko = tokoDariToken(tok);
  if (!toko) return res.status(403).json({ error: 'Token salah' });
  req.t = toko;
  als.run(toko, () => {
  const raw = b.nominal ?? b.amount ?? b.jumlah, nominal = Math.round(Number(String(raw ?? '').replace(/,/g, '')));
  if (!(nominal > 0) || nominal > 1e9) return res.status(400).json({ error: 'nominal harus angka lebih dari 0, contoh 10000' });
  const ref = String(b.ref || b.reference || b.id || '').slice(0, 80);
  if (ref && T().qris.some(x => x.ref === ref)) return res.json({ ok: true, duplikat: true });
  const p = catatQris(nominal, String(b.pengirim || b.name || b.sender || '').slice(0, 60), ref, false);
  res.json({ ok: true, id: p.id, total: nominal, bayar: 'qris' });
  });
});

// ---- Pulihkan data warung: dari cadangan otomatis harian di server, atau dari file cadangan yang pernah diunduh ----
const KUNCI_PULIH = () => TENANT.filter(k => !['integrasi', 'pendaftaran'].includes(k));
app.get('/api/cadangan', (req, res) => res.json({ tanggal: daftarCadangan() }));
app.post('/api/pulihkan', (req, res) => {
  const b = req.body || {};
  let src, asal;
  if (b.tanggal) {
    const tgl = String(b.tanggal);
    if (!daftarCadangan().includes(tgl)) return res.status(404).json({ error: 'Cadangan tanggal itu tidak ada' });
    try { src = (bacaDb(path.join(CADANGAN_DIR, 'db-' + tgl + '.json')).toko || {})[req.user.tokoId]; } catch (e) { return res.status(500).json({ error: 'File cadangan rusak: ' + e.message }); }
    if (!src) return res.status(404).json({ error: 'Warung ini belum ada di cadangan tanggal itu' });
    asal = 'cadangan otomatis ' + tgl;
  } else {
    src = b.data; asal = 'file cadangan';
    if (!src || typeof src !== 'object' || !Array.isArray(src.items)) return res.status(400).json({ error: 'File ini bukan file cadangan Dagangku Laris (tidak ada daftar barang)' });
  }
  for (const k of KUNCI_PULIH()) if (k in src && k !== 'profil' && !Array.isArray(src[k])) return res.status(400).json({ error: 'File cadangan tidak lengkap/rusak (' + k + ')' });
  const t = T();
  // Simpan dulu data sekarang, supaya pemulihan bisa dibatalkan kalau salah pilih
  try {
    fs.mkdirSync(CADANGAN_DIR, { recursive: true });
    const sekarang = {}; for (const k of KUNCI_PULIH()) sekarang[k] = t[k];
    fs.writeFileSync(path.join(CADANGAN_DIR, 'sebelum-pulih-' + req.user.tokoId + '-' + Date.now() + '.json'), JSON.stringify(sekarang));
  } catch (e) { return res.status(500).json({ error: 'Gagal menyimpan data sekarang sebelum dipulihkan: ' + e.message }); }
  // Data yang tidak ada di file cadangan lama (mis. kasbon sebelum fiturnya ada) dikosongkan, supaya tidak tercampur dengan data sekarang
  for (const k of KUNCI_PULIH()) { if (k in src) t[k] = src[k]; else if (k !== 'profil') t[k] = []; }
  rapikanToko(t);
  audit(t, 'Data dipulihkan', 'Dari ' + asal + ' · ' + t.items.length + ' barang, ' + t.sales.length + ' penjualan', req.user.nama); res.locals.sudahDicatat = true;
  save(); res.json({ ok: true, barang: t.items.length, penjualan: t.sales.length });
});
// ---- Hapus semua transaksi (khusus admin aplikasi), mis. untuk membersihkan transaksi percobaan ----
// Penjualan, kasbon, dan tutup kasir dihapus; stok dari penjualan yang belum dibatalkan dikembalikan.
// Barang, kategori, pengguna, pengeluaran, barang masuk, dan Riwayat Aktivitas tetap. Data sebelumnya disimpan dulu di server.
app.post('/api/hapus-transaksi', (req, res) => {
  if (!adminAplikasi(req.user)) return res.status(403).json({ error: 'Hanya admin aplikasi yang bisa menghapus semua transaksi' });
  if (String((req.body || {}).konfirmasi || '').trim().toUpperCase() !== 'HAPUS') return res.status(400).json({ error: 'Ketik HAPUS untuk konfirmasi' });
  const tokoId = (req.body || {}).tokoId || req.user.tokoId, t = root.toko[tokoId];
  if (!t) return res.status(404).json({ error: 'Warung tidak ditemukan' });
  try {
    fs.mkdirSync(CADANGAN_DIR, { recursive: true });
    const sekarang = {}; for (const k of KUNCI_PULIH()) sekarang[k] = t[k];
    fs.writeFileSync(path.join(CADANGAN_DIR, 'sebelum-hapus-transaksi-' + tokoId + '-' + Date.now() + '.json'), JSON.stringify(sekarang));
  } catch (e) { return res.status(500).json({ error: 'Gagal menyimpan cadangan dulu, tidak ada yang dihapus: ' + e.message }); }
  let kembali = 0;
  for (const x of t.tx) if (x.type === 'out' && !x.batal) { const it = t.items.find(i => i.id === x.itemId); if (it) { it.stok = (+it.stok || 0) + x.qty; rapiStok(it); kembali++; } }
  const jual = t.sales.length, omzet = t.sales.filter(s => !s.batal).reduce((a, s) => a + s.total, 0);
  t.tx = t.tx.filter(x => x.type !== 'out');
  t.sales = []; t.kasbon = []; t.tutupKasir = []; t.masukKunci = [];
  for (const q of t.qris) { q.matched = false; delete q.saleId; }
  audit(t, 'Semua transaksi dihapus', jual + ' penjualan (Rp ' + omzet + '), kasbon & tutup kasir dikosongkan, stok dikembalikan (' + kembali + ' catatan)', req.user.nama); res.locals.sudahDicatat = true;
  save(); res.json({ ok: true, penjualan: jual, omzet });
});
// ---- Data semua warung & pengguna (khusus admin aplikasi). Password tidak pernah dikirim. ----
app.get('/api/admin-aplikasi', (req, res) => {
  if (!adminAplikasi(req.user)) return res.status(403).json({ error: 'Hanya admin aplikasi' });
  const aktif = new Map(); for (const x of root.sessions) if (x.exp > Date.now()) aktif.set(x.uid, true);
  const warung = Object.entries(root.toko).map(([id, t]) => {
    const us = root.users.filter(u => u.tokoId === id);
    const sl = t.sales.filter(x => !x.batal), awalAudit = t.audit.length ? t.audit[0].t : 0;
    const terakhir = Math.max(0, ...t.audit.map(a => a.t).slice(-1), ...sl.map(x => x.masuk || x.t).slice(-1), ...us.map(u => u.masuk || 0));
    return { id, nama: t.profil.warung || '(tanpa nama)', pemilik: t.profil.pemilik || '', hp: t.profil.hp || '', alamat: t.profil.alamat || '',
      dibuat: t.dibuat || awalAudit || us.reduce((m, u) => u.dibuat && (!m || u.dibuat < m) ? u.dibuat : m, 0), terakhir,
      barang: t.items.length, penjualan: sl.length, omzet: sl.reduce((a, x) => a + x.total, 0),
      penjualan30: sl.filter(x => x.t > Date.now() - 30 * 864e5).length,
      pengguna: us.map(u => ({ id: u.id, nama: u.nama, role: u.role, dibuat: u.dibuat || 0, masuk: u.masuk || 0, jumlahMasuk: u.jumlahMasuk || 0, sedangMasuk: aktif.has(u.id), adminAplikasi: adminAplikasi(u) })) };
  }).sort((a, b) => b.terakhir - a.terakhir);
  res.json({ warung, totalWarung: warung.length, totalPengguna: root.users.length });
});
app.get('/api/backup', (req, res) => {
  res.setHeader('Content-Disposition', 'attachment; filename="warung-stok-cadangan.json"');
  // hanya data warung ini; sandi dan sesi tidak ikut dicadangkan
  res.json({ ...T(), users: userWarung(req).map(u => ({ id: u.id, nama: u.nama, role: u.role })) });
});

// Kesalahan tak terduga: jawab dengan JSON yang bisa dibaca aplikasi (bukan halaman HTML), dan server tetap jalan
app.use((err, req, res, next) => {
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Data/foto terlalu besar' });
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Data yang dikirim rusak' });
  console.error(req.method + ' ' + req.path + ': ' + (err.stack || err));
  res.status(500).json({ error: 'Terjadi kesalahan di server. Coba lagi.' });
});
app.use(express.static(path.join(__dirname, 'public')));
app.listen(process.env.PORT || 3000, () => console.log('Warung Stok jalan'));
