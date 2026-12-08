// Offline support for the hosted app. Bump VERSION whenever app files change so phones pick up the update.
const VERSION = 'facet-v30'; // keep in step with APP_VERSION in app.js
// pinned CDN files (the 7.6 MB STEP/IGES reader) get their own cache that survives app updates,
// so phones don't download them again after every version
const CDN = 'facet-cdn';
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
  // libraries live in the app itself (pinned copies: three 0.170.0, fflate 0.8.2, fzstd 0.1.1)
  'vendor/three/three.module.js',
  'vendor/three/addons/controls/OrbitControls.js',
  'vendor/three/addons/controls/TransformControls.js',
  'vendor/three/addons/environments/RoomEnvironment.js',
  'vendor/fflate.js',
  'vendor/fzstd.mjs',
  'vendor/fonts/fonts.css',
  'vendor/fonts/IBMPlexMono-400.woff2',
  'vendor/fonts/IBMPlexMono-500.woff2',
  'vendor/fonts/IBMPlexSans-var.woff2',
  'vendor/fonts/IBMPlexSansCondensed-500.woff2',
  'vendor/fonts/IBMPlexSansCondensed-600.woff2',
];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(VERSION)
      .then((c) => c.addAll(SHELL))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION && k !== CDN).map((k) => caches.delete(k))))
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
      if (res.ok) { const copy = res.clone(); caches.open(CDN).then((c) => c.put(req, copy)); }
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
