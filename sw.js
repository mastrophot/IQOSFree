const CACHE_NAME = "iqosfree-v5.3.1";
const USER_VAULT_CACHE = "iqosfree-user-vault-preserve";

const ASSETS_TO_CACHE = [
  "./",
  "./index.html",
  "./style.css?v=16",
  "./manifest.json?v=2",
  "./js/app.js?v=17",
  "./js/storage.js?v=16",
  "./js/utils.js",
  "./js/charts.js?v=16",
  "./assets/bg-forest.webp",
  "./assets/icons/icon-192.png",
  "./assets/icons/icon-512.png",
  "./assets/icons/shortcut-smoke.png?v=2",
  "./assets/icons/shortcut-sos.png?v=2",
  "./assets/icons/shortcut-win.png?v=2",
  "./assets/tree_1.webp",
  "./assets/tree_2.webp",
  "./assets/tree_3.webp",
  "./assets/tree_4.webp",
  "./assets/tree_5.webp",
];

self.addEventListener("install", (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(ASSETS_TO_CACHE))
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

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;

  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.endsWith("__iqosfree_vault_state__.json")) return;

  const isDocumentOrScript =
    event.request.mode === "navigate" ||
    url.pathname.endsWith(".html") ||
    url.pathname.endsWith(".js") ||
    url.pathname.endsWith(".css") ||
    url.pathname.endsWith("/");

  if (isDocumentOrScript) {
    event.respondWith(
      fetch(event.request)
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

  event.respondWith(
    caches.match(event.request, { ignoreSearch: true }).then((cached) => {
      if (cached) return cached;
      return fetch(event.request).then((response) => {
        if (response && response.ok) {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
        }
        return response;
      });
    })
  );
});

self.addEventListener("notificationclick", (event) => {
  const action = event.action || "";
  event.notification.close();

  const targetUrl =
    action === "sos"
      ? "./?action=sos"
      : action === "urge_win"
        ? "./?action=urge_win"
        : "./";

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
