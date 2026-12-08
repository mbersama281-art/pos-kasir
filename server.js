const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const app = express();
app.use(express.json({ limit: '8mb' }));

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const PASS = process.env.APP_PASSWORD || '';
const MODEL = process.env.ANTHROPIC_MODEL || 'claude-haiku-5-5';
fs.mkdirSync(DATA_DIR, { recursive: true });

// Baca database. Kalau file ada tapi rusak, JANGAN mulai dari kosong (itu akan menimpa data):
// coba cadangan terakhir (db.json.bak); kalau itu juga rusak, hentikan server supaya data bisa diselamatkan.
function bacaDb(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }
let db = { items: [], tx: [] };
const BAK_FILE = DB_FILE + '.bak';
if (fs.existsSync(DB_FILE)) {
  try { db = bacaDb(DB_FILE); }
  catch (e) {
    const rusak = DB_FILE + '.rusak-' + Date.now();
    fs.copyFileSync(DB_FILE, rusak);
    console.error('db.json rusak (' + e.message + '), disalin ke ' + rusak);
    try { db = bacaDb(BAK_FILE); fs.copyFileSync(BAK_FILE, DB_FILE); console.error('Memakai cadangan ' + BAK_FILE); }
    catch (e2) { console.error('Cadangan juga tidak bisa dibaca. Server dihentikan supaya data tidak tertimpa.'); process.exit(1); }
  }
} else if (fs.existsSync(BAK_FILE)) {
  // Server mati di tengah penyimpanan sebelum db.json baru selesai: pakai cadangan
  try { db = bacaDb(BAK_FILE); fs.copyFileSync(BAK_FILE, DB_FILE); } catch (e) { console.error('db.json tidak ada dan cadangan rusak. Server dihentikan.'); process.exit(1); }
}
if (!Array.isArray(db.items)) db.items = [];
if (!Array.isArray(db.tx)) db.tx = [];
if (!db.orders) db.orders = [];
if (!db.kontak) db.kontak = [];
if (!db.profil) db.profil = {};
for (const k of ['sales', 'expenses', 'kategori', 'audit', 'users', 'sessions', 'qris']) if (!db[k]) db[k] = [];
if (!db.integrasi) db.integrasi = { token: '' };
if (!db.pendaftaran) db.pendaftaran = { kode: '' };
// Darurat lupa password pemilik: set RESET_USERS=1 di Railway, deploy, buat akun baru, LALU HAPUS variabelnya.
if (process.env.RESET_USERS === '1') { db.users = []; db.sessions = []; }
// Simpan aman: tulis ke file sementara, fsync, lalu rename (atomik). db.json lama disimpan sebagai db.json.bak.
function save() {
  const tmp = DB_FILE + '.tmp', fd = fs.openSync(tmp, 'w');
  try { fs.writeSync(fd, JSON.stringify(db)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  if (fs.existsSync(DB_FILE)) fs.copyFileSync(DB_FILE, BAK_FILE);
  fs.renameSync(tmp, DB_FILE);
}
// Stok cukup satu: stok gudang (versi lama) digabung ke stok. Semua dalam satuan kecil, jadi tinggal dijumlah.
let digabung = 0;
for (const i of db.items) { if (+i.gudang > 0) { i.stok = (+i.stok || 0) + (+i.gudang); digabung++; } delete i.gudang; }
if (digabung) { save(); console.log('Stok gudang ' + digabung + ' barang digabung ke stok utama'); }
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

// ---- Login nama + password, dengan peran: pemilik / admin / kasir ----
const sha = x => crypto.createHash('sha256').update(String(x)).digest('hex');
const hashPw = (pw, salt) => crypto.scryptSync(String(pw), salt, 32).toString('hex');
const cekPw = (u, pw) => { try { return crypto.timingSafeEqual(Buffer.from(hashPw(pw, u.salt), 'hex'), Buffer.from(u.hash, 'hex')); } catch (e) { return false; } };
function buatUser(nama, password, role) { const salt = crypto.randomBytes(16).toString('hex'); return { id: uid(), nama, role, salt, hash: hashPw(password, salt) }; }
function buatSesi(u) {
  const tok = crypto.randomBytes(32).toString('hex');
  db.sessions = db.sessions.filter(x => x.exp > Date.now());
  db.sessions.push({ h: sha(tok), uid: u.id, exp: Date.now() + 30 * 864e5 }); save(); return tok;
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
const PUBLIC = new Set(['GET /auth/status', 'POST /auth/login', 'POST /auth/setup', 'POST /auth/daftar', 'POST /webhook/qris']);
function izin(u, req) {
  if (u.role === 'pemilik') return true;
  const k = req.method + ' ' + req.path.replace(/\/(?=[a-z0-9]*\d)[a-z0-9]{8,}/g, '/:id');
  if (k.startsWith('POST /auth/') || k === 'GET /auth/me') return true;
  if (u.role === 'admin') return !k.includes(' /users') && !k.includes(' /pendaftaran');
  return ['GET /items', 'GET /kategori', 'GET /sales', 'GET /profil', 'GET /qris', 'POST /scan'].includes(k) || (k === 'POST /checkout' && !(req.body && req.body.type === 'in'));
}
app.use('/api', (req, res, next) => {
  if (PUBLIC.has(req.method + ' ' + req.path)) return next();
  const tok = req.get('x-token') || '', h = tok && sha(tok);
  const sesi = h && db.sessions.find(x => x.h === h && x.exp > Date.now());
  const user = sesi && db.users.find(u => u.id === sesi.uid);
  if (!user) return res.status(401).json({ error: 'Silakan masuk dulu' });
  req.user = user;
  if (!izin(user, req)) return res.status(403).json({ error: 'Peran ' + user.role + ' tidak punya akses ke fitur ini' });
  next();
});
// Catatan aktivitas otomatis untuk semua perubahan data yang berhasil
function audit(aksi, detail, oleh) { db.audit.push({ t: Date.now(), aksi, detail: String(detail || '').slice(0, 200), oleh: String(oleh || '').slice(0, 40) }); if (db.audit.length > 2000) db.audit.splice(0, db.audit.length - 2000); }
const AKSI = { 'POST /items': 'Tambah barang', 'PUT /items/:id': 'Ubah barang', 'DELETE /items/:id': 'Hapus barang', 'POST /items/:id/move': 'Stok masuk/keluar', 'POST /checkout': 'Penjualan', 'POST /orders': 'Pesanan gudang dibuat', 'POST /orders/:id/done': 'Pesanan gudang datang', 'DELETE /orders/:id': 'Pesanan dihapus', 'POST /kontak': 'Tambah kontak', 'DELETE /kontak/:id': 'Hapus kontak', 'PUT /profil': 'Ubah profil', 'POST /kategori': 'Tambah kategori', 'DELETE /kategori/:id': 'Hapus kategori', 'POST /pengeluaran': 'Catat pengeluaran', 'DELETE /pengeluaran/:id': 'Hapus pengeluaran', 'POST /auth/login': 'Masuk', 'POST /auth/logout': 'Keluar', 'POST /auth/setup': 'Buat akun pemilik', 'POST /auth/password': 'Ganti password', 'POST /users': 'Tambah pengguna', 'DELETE /users/:id': 'Hapus pengguna', 'POST /users/:id/reset': 'Reset password pengguna', 'POST /webhook/qris': 'Pembayaran QRIS masuk', 'POST /integrasi/token': 'Buat token notifikasi baru', 'POST /qris/simulasi': 'Tes notifikasi QRIS', 'POST /auth/daftar': 'Daftar akun baru', 'POST /pendaftaran': 'Ubah kode pendaftaran', 'PUT /users/:id/role': 'Ubah peran pengguna' };
app.use('/api', (req, res, next) => {
  if (req.method === 'GET') return next();
  // hitung kunci sekarang: di sini req.path masih tanpa awalan /api (nanti di dalam route sudah lengkap)
  const key = req.method + ' ' + req.path.replace(/\/(?=[a-z0-9]*\d)[a-z0-9]{8,}/g, '/:id'), j = res.json.bind(res);
  res.json = b => {
    if ((res.statusCode || 200) < 400) {
      let aksi = AKSI[key] || key;
      if (key === 'POST /checkout' && req.body && req.body.type === 'in') aksi = 'Barang masuk';
      audit(aksi, (req.body && (req.body.nama || req.body.keterangan)) || (b && b.total != null ? 'Rp ' + b.total + ' · ' + (b.bayar === 'qris' ? 'QRIS' : 'Tunai') : ''), req.user ? req.user.nama : String((req.body && req.body.nama) || ''));
      save();
    }
    return j(b);
  };
  next();
});
app.get('/api/auth/status', (req, res) => res.json({ setup: db.users.length === 0, kodeSetup: !!PASS, daftarAktif: !!db.pendaftaran.kode }));
app.post('/api/auth/setup', (req, res) => {
  const b = req.body || {};
  if (db.users.length) return res.status(400).json({ error: 'Akun pemilik sudah dibuat' });
  if (!PASS) return res.status(500).json({ error: 'Isi APP_PASSWORD di Railway dulu (dipakai sebagai kode setup)' });
  if (b.kode !== PASS) return res.status(403).json({ error: 'Kode setup salah' });
  const nama = String(b.nama || '').trim().slice(0, 40);
  if (!nama) return res.status(400).json({ error: 'Nama wajib diisi' });
  if (String(b.password || '').length < 6) return res.status(400).json({ error: 'Password minimal 6 karakter' });
  const u = buatUser(nama, b.password, 'pemilik'); db.users.push(u);
  res.json({ token: buatSesi(u), user: { nama: u.nama, role: u.role } });
});
app.post('/api/auth/login', (req, res) => {
  const b = req.body || {}, nm = String(b.nama || '').trim().toLowerCase(), kIp = 'masuk|' + ipKlien(req) + '|' + nm, kNama = 'nama|' + nm;
  // 5 salah per IP+nama (5 menit), dan 20 salah per nama dari mana pun (15 menit) supaya ganti-ganti IP tidak membantu
  if (terkunci(kIp, 5) || terkunci(kNama, 20)) return res.status(429).json({ error: 'Terlalu banyak percobaan. Coba lagi beberapa menit lagi.' });
  const u = db.users.find(x => x.nama.toLowerCase() === nm);
  if (!u || !cekPw(u, b.password || '')) {
    catatGagal(kIp, 5 * 60e3); catatGagal(kNama, 15 * 60e3);
    audit('Gagal masuk', nm, nm); save();
    return res.status(401).json({ error: 'Nama atau password salah' });
  }
  gagal.delete(kIp);
  res.json({ token: buatSesi(u), user: { nama: u.nama, role: u.role } });
});
app.post('/api/auth/logout', (req, res) => { const h = sha(req.get('x-token') || ''); db.sessions = db.sessions.filter(x => x.h !== h); save(); res.json({ ok: true }); });
app.get('/api/auth/me', (req, res) => res.json({ nama: req.user.nama, role: req.user.role }));
app.post('/api/auth/password', (req, res) => {
  const b = req.body || {};
  if (!cekPw(req.user, b.lama || '')) return res.status(400).json({ error: 'Password lama salah' });
  if (String(b.baru || '').length < 6) return res.status(400).json({ error: 'Password baru minimal 6 karakter' });
  const n = buatUser(req.user.nama, b.baru, req.user.role); req.user.salt = n.salt; req.user.hash = n.hash;
  const h = sha(req.get('x-token') || ''); db.sessions = db.sessions.filter(x => x.uid !== req.user.id || x.h === h);
  save(); res.json({ ok: true });
});
// Pendaftaran mandiri: orang yang diberi link mendaftar sendiri dengan kode dari pemilik; akun baru selalu berperan kasir
app.post('/api/auth/daftar', (req, res) => {
  const b = req.body || {}, key = 'daftar|' + ipKlien(req);
  if (terkunci(key, 5)) return res.status(429).json({ error: 'Terlalu banyak percobaan. Coba lagi beberapa menit lagi.' });
  const kode = db.pendaftaran.kode;
  if (!kode) return res.status(403).json({ error: 'Pendaftaran akun sedang ditutup. Hubungi pemilik warung.' });
  if (sha(String(b.kode || '').trim()) !== sha(kode)) { catatGagal(key, 10 * 60e3); return res.status(403).json({ error: 'Kode pendaftaran salah' }); }
  const nama = String(b.nama || '').trim().slice(0, 40);
  if (!nama) return res.status(400).json({ error: 'Nama wajib diisi' });
  if (String(b.password || '').length < 6) return res.status(400).json({ error: 'Password minimal 6 karakter' });
  if (db.users.some(u => u.nama.toLowerCase() === nama.toLowerCase())) return res.status(400).json({ error: 'Nama itu sudah dipakai, coba nama lain' });
  const u = buatUser(nama, b.password, 'kasir'); db.users.push(u);
  res.json({ token: buatSesi(u), user: { nama: u.nama, role: u.role } });
});
app.get('/api/pendaftaran', (req, res) => res.json({ kode: db.pendaftaran.kode }));
app.post('/api/pendaftaran', (req, res) => {
  const k = String((req.body || {}).kode || '').trim().slice(0, 30);
  if (k && k.length < 4) return res.status(400).json({ error: 'Kode minimal 4 karakter (kosongkan untuk menutup pendaftaran)' });
  db.pendaftaran.kode = k; save(); res.json({ kode: k });
});
app.put('/api/users/:id/role', (req, res) => {
  const u = db.users.find(x => x.id === req.params.id), role = (req.body || {}).role;
  if (!u) return res.status(404).json({ error: 'Pengguna tidak ada' });
  if (!['pemilik', 'admin', 'kasir'].includes(role)) return res.status(400).json({ error: 'Peran tidak valid' });
  if (u.role === 'pemilik' && role !== 'pemilik' && db.users.filter(x => x.role === 'pemilik').length < 2) return res.status(400).json({ error: 'Harus ada minimal satu pemilik' });
  u.role = role; save(); res.json({ ok: true });
});
app.get('/api/users', (req, res) => res.json(db.users.map(u => ({ id: u.id, nama: u.nama, role: u.role }))));
app.post('/api/users', (req, res) => {
  const b = req.body || {}, nama = String(b.nama || '').trim().slice(0, 40);
  if (!nama) return res.status(400).json({ error: 'Nama wajib diisi' });
  if (!['pemilik', 'admin', 'kasir'].includes(b.role)) return res.status(400).json({ error: 'Peran tidak valid' });
  if (String(b.password || '').length < 6) return res.status(400).json({ error: 'Password minimal 6 karakter' });
  if (db.users.some(u => u.nama.toLowerCase() === nama.toLowerCase())) return res.status(400).json({ error: 'Nama itu sudah dipakai' });
  const u = buatUser(nama, b.password, b.role); db.users.push(u); save(); res.json({ id: u.id, nama: u.nama, role: u.role });
});
app.delete('/api/users/:id', (req, res) => {
  const u = db.users.find(x => x.id === req.params.id);
  if (!u) return res.status(404).json({ error: 'Pengguna tidak ada' });
  if (u.id === req.user.id) return res.status(400).json({ error: 'Tidak bisa menghapus akun yang sedang dipakai' });
  if (u.role === 'pemilik' && db.users.filter(x => x.role === 'pemilik').length < 2) return res.status(400).json({ error: 'Harus ada minimal satu pemilik' });
  db.users = db.users.filter(x => x.id !== u.id); db.sessions = db.sessions.filter(x => x.uid !== u.id); save(); res.json({ ok: true });
});
app.post('/api/users/:id/reset', (req, res) => {
  const u = db.users.find(x => x.id === req.params.id), pw = String((req.body || {}).password || '');
  if (!u) return res.status(404).json({ error: 'Pengguna tidak ada' });
  if (pw.length < 6) return res.status(400).json({ error: 'Password minimal 6 karakter' });
  const n = buatUser(u.nama, pw, u.role); u.salt = n.salt; u.hash = n.hash; db.sessions = db.sessions.filter(x => x.uid !== u.id); save(); res.json({ ok: true });
});

app.get('/api/items', (req, res) => res.json(db.items));

const normNama = x => String(x).toLowerCase().replace(/\s+/g, ' ').trim();
function clean(b){
  const n=v=>Math.max(0,+v||0), t=v=>String(v==null?'':v).trim();
  const o={nama:t(b.nama),satuan:t(b.satuan)||'pcs',isi:n(b.isi),beliDus:n(b.beliDus),beli:n(b.beli),jual:n(b.jual),jualDus:n(b.jualDus),stok:n(b.stok),gudang:n(b.gudang),min:n(b.min),kode:t(b.kode),kodeDus:t(b.kodeDus),kategori:t(b.kategori)};
  o.stok+=o.gudang; delete o.gudang; // stok cuma satu (gudang lama ikut digabung)
  if(o.isi<=0){o.isi=0;o.beliDus=0;o.jualDus=0;o.kodeDus='';}
  else if(o.beliDus&&!o.beli)o.beli=o.beliDus/o.isi;
  return o;
}
function kodeError(o,id){
  if(o.kode&&o.kode===o.kodeDus) return 'Barcode satuan dan dus tidak boleh sama';
  const ks=[o.kode,o.kodeDus].filter(Boolean);
  const d=db.items.find(i=>i.id!==id&&ks.some(k=>i.kode===k||i.kodeDus===k));
  return d?'Barcode itu sudah dipakai '+d.nama:'';
}
app.post('/api/items',(req,res)=>{
  const o=clean(req.body);
  if(!o.nama) return res.status(400).json({error:'Nama wajib diisi'});
  const e=kodeError(o); if(e) return res.status(400).json({error:e});
  if(db.items.some(i=>normNama(i.nama)===normNama(o.nama))) return res.status(400).json({error:'Barang bernama "'+o.nama+'" sudah ada. Nama barang harus unik supaya bisa dikenali saat scan.'});
  const item={id:uid(),...o}; db.items.push(item); save(); res.json(item);
});
app.put('/api/items/:id',(req,res)=>{
  const it=db.items.find(i=>i.id===req.params.id);
  if(!it) return res.status(404).json({error:'Tidak ada'});
  const o=clean({...it,...req.body});
  if(!o.nama) return res.status(400).json({error:'Nama wajib diisi'});
  const e=kodeError(o,it.id); if(e) return res.status(400).json({error:e});
  if(db.items.some(i=>i.id!==it.id&&normNama(i.nama)===normNama(o.nama))) return res.status(400).json({error:'Barang bernama "'+o.nama+'" sudah ada. Nama barang harus unik.'});
  Object.assign(it,o); save(); res.json(it);
});
app.delete('/api/items/:id',(req,res)=>{
  db.items=db.items.filter(i=>i.id!==req.params.id); save(); res.json({ok:true});
});
function snap(){return {s:db.items.map(i=>[i.id,i.stok]),t:db.tx.length}}
function restore(x){x.s.forEach(([id,st])=>{const i=db.items.find(z=>z.id===id);if(i)i.stok=st});db.tx.length=x.t}
// Stok cuma satu, disimpan dalam satuan kecil. Jual/masuk per dus = isi x satuan.
function applyMove(type,it,unit,qty){
  if(unit==='dus'&&!(it.isi>0)) throw new Error(it.nama+': isi per dus belum diisi');
  const base=unit==='dus'?qty*it.isi:qty;
  if(type==='out'){
    if(base>it.stok) throw new Error('Stok '+it.nama+' kurang (sisa '+it.stok+' '+it.satuan+')');
    it.stok-=base;
  } else it.stok+=base;
  const jual=unit==='dus'?(it.jualDus||it.jual*it.isi)/it.isi:it.jual;
  db.tx.push({id:uid(),t:Date.now(),itemId:it.id,nama:it.nama,type,qty:base,jual,beli:it.beli});
}
app.post('/api/items/:id/move',(req,res)=>{
  const it=db.items.find(i=>i.id===req.params.id);
  if(!it) return res.status(404).json({error:'Tidak ada'});
  const qty=Math.abs(+req.body.qty||0);
  if(!qty) return res.status(400).json({error:'Jumlah tidak valid'});
  const sn=snap();
  try{ applyMove(req.body.type==='in'?'in':'out',it,req.body.unit==='dus'?'dus':'satuan',qty); }
  catch(e){ restore(sn); return res.status(400).json({error:e.message}); }
  save(); res.json(it);
});
app.post('/api/checkout',(req,res)=>{
  const type=req.body.type==='in'?'in':'out';
  const lines=(req.body.lines||[]).map(l=>({itemId:l.itemId,unit:l.unit==='dus'?'dus':'satuan',qty:+l.qty})).filter(l=>l.qty>0);
  if(!lines.length) return res.status(400).json({error:'Daftar kosong'});
  for(const l of lines){
    const it=db.items.find(i=>i.id===l.itemId);
    if(!it) return res.status(400).json({error:'Ada barang yang sudah dihapus'});
    if(l.unit==='dus'&&!(it.isi>0)) return res.status(400).json({error:it.nama+': isi per dus belum diisi'});
  }
  const sn=snap();
  try{ for(const l of lines) applyMove(type,db.items.find(i=>i.id===l.itemId),l.unit,l.qty); }
  catch(e){ restore(sn); return res.status(400).json({error:e.message}); }
  let total=0; const bayar=req.body.bayar==='qris'?'qris':'tunai';
  if(type==='out'){
    const sl=lines.map(l=>{const it=db.items.find(i=>i.id===l.itemId);const harga=l.unit==='dus'?(it.jualDus||it.jual*it.isi):it.jual;total+=harga*l.qty;return{itemId:it.id,nama:it.nama,unit:l.unit,satuan:it.satuan,qty:l.qty,harga}});
    const sale={id:uid(),t:Date.now(),bayar,total,diterima:+req.body.diterima||0,lines:sl};
    // QRIS: cocokkan otomatis dengan pembayaran masuk (nominal sama, 30 menit terakhir, bukan simulasi)
    if(bayar==='qris'){const q=db.qris.find(x=>!x.matched&&!x.simulasi&&x.nominal===total&&Date.now()-x.t<30*60e3);if(q){q.matched=true;q.saleId=sale.id;sale.qrisId=q.id;}}
    db.sales.push(sale);
  }
  save(); res.json({ok:true,total,bayar,terdeteksi:type==='out'&&bayar==='qris'&&!!(db.sales[db.sales.length-1]||{}).qrisId});
});

app.get('/api/report', (req, res) => {
  // hari dihitung pakai zona waktu WIB (UTC+7), ubah lewat TZ_OFFSET_HOURS kalau perlu
  const OFF = (+process.env.TZ_OFFSET_HOURS || 7) * 36e5;
  const dayStart = t => Math.floor((t + OFF) / 864e5) * 864e5 - OFF;
  const start = dayStart(Date.now());
  const week = start - 6 * 864e5;
  const out = db.tx.filter(t => t.type === 'out');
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
  const sh = db.sales.filter(x => x.t >= start);
  const sb = c => sh.filter(x => x.bayar === c).reduce((a, x) => a + x.total, 0);
  res.json({
    bayarHariIni: { tunai: sb('tunai'), qris: sb('qris') }, transaksiHariIni: sh.length,
    bulanIni: sum(out.filter(t => t.t >= mulaiBulan)),
    harian,
    hariIni: sum(out.filter(t => t.t >= start)),
    mingguIni: sum(out.filter(t => t.t >= week)),
    terlaris: Object.entries(top).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([nama, qty]) => ({ nama, qty })),
    nilaiStok: db.items.reduce((a, i) => a + i.beli * i.stok, 0)
  });
});

// Scan foto -> AI vision
app.post('/api/scan', async (req, res) => {
  try {
    const key = process.env.ANTHROPIC_API_KEY;
    if (!key) return res.status(500).json({ error: 'ANTHROPIC_API_KEY belum diset di Railway' });
    const data = String(req.body.image || '').replace(/^data:image\/\w+;base64,/, '');
    if (!data) return res.status(400).json({ error: 'Foto kosong' });

    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({
        model: MODEL, max_tokens: 300,
        messages: [{ role: 'user', content: [
          { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data } },
          { type: 'text', text: 'Ini foto barang dagangan warung di Indonesia. Kenali produknya. ' +
            'Balas HANYA JSON tanpa teks lain: {"nama":"nama produk + merek + ukuran, contoh: Indomie Goreng 85g",' +
            '"satuan":"pcs/bungkus/botol/renteng/dus/kg/liter","barcode":"angka barcode jika terbaca, kalau tidak kosong",' +
            '"yakin":"tinggi/sedang/rendah"}. Jika bukan produk, isi nama dengan "".' }
        ] }]
      })
    });
    const j = await r.json();
    if (!r.ok) return res.status(500).json({ error: j.error?.message || 'Gagal memanggil AI' });
    const txt = (j.content || []).map(c => c.text || '').join('');
    const m = txt.match(/\{[\s\S]*\}/);
    if (!m) return res.status(500).json({ error: 'AI tidak memberi hasil yang bisa dibaca' });
    const out = JSON.parse(m[0]);
    const nama = String(out.nama || '').toLowerCase();
    const match = nama && db.items.find(i => {
      const n = i.nama.toLowerCase();
      return n === nama || n.includes(nama) || nama.includes(n);
    });
    res.json({ ...out, match: match || null });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});


