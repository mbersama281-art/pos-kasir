// Service worker: bikin aplikasi bisa diinstall & halaman tetap terbuka saat sinyal putus.
// Data (/api) TIDAK pernah disimpan di cache: selalu ambil langsung dari server.
const CACHE = 'maju-bersama-v1';
const FILES = ['/', '/manifest.webmanifest', '/icon-192.png', '/icon-512.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', e => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api')) return;
  // Selalu coba versi terbaru dari server dulu; kalau offline pakai simpanan terakhir.
  e.respondWith(fetch(req).then(res => {
    if (res.ok) { const salin = res.clone(); caches.open(CACHE).then(c => c.put(req, salin)); }
    return res;
  }).catch(() => caches.match(req).then(r => r || (req.mode === 'navigate' ? caches.match('/') : Response.error()))));
});
