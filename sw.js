const CACHE_NAME = 'xau-desk-bw-v4';
const SHELL_ASSETS = [
  './',
  './index.html',
  './styles.css',
  './engine.js',
  './app.js',
  './manifest.json',
  './icons/icon-192.png',
  './icons/icon-512.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_ASSETS))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  // Always hit network first for live API endpoints
  if (req.url.includes('/api/')) {
    event.respondWith(fetch(req).catch(() => new Response(JSON.stringify({ offline: true }), {
      headers: { 'Content-Type': 'application/json' }
    })));
    return;
  }
  event.respondWith(
    caches.match(req).then((cached) => cached || fetch(req).then((res) => {
      const copy = res.clone();
      caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
      return res;
    }).catch(() => caches.match('./index.html')))
  );
});
