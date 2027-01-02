const CACHE_NAME = "iqosfree-v7.0.1";
const USER_VAULT_CACHE = "iqosfree-user-vault-preserve";

const ASSETS_TO_CACHE = [
  "./",
  "./index.html",
  "./style.css?v=61",
  "./manifest.json?v=5",
  "./js/app.js?v=94",
  "./js/storage.js?v=31",
  "./js/utils.js?v=29",
  "./js/charts.js?v=56",
  "./assets/fonts/space-grotesk-700-latin.woff2",
  "./assets/fonts/ibm-plex-mono-500-cyrillic-ext.woff2",
  "./assets/fonts/ibm-plex-mono-500-cyrillic.woff2",
  "./assets/fonts/ibm-plex-mono-500-latin.woff2",
  "./assets/fonts/ibm-plex-mono-600-cyrillic-ext.woff2",
  "./assets/fonts/ibm-plex-mono-600-cyrillic.woff2",
  "./assets/fonts/ibm-plex-mono-600-latin.woff2",
  "./assets/fonts/inter-cyrillic-ext.woff2",
  "./assets/fonts/inter-cyrillic.woff2",
  "./assets/fonts/inter-latin.woff2",
  "./assets/icons/icon-192.png",
  "./assets/icons/icon-512.png",
  "./assets/icons/icon-512-maskable.png",
  "./assets/icons/shortcut-smoke.png?v=4",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) =>
      Promise.all(
        ASSETS_TO_CACHE.map((asset) =>
          fetch(new Request(asset, { cache: "no-cache" })).then((res) => {
            if (!res || !res.ok) throw new Error(`Precache failed: ${asset}`);
            return cache.put(asset, res);
          })
        )
      )
    )
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((cacheNames) =>
        Promise.all(
          cacheNames.map((name) => {
            if (name !== CACHE_NAME && name !== USER_VAULT_CACHE) {
              return caches.delete(name);
            }
            return undefined;
          })
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "SKIP_WAITING") {
    self.skipWaiting();
  }
});

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;

  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.endsWith("/__iqosfree_vault_state__.json")) return;

  if (event.request.mode === "navigate") {
    event.respondWith(
      fetch(event.request)
        .then((networkRes) => {
          if (networkRes && networkRes.ok) {
            const copy = networkRes.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put("./index.html", copy));
          }
          return networkRes;
        })
        .catch(() =>
          caches.match("./index.html").then((cached) => cached || caches.match("./"))
        )
    );
    return;
  }

  event.respondWith(
    caches.match(event.request).then((cached) => {
      if (cached) return cached;

      return fetch(event.request)
        .then((networkRes) => {
          if (networkRes && networkRes.ok && networkRes.type === "basic") {
            const copy = networkRes.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
          }
          return networkRes;
        })
        .catch(() =>
          caches.match(event.request, { ignoreSearch: true }).then((fallback) => {
            if (fallback) return fallback;
            return new Response("", { status: 504, statusText: "Offline" });
          })
        );
    })
  );
});
