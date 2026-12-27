/* 手机摄像头 · Service Worker：联网优先、断网回退缓存（页面外壳），保证更新能立刻生效 */
const CACHE = 'pcam-v5';
const ASSETS = [
  './',
  './index.html',
  './cam.html',
  './style.css',
  './common.js',
  './cam.js',
  './viewer.js',
  './vendor/peerjs.min.js',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/apple-touch-icon.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE).then((c) => c.addAll(ASSETS)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  let url;
  try { url = new URL(req.url); } catch (err) { return; }
  if (url.origin !== location.origin) return;

  // 统一按 origin + pathname 存取缓存，忽略 ?v= 查询串，避免旧 JS 在弱网下串版本
  const cacheKey = new Request(url.origin + url.pathname);
  e.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(cacheKey, copy)).catch(() => {});
        }
        return res;
      })
      .catch(() => caches.match(cacheKey).then((hit) => hit || Response.error()))
  );
});