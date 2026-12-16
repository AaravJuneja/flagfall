const cacheName = "flagfall-analysis-offline-v1";

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== self.location.origin ||
      (url.pathname !== "/analysis/" && !url.pathname.startsWith("/assets/"))) return;
  event.respondWith(fetch(request).catch(async (error) => {
    const response = await caches.match(url.pathname, { cacheName });
    if (response) return response;
    throw error;
  }));
});