// ---- Pesanan ke gudang / supplier ----
app.get('/api/orders', (req, res) => res.json(db.orders.slice().reverse()));

app.post('/api/orders', (req, res) => {
  const b = req.body;
  if (!b.nama) return res.status(400).json({ error: 'Nama gudang / supplier wajib diisi' });
  const lines = (b.lines || []).map(l => {
    const it = db.items.find(i => i.id === l.itemId);
    if (!it || !(+l.qty > 0)) return null;
    const unit = l.unit === 'dus' && it.isi > 0 ? 'dus' : 'satuan';
    return { itemId: it.id, nama: it.nama, satuan: it.satuan, unit, qty: +l.qty,
      harga: unit === 'dus' ? (it.beliDus || it.beli * it.isi) : it.beli };
  }).filter(Boolean);
  if (!lines.length) return res.status(400).json({ error: 'Pilih minimal 1 barang' });
  const o = { id: uid(), t: Date.now(), nama: String(b.nama).trim(), catatan: b.catatan || '', lines, status: 'baru', gudang: true };
  db.orders.push(o); save(); res.json(o);
});

// Barang dari gudang sudah datang -> stok bertambah
app.post('/api/orders/:id/done', (req, res) => {
  const o = db.orders.find(x => x.id === req.params.id);
  if (!o) return res.status(404).json({ error: 'Pesanan tidak ada' });
  if (!o.gudang) return res.status(400).json({ error: 'Ini pesanan format lama (pelanggan). Hapus saja.' });
  if (o.status === 'selesai') return res.status(400).json({ error: 'Sudah ditandai datang' });
  for (const l of o.lines) {
    if (!db.items.find(i => i.id === l.itemId)) return res.status(400).json({ error: l.nama + ' sudah dihapus dari stok' });
  }
  const sn = snap();
  try { for (const l of o.lines) applyMove('in', db.items.find(i => i.id === l.itemId), l.unit || 'satuan', l.qty); }
  catch (e) { restore(sn); return res.status(400).json({ error: e.message }); }
  o.status = 'selesai'; o.tglDatang = Date.now(); save(); res.json(o);
});

