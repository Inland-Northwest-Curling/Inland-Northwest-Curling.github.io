const VERSION = "inwcc-v4";
const SHELL = ["./", "content/site.json", "manifest.json", "icons/icon-192.png", "icons/icon-512.png", "icons/apple-touch-icon.png"];
const FONTS = /^https:\/\/fonts\.(googleapis|gstatic)\.com\//;

self.addEventListener("install", e => { e.waitUntil(caches.open(VERSION).then(c => c.addAll(SHELL))); self.skipWaiting(); });
self.addEventListener("activate", e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== VERSION).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
const networkFirst = (req, key) => fetch(req.url, { cache: "no-cache", credentials: "same-origin" }).then(res => {
  if (res.redirected) return Response.redirect(res.url, 302);
  if (res.ok) { const copy = res.clone(); caches.open(VERSION).then(c => c.put(key, copy)); }
  return res;
}).catch(() => caches.match(key).then(hit => hit || Response.error()));

self.addEventListener("fetch", e => {
  const req = e.request;
  if (req.method !== "GET") return;
  if (req.mode === "navigate") { e.respondWith(networkFirst(req, "./")); return; }
  const url = new URL(req.url);
  const sameOrigin = url.origin === location.origin;
  if (sameOrigin && /\/content\/[^/]+\.json$/.test(url.pathname)) { e.respondWith(networkFirst(req, url.origin + url.pathname)); return; }
  if (!sameOrigin && !FONTS.test(req.url)) return;
  e.respondWith(caches.match(req).then(hit => hit || fetch(req).then(res => {
    if (res.ok || res.type === "opaque") { const copy = res.clone(); caches.open(VERSION).then(c => c.put(req, copy)); }
    return res;
  })));
});
