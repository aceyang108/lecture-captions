// Service worker：把網頁本身和程式庫存起來，沒網路也能打開。
// 改了任何檔案後，把 VERSION 加 1，使用者重新整理就會拿到新版。
const VERSION = 'lc-app-v1.0.1';
const CDN_CACHE = 'lc-cdn';
const CORE = [
  './',
  './index.html',
  './manifest.webmanifest',
  './icons/icon.svg',
  './icons/apple-touch-icon.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './js/app.js',
  './js/util.js',
  './js/store.js',
  './js/translate.js',
  './js/aggregator.js',
  './js/speech.js',
  './js/whisper.js',
  './js/whisper-worker.js',
  './js/capture-worklet.js',
  './js/s2twp.js',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(CORE)));
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) {
      if (k.startsWith('lc-app-') && k !== VERSION) await caches.delete(k);
    }
    await self.clients.claim();
  })());
});

self.addEventListener('message', (e) => { if (e.data === 'skipWaiting') self.skipWaiting(); });

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  if (url.origin === self.location.origin) {
    // 先給快取（秒開、離線可用），同時在背景更新
    e.respondWith((async () => {
      const cache = await caches.open(VERSION);
      const cached = await cache.match(req, { ignoreSearch: true });
      const net = fetch(req)
        .then((res) => { if (res && res.ok) cache.put(req, res.clone()); return res; })
        .catch(() => null);
      if (cached) { e.waitUntil(net); return cached; }
      const res = await net;
      if (res) return res;
      if (req.mode === 'navigate') return (await cache.match('./index.html')) || Response.error();
      return Response.error();
    })());
    return;
  }

  // 有版本號的 CDN 程式庫（Transformers.js、ONNX Runtime）：永久快取
  if (url.hostname === 'cdn.jsdelivr.net') {
    e.respondWith((async () => {
      const cache = await caches.open(CDN_CACHE);
      const hit = await cache.match(req);
      if (hit) return hit;
      const res = await fetch(req);
      if (res && res.ok) cache.put(req, res.clone());
      return res;
    })());
  }
  // 其他（翻譯 API、Hugging Face 模型）直接走網路；模型由 Transformers.js 自己快取
});