app.delete('/api/orders/:id', (req, res) => {
  db.orders = db.orders.filter(x => x.id !== req.params.id);
  save(); res.json({ ok: true });
});

app.get('/api/tx', (req, res) => {
  const n = Math.min(+(req.query && req.query.n) || 30, 500);
  res.json(db.tx.slice(-n).reverse());
});
app.get('/api/kontak', (req, res) => {
  const j = req.query && req.query.jenis;
  res.json(db.kontak.filter(k => !j || k.jenis === j));
});
app.post('/api/kontak', (req, res) => {
  const b = req.body;
  if (!String(b.nama || '').trim()) return res.status(400).json({ error: 'Nama wajib diisi' });
  const k = { id: uid(), jenis: b.jenis === 'supplier' ? 'supplier' : 'pelanggan', nama: String(b.nama).trim(), hp: String(b.hp || '').trim(), catatan: String(b.catatan || '').trim() };
  db.kontak.push(k); save(); res.json(k);
});
app.delete('/api/kontak/:id', (req, res) => {
  db.kontak = db.kontak.filter(k => k.id !== req.params.id); save(); res.json({ ok: true });
});

app.get('/api/profil', (req, res) => res.json(db.profil));
app.put('/api/profil', (req, res) => {
  const b = req.body || {}, t = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
  const foto = typeof b.foto === 'string' && b.foto.startsWith('data:image/') && b.foto.length < 200000 ? b.foto : '';
  const qris = typeof b.qris === 'string' && b.qris.startsWith('data:image/') && b.qris.length < 400000 ? b.qris : '';
  db.profil = { pemilik: t(b.pemilik, 80), warung: t(b.warung, 80), hp: t(b.hp, 30), alamat: t(b.alamat, 200), foto,
    bank: t(b.bank, 40), rekening: t(b.rekening, 30).replace(/[^0-9 \-]/g, ''), atasNama: t(b.atasNama, 80), qris };
  save(); res.json(db.profil);
});

