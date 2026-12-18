// Bump on shell changes. Never cache API or signaling traffic.
const CACHE = "ems-remote-shell-v31";
const SHELL = ["/", "/index.html", "/app.css", "/app.mjs", "/api.mjs", "/scanner.mjs", "/qr-worker.js", "/vendor/jsqr-1.4.0/jsQR.js", "/bible.mjs", "/connection.mjs", "/link-timing.mjs", "/protocol.mjs", "/manifest.webmanifest", "/icon.svg", "/icon-192.png", "/icon-512.png", "/icon-180.png"];

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith("ems-remote-shell-") && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET" || url.origin !== self.location.origin || !SHELL.includes(url.pathname) || url.search) return;
  // Start reconnecting without waiting on HTML, CSS and two levels of JS.
  // The next service worker installs its complete shell in a separate cache.
  event.respondWith(
    caches.match(event.request, { cacheName: CACHE })
      .catch(() => undefined)
      .then((hit) => hit || fetch(event.request)),
  );
});
