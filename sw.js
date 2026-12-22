/* Journal - service worker: keeps the app files so the journal opens without internet. */
const CACHE = 'journal-v7';
const FILES = [
  './',
  './index.html',
  './app.js',
  './core.js',
  './db.js',
  './jszip.min.js',
  './manifest.webmanifest',
  './icon-ocean-192.png',
  './icon-ocean-512.png',
  './icon-ocean-maskable-512.png',
  './logo-96.png',
  './fonts/ibm-plex-sans-400.woff2',
  './fonts/ibm-plex-sans-600.woff2',
  './fonts/ibm-plex-sans-700.woff2',
  './fonts/ibm-plex-sans-hebrew-400.woff2',
  './fonts/ibm-plex-sans-hebrew-600.woff2',
  './fonts/ibm-plex-sans-hebrew-700.woff2',
];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k.startsWith('journal-') && k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// Network first, so updates arrive when online; the cached copy is used when offline.
self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin || !url.pathname.startsWith(new URL('./', self.location).pathname)) return;
  event.respondWith(
    fetch(req)
      .then(res => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then(cache => cache.put(req, copy)).catch(() => {});
        }
        return res;
      })
      .catch(() => caches.match(req, { ignoreSearch: true })
        .then(hit => hit || (req.mode === 'navigate' ? caches.match('./index.html') : Response.error())))
  );
});
