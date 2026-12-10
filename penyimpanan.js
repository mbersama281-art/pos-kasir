// Penyimpanan data di database SQLite (satu file dagangku.db di Volume).
// Aplikasi tetap bekerja dengan objek `root` di memori ({ toko: {id: warung}, users, sessions }),
// tapi setiap simpan() hanya menulis baris yang BERUBAH ke database, dalam satu transaksi
// (semua berhasil atau tidak sama sekali, aman kalau server mati mendadak).
//
// Tabel:
//   info(k, v)                  : catatan versi database, waktu pindah dari db.json
//   warung(id, data)            : data warung selain daftar (profil, pengaturan, dll)
//   catatan(no, warung, jenis, data) : satu baris per barang / penjualan / transaksi / kasbon / aktivitas / dst.
//                                 Akun (jenis users) dan sesi masuk (jenis sessions) memakai warung = ''.
// Urutan daftar = urutan nomor baris (no), karena data baru selalu ditambahkan di belakang.
let DatabaseSync;
try { ({ DatabaseSync } = require('node:sqlite')); }
catch (e) { console.error('Database SQLite tidak tersedia di Node ' + process.version + '. Butuh Node 22.13 atau lebih baru.'); throw e; }

// Daftar per warung yang disimpan per baris. Sisanya (profil, integrasi, pendaftaran, penanda) disimpan di tabel warung.
const KOLEKSI = ['items', 'tx', 'orders', 'kontak', 'sales', 'expenses', 'kategori', 'audit', 'qris', 'kasbon', 'tutupKasir', 'opname', 'utangDagang'];
const KOLEKSI_AKAR = ['users', 'sessions'];
const AKUN = ''; // "warung" untuk akun & sesi
const URUTAN = '_urutanKunci'; // urutan kunci data warung, disimpan bersama bagian warung

