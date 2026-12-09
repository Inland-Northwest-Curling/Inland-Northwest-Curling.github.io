/* Offline for the home-screen app. The page is fetched from the network first (so a new version shows at once)
   and kept; without a connection the kept copy opens. Icons, the manifest and Google Fonts are served from the
   cache once fetched. Other sites' images (the club's photos) aren't kept: they simply don't show offline.
   Raise VERSION when the files listed in SHELL change names. */
const VERSION = "inwcc-v1";
const SHELL = ["./", "manifest.json", "icons/icon-192.png", "icons/icon-512.png", "icons/apple-touch-icon.png"];
const FONTS = /^https:\/\/fonts\.(googleapis|gstatic)\.com\//;

self.addEventListener("install", e => { e.waitUntil(caches.open(VERSION).then(c => c.addAll(SHELL))); self.skipWaiting(); });
self.addEventListener("activate", e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== VERSION).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener("fetch", e => {
  const req = e.request;
  if (req.method !== "GET") return;
  if (req.mode === "navigate") {
    e.respondWith(fetch(req).then(res => { const copy = res.clone(); caches.open(VERSION).then(c => c.put("./", copy)); return res; })
      .catch(() => caches.match("./")));
    return;
  }
  const sameOrigin = new URL(req.url).origin === location.origin;
  if (!sameOrigin && !FONTS.test(req.url)) return;
  e.respondWith(caches.match(req).then(hit => hit || fetch(req).then(res => {
    if (res.ok || res.type === "opaque") { const copy = res.clone(); caches.open(VERSION).then(c => c.put(req, copy)); }
    return res;
  })));
});
