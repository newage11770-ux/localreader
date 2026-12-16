const CACHE_NAME = "localreader-shell-v8";
const SHELL_ASSETS = [
  "/",
  "/manifest.json",
  "/css/styles.css?v=7",
  "/js/auth.js?v=7",
  "/js/markdown_cleaner.js?v=7",
  "/js/chunker.js?v=7",
  "/js/audio_engine.js?v=7",
  "/js/app.js?v=7",
  "/icons/apple-touch-icon.png",
  "/icons/icon-192.png",
  "/icons/icon-512.png",
  "/icons/favicon.svg"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_ASSETS)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

function isOAuthOrAuthSensitiveUrl(url) {
  if (url.origin !== self.location.origin) return true;
  if (url.pathname.startsWith("/api/")) return true;
  if (url.pathname === "/admin" || url.pathname.startsWith("/admin/")) return true;
  if (
    url.searchParams.has("code") ||
    url.searchParams.has("error") ||
    url.searchParams.has("error_description") ||
    url.searchParams.has("access_token") ||
    url.searchParams.has("refresh_token") ||
    (url.hash && /access_token=|refresh_token=|error_description=/.test(url.hash))
  ) {
    return true;
  }
  return false;
}

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") {
    return;
  }
  const url = new URL(event.request.url);
  if (isOAuthOrAuthSensitiveUrl(url)) {
    return;
  }

  event.respondWith(
    fetch(event.request)
      .then((res) => {
        if (res && res.status === 200 && url.origin === self.location.origin) {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone)).catch(() => {});
        }
        return res;
      })
      .catch(() => caches.match(event.request))
  );
});
