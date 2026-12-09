/* Offline for the home-screen app. The page and the club's content (content/*.json) are fetched from the network first,
   so a new version or a just-saved edit shows at once, and kept; without a connection the kept copy opens. Icons, the
   manifest, uploaded images (content/images/: each upload gets a new name, so a kept copy is never stale) and Google
   Fonts are served from the cache once fetched. Other sites' images aren't kept: they simply don't show offline.
   The editor's calls (to the Worker, another origin) and Google sign-in pass straight through.
   Raise VERSION when the files listed in SHELL change names. */
const VERSION = "inwcc-v4";
const SHELL = ["./", "content/site.json", "manifest.json", "icons/icon-192.png", "icons/icon-512.png", "icons/apple-touch-icon.png"];
const FONTS = /^https:\/\/fonts\.(googleapis|gstatic)\.com\//;

self.addEventListener("install", e => { e.waitUntil(caches.open(VERSION).then(c => c.addAll(SHELL))); self.skipWaiting(); });
self.addEventListener("activate", e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== VERSION).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
/* Network first, the kept copy when offline. key: what it's kept under (the page is kept as "./" whatever its address). */
/* Always asks the server whether there's something newer (cache: "no-cache" revalidates past GitHub Pages' 10-minute
   browser caching), so an update or a just-saved edit shows on the next load. */
const networkFirst = (req, key) => fetch(req.url, { cache: "no-cache", credentials: "same-origin" }).then(res => {
  // A page that moved (GitHub sends /admin on to /admin/): hand the browser the redirect itself - a page answered with
  // an already-followed redirect is refused (ERR_FAILED).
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