const OFFH = (+process.env.TZ_OFFSET_HOURS || 7) * 36e5;
const lim = req => Math.min(+(req.query && req.query.n) || 50, 500);
app.get('/api/sales', (req, res) => res.json(db.sales.slice(-lim(req)).reverse()));
app.get('/api/audit', (req, res) => res.json(db.audit.slice(-lim(req)).reverse()));
app.get('/api/kategori', (req, res) => res.json(db.kategori));
app.post('/api/kategori', (req, res) => {
  const n = String((req.body || {}).nama || '').trim().slice(0, 50);
  if (!n) return res.status(400).json({ error: 'Nama kategori wajib diisi' });
  if (db.kategori.some(k => k.nama.toLowerCase() === n.toLowerCase())) return res.status(400).json({ error: 'Kategori itu sudah ada' });
  const k = { id: uid(), nama: n }; db.kategori.push(k); save(); res.json(k);
});
app.delete('/api/kategori/:id', (req, res) => {
  const k = db.kategori.find(x => x.id === req.params.id);
  if (k) db.items.forEach(i => { if (i.kategori === k.nama) i.kategori = ''; });
  db.kategori = db.kategori.filter(x => x.id !== req.params.id); save(); res.json({ ok: true });
});
app.get('/api/pengeluaran', (req, res) => res.json(db.expenses.slice(-100).reverse()));
app.post('/api/pengeluaran', (req, res) => {
  const b = req.body || {}, jumlah = +b.jumlah, ket = String(b.keterangan || '').trim().slice(0, 100);
  if (!ket) return res.status(400).json({ error: 'Keterangan wajib diisi' });
  if (!(jumlah > 0)) return res.status(400).json({ error: 'Jumlah harus lebih dari 0' });
  const e = { id: uid(), t: Date.now(), keterangan: ket, jumlah, kategori: String(b.kategori || '').trim().slice(0, 40) };
  db.expenses.push(e); save(); res.json(e);
});
app.delete('/api/pengeluaran/:id', (req, res) => { db.expenses = db.expenses.filter(x => x.id !== req.params.id); save(); res.json({ ok: true }); });
// Arus kas bulan ini (WIB): pemasukan dari penjualan, pengeluaran toko, dan pembelian ke gudang
app.get('/api/kas', (req, res) => {
  const d = new Date(Date.now() + OFFH), mulai = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) - OFFH;
  const sm = db.sales.filter(x => x.t >= mulai), sum = (a, f) => a.reduce((t, x) => t + f(x), 0);
  const masukTunai = sum(sm.filter(x => x.bayar === 'tunai'), x => x.total), masukQris = sum(sm.filter(x => x.bayar === 'qris'), x => x.total);
  const keluarPengeluaran = sum(db.expenses.filter(x => x.t >= mulai), x => x.jumlah);
  const keluarPembelian = sum(db.orders.filter(o => o.status === 'selesai' && (o.tglDatang || 0) >= mulai), o => sum(o.lines, l => (l.harga || 0) * l.qty));
  res.json({ masukTunai, masukQris, keluarPengeluaran, keluarPembelian, bersih: masukTunai + masukQris - keluarPengeluaran - keluarPembelian });
});

