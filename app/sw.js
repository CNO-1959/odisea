// Lets the app open with no signal: the app's own files come from the network when it answers,
// else from this cache. Trips are not handled here (see repo.js), and neither is traffic to Dropbox or the server's /api/.

const CACHE = 'trip-planner'; // the app's first name, kept so no old cache stays behind
const FILES = [
  './', 'app.js', 'config.js', 'dom.js', 'errors.js', 'export.js', 'icon.svg', 'icon_192.png', 'kv.js', 'manifest.webmanifest', 'model.js',
  'repo.js', 'sample.js', 'store-dropbox.js', 'store-folder.js', 'store-server.js', 'style.css', 'ship.svg', 'wave_back.svg', 'wave_front.svg', 'wordmark.svg', 'zip.js',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || /\/(tests|api\/)/.test(url.pathname)) return;
  e.respondWith(answer(e.request));
});

async function answer(request) {
  const cache = await caches.open(CACHE);
  const cached = await cache.match(request, { ignoreSearch: true });
  const fresh = fetch(request).then((res) => {
    const key = new URL(request.url);
    key.search = ''; // never keep a sign-in code in the cache
    if (res.ok) cache.put(key.href, res.clone());
    return res;
  });
  if (!cached) return fresh;
  // A weak signal can hang for a long time: after 4 seconds use the copy.
  const slow = new Promise((resolve) => { setTimeout(() => resolve(cached), 4000); });
  // Tailscale answers with an error page when the server behind it is down: use the copy then too.
  return Promise.race([fresh.then((res) => (res.status >= 500 ? cached : res), () => cached), slow]);
}
