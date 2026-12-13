// PWA Service Worker：只缓存页面静态资源，不缓存 /api 与 /ws。
// 业务测量数据由页面写入 IndexedDB（见 localdb.js），与本缓存完全分开。

const CACHE_NAME = "afu-static-v5";
const STATIC_ASSETS = [
  "/",
  "/static/css/style.css",
  "/static/js/bundle.js",
  "/static/vendor/three.min.js",
  "/static/vendor/echarts.min.js",
  "/static/charts.html",
  "/manifest.json",
  "/icons/icon-192.png",
  "/icons/icon-512.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(STATIC_ASSETS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key)))
      )
      .then(() => self.clients.claim())
  );
});

function isCacheable(request, url) {
  if (request.method !== "GET") return false;
  if (url.origin !== self.location.origin) return false;
  if (url.pathname.startsWith("/api/") || url.pathname === "/ws") return false;
  return true;
}

function cacheKey(url) {
  return new Request(`${url.origin}${url.pathname}`);
}

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (!isCacheable(event.request, url)) return;

  if (event.request.mode === "navigate") {
    event.respondWith(
      (async () => {
        try {
          const response = await fetch(event.request);
          if (response.ok) {
            const cache = await caches.open(CACHE_NAME);
            cache.put(cacheKey(url), response.clone());
          }
          return response;
        } catch (error) {
          const cache = await caches.open(CACHE_NAME);
          return (
            (await cache.match(event.request, { ignoreSearch: true })) ||
            (await cache.match("/")) ||
            new Response("当前离线，且页面尚未缓存。请联网打开一次后再试。", {
              status: 503,
              headers: { "Content-Type": "text/plain; charset=utf-8" },
            })
          );
        }
      })()
    );
    return;
  }

  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      const cached = await cache.match(event.request, { ignoreSearch: true });
      const network = fetch(event.request)
        .then((response) => {
          if (response.ok) cache.put(cacheKey(url), response.clone());
          return response;
        })
        .catch(() => null);
      return (
        cached ||
        (await network) ||
        new Response("资源未缓存", {
          status: 504,
          headers: { "Content-Type": "text/plain; charset=utf-8" },
        })
      );
    })()
  );
});