// ---- Laporan per bulan (harian) atau per tahun (bulanan), zona waktu WIB ----
const BLN_PANJANG = ['Januari','Februari','Maret','April','Mei','Juni','Juli','Agustus','September','Oktober','November','Desember'];
app.get('/api/laporan', (req, res) => {
  const q = req.query || {}, mode = q.mode === 'tahun' ? 'tahun' : 'bulan';
  const y = Math.min(Math.max(parseInt(q.tahun) || new Date().getUTCFullYear(), 2000), 2100), m = Math.min(Math.max(parseInt(q.bulan) || 1, 1), 12);
  const mulai = (mode === 'tahun' ? Date.UTC(y, 0, 1) : Date.UTC(y, m - 1, 1)) - OFFH, akhir = (mode === 'tahun' ? Date.UTC(y + 1, 0, 1) : Date.UTC(y, m, 1)) - OFFH;
  const dalam = t => t >= mulai && t < akhir, kunci = t => new Date(t + OFFH).toISOString().slice(0, mode === 'tahun' ? 7 : 10), p2 = n => String(n).padStart(2, '0');
  const rows = [], idx = {}, jml = mode === 'tahun' ? 12 : new Date(Date.UTC(y, m, 0)).getUTCDate();
  for (let i = 1; i <= jml; i++) {
    const k = mode === 'tahun' ? y + '-' + p2(i) : y + '-' + p2(m) + '-' + p2(i);
    const r = { key: k, label: mode === 'tahun' ? BLN_PANJANG[i - 1].slice(0, 3) : String(i), omzet: 0, untung: 0, transaksi: 0, terjual: 0 };
    rows.push(r); idx[k] = r;
  }
  const total = { omzet: 0, untung: 0, transaksi: 0, terjual: 0, tunai: 0, qris: 0, pengeluaran: 0 }, laris = {};
  for (const t of db.tx) {
    if (t.type !== 'out' || !dalam(t.t)) continue;
    const r = idx[kunci(t.t)], o = t.jual * t.qty, u = (t.jual - t.beli) * t.qty;
    r.omzet += o; r.untung += u; r.terjual += t.qty; total.omzet += o; total.untung += u; total.terjual += t.qty; laris[t.nama] = (laris[t.nama] || 0) + t.qty;
  }
  for (const s of db.sales) { if (!dalam(s.t)) continue; idx[kunci(s.t)].transaksi++; total.transaksi++; total[s.bayar === 'qris' ? 'qris' : 'tunai'] += s.total; }
  for (const e of db.expenses) if (dalam(e.t)) total.pengeluaran += e.jumlah;
  rows.forEach(r => { r.omzet = Math.round(r.omzet); r.untung = Math.round(r.untung); });
  total.omzet = Math.round(total.omzet); total.untung = Math.round(total.untung);
  res.json({ mode, tahun: y, bulan: m, judul: mode === 'tahun' ? 'Tahun ' + y : BLN_PANJANG[m - 1] + ' ' + y, rows, total,
    terlaris: Object.entries(laris).sort((a, b) => b[1] - a[1]).slice(0, 10).map(([nama, qty]) => ({ nama, qty })) });
});

