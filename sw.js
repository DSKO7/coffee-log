/* オフライン対応用 Service Worker
 * - オンライン時は常にネットワークから最新を取得し（HTTPキャッシュも通さない）、取得できたらキャッシュを更新する。
 * - オフライン時だけキャッシュを使う。
 * 更新を配布するときは CACHE の版数を上げる。 */
// 試作版（/trial/）は本番と別のキャッシュ名にして、互いに消し合わないようにする
const PREFIX = /\/trial\//.test(self.location.pathname) ? 'coffee-log-trial-' : 'coffee-log-v';
const CACHE = PREFIX + '1.5.1';
const ASSETS = [
  './',
  './index.html',
  './app.js',
  './style.css',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/apple-touch-icon.png',
];

self.addEventListener('install', e => {
  // cache: 'reload' で GitHub Pages の HTTP キャッシュ（max-age=600）を通さず、必ず最新を取る
  e.waitUntil(
    caches.open(CACHE)
      .then(c => c.addAll(ASSETS.map(u => new Request(u, { cache: 'reload' }))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE && k.startsWith(PREFIX) && !(PREFIX === 'coffee-log-v' && k.startsWith('coffee-log-trial-'))).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

/* ネットワーク優先（3秒で応答がなければキャッシュ）。オフラインならキャッシュ。 */
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  // 本番の SW は試作版（/trial/）を扱わない
  if (PREFIX === 'coffee-log-v' && /\/trial\//.test(new URL(req.url).pathname)) return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const network = fetch(req, { cache: 'no-cache' }).then(res => {
      if (res && res.ok) cache.put(req, res.clone());
      return res;
    });
    const timeout = new Promise(resolve => setTimeout(resolve, 3000, null));
    try {
      const res = await Promise.race([network, timeout]);
      if (res) return res;
    } catch (_) { /* オフライン */ }
    const cached = await cache.match(req, { ignoreSearch: true })
      || (req.mode === 'navigate' ? await cache.match('./index.html') : null);
    if (cached) return cached;
    try { return await network; } catch (_) { return Response.error(); }
  })());
});