function buka(file) {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;');
  db.exec(`CREATE TABLE IF NOT EXISTS info (k TEXT PRIMARY KEY, v TEXT);
    CREATE TABLE IF NOT EXISTS warung (id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS catatan (no INTEGER PRIMARY KEY AUTOINCREMENT, warung TEXT NOT NULL, jenis TEXT NOT NULL, data TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS catatan_warung ON catatan (warung, jenis, no);`);
  const q = {
    info: db.prepare('SELECT v FROM info WHERE k = ?'),
    setInfo: db.prepare('INSERT INTO info (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v'),
    semuaWarung: db.prepare('SELECT id, data FROM warung'),
    semuaCatatan: db.prepare('SELECT no, warung, jenis, data FROM catatan ORDER BY no'),
    setWarung: db.prepare('INSERT INTO warung (id, data) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET data = excluded.data'),
    hapusWarung: db.prepare('DELETE FROM warung WHERE id = ?'),
    hapusCatatanWarung: db.prepare('DELETE FROM catatan WHERE warung = ?'),
    tambah: db.prepare('INSERT INTO catatan (warung, jenis, data) VALUES (?, ?, ?)'),
    ubah: db.prepare('UPDATE catatan SET data = ? WHERE no = ?'),
    hapus: db.prepare('DELETE FROM catatan WHERE no = ?'),
    hapusJenis: db.prepare('DELETE FROM catatan WHERE warung = ? AND jenis = ?'),
  };

  // Apa yang terakhir tersimpan di database, supaya simpan() cukup menulis yang berubah.
  // Per daftar: objek -> nomor baris (WeakMap), nomor baris -> teks JSON yang tersimpan, dan (kalau isinya bukan objek) teks seluruh daftar.
  const status = new Map(); // 'warung\u0000jenis' -> { ids: WeakMap, teks: Map, mentah?: string }
  const teksWarung = new Map(); // id -> teks JSON bagian warung (selain daftar)
  let teksAkar = '';
  const kunci = (w, j) => w + '\u0000' + j;
  const st = k => { let s = status.get(k); if (!s) { s = { ids: new WeakMap(), teks: new Map() }; status.set(k, s); } return s; };

  const info = k => { const r = q.info.get(k); return r ? r.v : null; };
  const setInfo = (k, v) => q.setInfo.run(k, String(v));
  const kosong = () => !info('versi');

  // Baca semua data dari database jadi objek root
  function muat() {
    status.clear(); teksWarung.clear();
    const root = JSON.parse(info('akar') || '{}'); teksAkar = info('akar') || '{}';
    root.toko = {};
    for (const r of q.semuaWarung.all()) {
      // Susun ulang dengan urutan kunci aslinya (supaya file cadangan yang diunduh tetap sama persis)
      const d = JSON.parse(r.data), urut = Array.isArray(d[URUTAN]) ? d[URUTAN] : [], t = {};
      delete d[URUTAN];
      for (const k of urut) { if (k in d) t[k] = d[k]; else if (KOLEKSI.includes(k)) t[k] = []; }
      for (const k of Object.keys(d)) if (!(k in t)) t[k] = d[k];
      root.toko[r.id] = t; teksWarung.set(r.id, r.data);
    }
    let yatim = 0;
    for (const r of q.semuaCatatan.all()) {
      const tujuan = r.warung === AKUN ? root : root.toko[r.warung];
      if (!tujuan) { yatim++; continue; }
      const obj = JSON.parse(r.data);
      if (!Array.isArray(tujuan[r.jenis])) tujuan[r.jenis] = [];
      tujuan[r.jenis].push(obj);
      const s = st(kunci(r.warung, r.jenis));
      if (obj && typeof obj === 'object') s.ids.set(obj, r.no);
      s.teks.set(r.no, r.data);
    }
    if (yatim) console.warn('Database: ' + yatim + ' catatan tanpa warung diabaikan');
    for (const k of KOLEKSI_AKAR) if (!Array.isArray(root[k])) root[k] = [];
    for (const t of Object.values(root.toko)) for (const k of KOLEKSI) if (!(k in t)) t[k] = [];
    // Daftar yang isinya bukan objek (seharusnya tidak ada) dicatat utuh supaya perbandingan berikutnya benar
    for (const [k, s] of status) {
      const [w, j] = k.split('\u0000'), arr = w === AKUN ? root[j] : root.toko[w] && root.toko[w][j];
      if (Array.isArray(arr) && arr.some(x => !x || typeof x !== 'object')) s.mentah = JSON.stringify(arr);
    }
    return root;
  }

  // Bandingkan satu daftar dengan yang tersimpan; kumpulkan perintah tulis. Perubahan status baru dipakai setelah COMMIT.
  function bandingkan(w, j, arr, ops, nanti) {
    const k = kunci(w, j), s = status.get(k) || { ids: new WeakMap(), teks: new Map() };
    const tulisUlang = () => {
      // Tulis ulang seluruh daftar (jarang: urutan berubah, objek diganti di tengah, atau isi bukan objek)
      ops.push(() => {
        q.hapusJenis.run(w, j);
        const baru = { ids: new WeakMap(), teks: new Map() };
        let mentah = false;
        for (const el of arr) {
          const t = JSON.stringify(el === undefined ? null : el), no = Number(q.tambah.run(w, j, t).lastInsertRowid);
          if (el && typeof el === 'object') baru.ids.set(el, no); else mentah = true;
          baru.teks.set(no, t);
        }
        if (mentah) baru.mentah = JSON.stringify(arr);
        nanti.push(() => status.set(k, baru));
      });
    };
    if (s.mentah !== undefined) { if (JSON.stringify(arr) !== s.mentah) tulisUlang(); return; }
    const dilihat = new Set(), baruEl = [], ubah = [];
    let akhir = -Infinity;
    for (const el of arr) {
      if (!el || typeof el !== 'object') return tulisUlang();
      const no = s.ids.get(el);
      if (no === undefined || !s.teks.has(no)) { baruEl.push(el); continue; }
      if (baruEl.length || no <= akhir || dilihat.has(no)) return tulisUlang(); // data lama sesudah data baru: urutan berubah
      akhir = no; dilihat.add(no);
      const t = JSON.stringify(el); if (t !== s.teks.get(no)) ubah.push([no, t]);
    }
    const dibuang = [];
    for (const no of s.teks.keys()) if (!dilihat.has(no)) dibuang.push(no);
    if (!baruEl.length && !ubah.length && !dibuang.length) return;
    ops.push(() => {
      for (const no of dibuang) q.hapus.run(no);
      for (const [no, t] of ubah) q.ubah.run(t, no);
      const masuk = baruEl.map(el => { const t = JSON.stringify(el); return [el, Number(q.tambah.run(w, j, t).lastInsertRowid), t]; });
      nanti.push(() => {
        status.set(k, s);
        for (const no of dibuang) s.teks.delete(no);
        for (const [no, t] of ubah) s.teks.set(no, t);
        for (const [el, no, t] of masuk) { s.ids.set(el, no); s.teks.set(no, t); }
      });
    });
  }

  // Simpan perubahan root ke database dalam satu transaksi. Mengembalikan jumlah perintah tulis.
  function simpan(root) {
    const ops = [], nanti = [];
    const akar = {}; for (const k of Object.keys(root)) if (k !== 'toko' && !(KOLEKSI_AKAR.includes(k) && Array.isArray(root[k]))) akar[k] = root[k];
    const tAkar = JSON.stringify(akar);
    if (tAkar !== teksAkar) ops.push(() => { q.setInfo.run('akar', tAkar); nanti.push(() => { teksAkar = tAkar; }); });
    for (const j of KOLEKSI_AKAR) bandingkan(AKUN, j, Array.isArray(root[j]) ? root[j] : [], ops, nanti);
    const toko = root.toko || {};
    for (const [id, t] of Object.entries(toko)) {
      const bagian = {}; for (const k of Object.keys(t)) if (!(KOLEKSI.includes(k) && Array.isArray(t[k]))) bagian[k] = t[k];
      bagian[URUTAN] = Object.keys(t);
      const tw = JSON.stringify(bagian);
      if (tw !== teksWarung.get(id)) ops.push(() => { q.setWarung.run(id, tw); nanti.push(() => teksWarung.set(id, tw)); });
      for (const j of KOLEKSI) bandingkan(id, j, Array.isArray(t[j]) ? t[j] : [], ops, nanti);
    }
    // Warung yang sudah tidak ada
    for (const id of teksWarung.keys()) if (!(id in toko)) ops.push(() => {
      q.hapusWarung.run(id); q.hapusCatatanWarung.run(id);
      nanti.push(() => { teksWarung.delete(id); for (const j of KOLEKSI) status.delete(kunci(id, j)); });
    });
    if (!ops.length) return 0;
    db.exec('BEGIN IMMEDIATE');
    try { for (const op of ops) op(); db.exec('COMMIT'); }
    catch (e) { try { db.exec('ROLLBACK'); } catch (e2) {} throw e; }
    for (const f of nanti) f();
    return ops.length;
  }

  return { db, kosong, muat, simpan, info, setInfo, tutup: () => db.close() };
}

// Teks JSON dengan urutan kunci tetap, untuk memeriksa hasil pemindahan data sama persis
function teksBaku(v) {
  if (Array.isArray(v)) return '[' + v.map(x => teksBaku(x === undefined ? null : x)).join(',') + ']';
  if (v && typeof v === 'object') return '{' + Object.keys(v).filter(k => v[k] !== undefined).sort().map(k => JSON.stringify(k) + ':' + teksBaku(v[k])).join(',') + '}';
  return JSON.stringify(v);
}

module.exports = { buka, teksBaku, KOLEKSI };
