// Service worker: keeps the app's screens on the device so it opens fast like an installed app.
// Data (/api) is never cached — slips and BOMs always come live from the server.
const CACHE = 'rm-issue-v11';
const SHELL = ['/', '/index.html', '/app.js', '/styles.css', '/print.html', '/print-move.html', '/print.css', '/logo.png', '/offline.html',
  '/manifest.webmanifest', '/icons/icon-192.png', '/icons/icon-512.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/')) return;
  // Network first, so updates show at once; fall back to the saved copy when offline.
  e.respondWith(
    fetch(e.request).then((res) => {
      if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); }
      return res;
    }).catch(async () => (await caches.match(e.request, { ignoreSearch: url.pathname === '/print.html' }))
      || (e.request.mode === 'navigate' ? caches.match('/offline.html') : Response.error())),
  );
});
