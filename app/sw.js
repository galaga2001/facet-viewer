// Offline support for the hosted app. Bump VERSION whenever app files change so phones pick up the update.
const VERSION = 'facet-v25'; // keep in step with APP_VERSION in app.js
const SHELL = [
  './',
  'index.html',
  'app.js',
  'viewer.js',
  'swfile.js',
  'export.js',
  'plate.js',
  'formats.js',
  'f3d.js',
  'manifest.webmanifest',
  'apple-touch-icon.png',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'samples/TR-A-000_Tricorder.b64.txt',
];
const CDN = [
  'https://cdn.jsdelivr.net/npm/three@0.170.0/build/three.module.js',
  'https://cdn.jsdelivr.net/npm/three@0.170.0/examples/jsm/controls/OrbitControls.js',
  'https://cdn.jsdelivr.net/npm/three@0.170.0/examples/jsm/environments/RoomEnvironment.js',
  'https://cdn.jsdelivr.net/npm/three@0.170.0/examples/jsm/controls/TransformControls.js',
  'https://cdn.jsdelivr.net/npm/fflate@0.8.2/esm/browser.js',
  'https://cdn.jsdelivr.net/npm/fzstd@0.1.1/esm/index.mjs',
];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(VERSION)
      .then((c) => c.addAll([...SHELL, ...CDN.map((u) => new Request(u, { mode: 'cors' }))]))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  // pinned CDN libraries never change: cache first
  if (url.hostname === 'cdn.jsdelivr.net') {
    e.respondWith(caches.match(req).then((hit) => hit || fetch(req).then((res) => {
      const copy = res.clone();
      caches.open(VERSION).then((c) => c.put(req, copy));
      return res;
    })));
    return;
  }
  if (url.origin !== self.location.origin) return;
  // own files: network first so updates show up, cache when offline
  e.respondWith(
    fetch(req)
      .then((res) => {
        if (res.ok) { const copy = res.clone(); caches.open(VERSION).then((c) => c.put(req, copy)); }
        return res;
      })
      .catch(() => caches.match(req).then((hit) => hit || caches.match('index.html'))),
  );
});