// ---- Notifikasi pembayaran QRIS (penerima webhook) ----
function tokenIntegrasi() { if (!db.integrasi.token) { db.integrasi.token = crypto.randomBytes(24).toString('hex'); save(); } return db.integrasi.token; }
function catatQris(nominal, pengirim, ref, simulasi) {
  const p = { id: uid(), t: Date.now(), nominal, pengirim, ref, matched: false, simulasi: !!simulasi };
  db.qris.push(p); if (db.qris.length > 1000) db.qris.splice(0, db.qris.length - 1000); save(); return p;
}
app.get('/api/integrasi', (req, res) => res.json({ token: tokenIntegrasi() }));
app.post('/api/integrasi/token', (req, res) => { db.integrasi.token = crypto.randomBytes(24).toString('hex'); save(); res.json({ token: db.integrasi.token }); });
app.get('/api/qris', (req, res) => res.json(db.qris.slice(-lim(req)).reverse()));
app.post('/api/qris/simulasi', (req, res) => res.json({ ok: true, id: catatQris(10000, 'Tes (simulasi)', '', true).id }));
app.post('/api/webhook/qris', (req, res) => {
  const b = req.body || {}, q = req.query || {}, tok = String(req.get('x-webhook-token') || q.token || b.token || ''), real = tokenIntegrasi();
  if (!tok || !crypto.timingSafeEqual(Buffer.from(sha(tok), 'hex'), Buffer.from(sha(real), 'hex'))) return res.status(403).json({ error: 'Token salah' });
  const raw = b.nominal ?? b.amount ?? b.jumlah, nominal = Math.round(Number(String(raw ?? '').replace(/,/g, '')));
  if (!(nominal > 0) || nominal > 1e9) return res.status(400).json({ error: 'nominal harus angka lebih dari 0, contoh 10000' });
  const ref = String(b.ref || b.reference || b.id || '').slice(0, 80);
  if (ref && db.qris.some(x => x.ref === ref)) return res.json({ ok: true, duplikat: true });
  const p = catatQris(nominal, String(b.pengirim || b.name || b.sender || '').slice(0, 60), ref, false);
  res.json({ ok: true, id: p.id, total: nominal, bayar: 'qris' });
});

app.get('/api/backup', (req, res) => {
  res.setHeader('Content-Disposition', 'attachment; filename="warung-stok-cadangan.json"');
  const { sessions, users, ...sisa } = db;   // sandi dan sesi tidak ikut dicadangkan
  res.json({ ...sisa, users: users.map(u => ({ id: u.id, nama: u.nama, role: u.role })) });
});

app.use(express.static(path.join(__dirname, 'public')));
app.listen(process.env.PORT || 3000, () => console.log('Warung Stok jalan'));
