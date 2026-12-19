const CACHE_NAME = "iqosfree-v6.6.28";
const USER_VAULT_CACHE = "iqosfree-user-vault-preserve";

const ASSETS_TO_CACHE = [
  "./",
  "./index.html",
  "./style.css?v=45",
  "./manifest.json?v=5",
  "./js/app.js?v=73",
  "./js/storage.js?v=24",
  "./js/utils.js?v=26",
  "./js/charts.js?v=50",
  "./assets/fonts/inter-cyrillic-ext.woff2",
  "./assets/fonts/inter-cyrillic.woff2",
  "./assets/fonts/inter-greek.woff2",
  "./assets/fonts/inter-latin.woff2",
  "./assets/fonts/outfit-latin.woff2",
  "./assets/icons/icon-192.png",
  "./assets/icons/icon-512.png",
  "./assets/icons/icon-512-maskable.png",
  "./assets/icons/shortcut-smoke.png?v=4",
  "./assets/lungs_1.webp",
  "./assets/lungs_2.webp",
  "./assets/lungs_3.webp",
  "./assets/lungs_4.webp",
  "./assets/lungs_5.webp",
];

self.addEventListener("install", (event) => {
  self.skipWaiting();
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
});

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "SKIP_WAITING") {
    self.skipWaiting();
  }
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((cacheNames) =>
        Promise.all(
          cacheNames.map((name) =>
            name !== CACHE_NAME && name !== USER_VAULT_CACHE
              ? caches.delete(name)
              : Promise.resolve()
          )
        )
      )
      .then(() => self.clients.claim())
  );
});

function fetchWithTimeout(request, timeoutMs = 450) {
  return new Promise((resolve, reject) => {
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = setTimeout(() => {
      if (controller) controller.abort();
      reject(new Error("SW network timeout"));
    }, timeoutMs);

    fetch(request, controller ? { signal: controller.signal } : undefined)
      .then((res) => {
        clearTimeout(timer);
        resolve(res);
      })
      .catch((err) => {
        clearTimeout(timer);
        reject(err);
      });
  });
}

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;

  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.endsWith("__iqosfree_vault_state__.json")) return;
  if (url.searchParams.has("wt")) return;

  const isHtmlNavigation =
    event.request.mode === "navigate" ||
    url.pathname.endsWith(".html") ||
    url.pathname.endsWith("/");

  if (isHtmlNavigation) {
    event.respondWith(
      fetchWithTimeout(new Request(event.request, { cache: "no-cache" }), 450)
        .then((response) => {
          if (response && response.ok) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
          }
          return response;
        })
        .catch(async () => {
          const exact = await caches.match(event.request);
          if (exact) return exact;
          const ignoreQuery = await caches.match(event.request, { ignoreSearch: true });
          if (ignoreQuery) return ignoreQuery;
          return caches.match("./index.html");
        })
    );
    return;
  }

  // Exact cache-first for versioned (?v=) JS/CSS, fonts, and media; offline fallback ignores query string
  event.respondWith(
    caches.match(event.request).then((exactCached) => {
      if (exactCached) return exactCached;
      return fetch(event.request)
        .then((response) => {
          if (response && response.ok) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
          }
          return response;
        })
        .catch(async () => {
          const fallback = await caches.match(event.request, { ignoreSearch: true });
          if (fallback) return fallback;
          throw new Error(`Offline cache miss: ${url.pathname}`);
        });
    })
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const targetUrl = "./";

  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clientList) => {
      for (const client of clientList) {
        if ("focus" in client) {
          client.navigate(targetUrl);
          return client.focus();
        }
      }
      return self.clients.openWindow(targetUrl);
    })
  );
});
