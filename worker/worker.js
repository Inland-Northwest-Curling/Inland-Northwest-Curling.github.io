/* INWCC site editor: the Cloudflare Worker that saves the editors' changes to the repository.
   One file, no build step: pasted into the Cloudflare dashboard's editor (SETUP.md).

   The site (GitHub Pages) reads its content from content/site.json. Editors sign in on the site with Google;
   the page sends their Google ID token with each request here. This Worker:
   1. accepts only requests from the Pages origin (and http://127.0.0.1 for local testing) - CORS and an Origin check;
   2. verifies the Google ID token itself: RS256 signature against Google's published keys (JWKS), aud = GOOGLE_CLIENT_ID,
      iss = accounts.google.com, not expired, email verified;
   3. looks the editor up in content/editors.json, read fresh from the repository on every request (so a removed
      editor loses access at once). The repository is public, so the list holds no emails: each entry is
      { name, id, admin }, id = HMAC-SHA-256 of the lower-cased, trimmed email keyed with the secret EDITOR_SALT (hex).
      HMAC, not a plain SHA-256: with a plain hash anyone could test a guessed address (a club member's) against the
      public list; without the salt they can't. The address in the secret FIRST_ADMIN_EMAIL is always an admin, listed
      or not, so the list can start empty. Admins alone may change the list; at least one admin always remains (the
      first admin counts);
   4. commits the change with a GitHub App installation token (the app's JWT signed here with WebCrypto, exchanged for
      a one-hour token limited to this repository's contents), one commit per save, message "Edit by <name>: <what>" -
      the editor's name from the list, never an email;
   5. writes only inside content/ (commitFile refuses any other path), so editors can never change the site's code;
   6. refuses a save whose base version (the file's blob SHA when the editor loaded it) is no longer the current one:
      409, and the page merges its edits with the latest and saves again - nothing is silently overwritten. The SHA is also handed to GitHub, which
      refuses the write itself if the file changed between the check and the commit.

   Endpoints (JSON; every one needs "Authorization: Bearer <Google ID token>"):
     GET  /session  -> { name, id, admin, site: { sha, content }, editors: { sha, list, firstAdmin } | null (non-admins) }
     PUT  /site     { baseSha, content }  -> { sha, commit }               any editor
     PUT  /editors  { baseSha, editors }  -> { sha, commit, list }         admins only; each entry { id, name, admin }
                                                                            or, new, { email, name, admin } (hashed here)
     POST /image    { name, type, data }  -> { path, commit }              any editor; data is base64, saved as content/images/...
   Errors: { error, message } with 400 bad request, 401 sign in again, 403 not allowed, 409 changed since loaded,
   413 too large, 500 not set up, 502 GitHub failed.

   Secrets (dashboard: Settings > Variables and Secrets): GITHUB_APP_ID, GITHUB_INSTALLATION_ID, GITHUB_APP_PRIVATE_KEY,
   GOOGLE_CLIENT_ID, FIRST_ADMIN_EMAIL, EDITOR_SALT. Free tier: no KV, no paid features; module-level caches (Google's
   keys, the installation token, the HMAC key) live as long as the isolate does. */

/* Where the editor commits, and the site's addresses allowed to call it: its own domain (www forwards to it) and GitHub's. */
const GITHUB_OWNER = "Inland-Northwest-Curling";
const GITHUB_REPO = "Inland-Northwest-Curling.github.io";
const GITHUB_BRANCH = "main";
const ALLOWED_ORIGINS = ["https://inwcurling.com", "https://inland-northwest-curling.github.io"];

const GOOGLE_JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const GOOGLE_ISSUERS = ["accounts.google.com", "https://accounts.google.com"];
const GITHUB_API = "https://api.github.com";
const SITE_PATH = "content/site.json";
const EDITORS_PATH = "content/editors.json";
/* The only paths this Worker ever writes: the two JSON files and images it names itself. */
const WRITABLE = /^content\/(site\.json|editors\.json|images\/[a-z0-9][a-z0-9-]{0,80}\.(jpg|png|gif|webp))$/;
const LOCAL_ORIGIN = /^http:\/\/127\.0\.0\.1(:\d{1,5})?$/;
const MAX_SITE_BYTES = 1_000_000;    // site.json is ~22 KB today
const MAX_IMAGE_BYTES = 3_000_000;   // after the page's resize (1600 px long side) images are well under 1 MB
const MAX_EDITORS = 200;
const CLOCK_SKEW_S = 60;             // tolerance on the token's exp / iat, seconds
const IMAGE_TYPES = { "image/jpeg": "jpg", "image/png": "png", "image/gif": "gif", "image/webp": "webp" };

export default {
  async fetch(req, env) {
    const origin = req.headers.get("Origin") || "";
    const allowed = ALLOWED_ORIGINS.includes(origin) || LOCAL_ORIGIN.test(origin);
    const cors = allowed ? {
      "Access-Control-Allow-Origin": origin, "Vary": "Origin",
      "Access-Control-Allow-Methods": "GET, PUT, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Authorization, Content-Type", "Access-Control-Max-Age": "86400"
    } : { "Vary": "Origin" };
    if (!allowed) return json({ error: "origin", message: "This origin may not use the editor." }, 403, cors);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    try {
      const route = req.method + " " + new URL(req.url).pathname;
      const handler = ROUTES[route];
      if (!handler) return json({ error: "not-found", message: "No such endpoint." }, 404, cors);
      const out = await handler(req, env);
      return json(out, 200, cors);
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.code, message: e.message, ...e.extra }, e.status, cors);
      console.error(e && e.stack || e);
      return json({ error: "internal", message: "The editor service failed. Try again." }, 500, cors);
    }
  }
};

class HttpError extends Error {
  constructor(status, code, message, extra = {}) { super(message); this.status = status; this.code = code; this.extra = extra; }
}
function json(body, status, headers) {
  return new Response(JSON.stringify(body), { status, headers: { ...headers, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
}

//==== ROUTES ====

const ROUTES = {
  async "GET /session"(req, env) {
    const who = await signedIn(req, env);
    const site = await getFile(env, SITE_PATH);
    if (!site) throw new HttpError(502, "github", SITE_PATH + " is missing from the repository.");
    return { name: who.name, id: who.id, admin: who.admin, site: { sha: site.sha, content: JSON.parse(site.text) },
      editors: who.admin ? { sha: who.editorsSha, list: who.editors, firstAdmin: !!firstAdminEmail(env) } : null };
  },

  async "PUT /site"(req, env) {
    const who = await signedIn(req, env);
    const body = await readJson(req, MAX_SITE_BYTES + 10_000);
    const problem = siteProblem(body.content);
    if (problem) throw new HttpError(400, "invalid", "The content wasn't saved: " + problem + ".");
    const text = JSON.stringify(body.content, null, 2) + "\n";
    if (utf8(text).length > MAX_SITE_BYTES) throw new HttpError(413, "too-large", "The site's content is over 1 MB.");
    const current = await getFile(env, SITE_PATH);
    if (!current || current.sha !== body.baseSha) throw conflict(current);
    const what = describeSite(JSON.parse(current.text), body.content);
    if (!what) return { sha: current.sha, commit: null };   // nothing changed: no empty commit
    return commitFile(env, SITE_PATH, utf8(text), `Edit by ${who.name}: ${what}`, current.sha);
  },

  async "PUT /editors"(req, env) {
    const who = await signedIn(req, env);
    if (!who.admin) throw new HttpError(403, "not-admin", "Only admins can change the editors list.");
    const body = await readJson(req, 100_000);
    const list = await normaliseEditors(body.editors, env);
    if (who.editorsSha !== body.baseSha) throw conflict({ sha: who.editorsSha });
    const what = describeEditors(who.editors, list);
    if (!what) return { sha: who.editorsSha, commit: null, list };
    const text = JSON.stringify({ editors: list }, null, 2) + "\n";
    const out = await commitFile(env, EDITORS_PATH, utf8(text), `Edit by ${who.name}: editors (${what})`, who.editorsSha);
    return { ...out, list };
  },

  async "POST /image"(req, env) {
    const who = await signedIn(req, env);
    const body = await readJson(req, Math.ceil(MAX_IMAGE_BYTES * 4 / 3) + 10_000);
    const ext = IMAGE_TYPES[body.type];
    if (!ext) throw new HttpError(400, "invalid", "Images must be JPEG, PNG, GIF or WebP.");
    let bytes;
    try { bytes = fromBase64(String(body.data || "")); } catch (e) { throw new HttpError(400, "invalid", "The image data is damaged."); }
    if (bytes.length > MAX_IMAGE_BYTES) throw new HttpError(413, "too-large", "Images must be under 3 MB.");
    if (!matchesType(bytes, ext)) throw new HttpError(400, "invalid", "The file isn't the image type it claims to be.");
    // The name: the date, the file's own name made safe, and a random tag so two uploads never collide.
    const stem = String(body.name || "image").toLowerCase().replace(/\.[a-z0-9]+$/, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "image";
    const tag = [...crypto.getRandomValues(new Uint8Array(3))].map(b => b.toString(16).padStart(2, "0")).join("");
    const path = `content/images/${new Date().toISOString().slice(0, 10)}-${stem}-${tag}.${ext}`;
    const out = await commitFile(env, path, bytes, `Edit by ${who.name}: add image ${path.slice(15)}`, null);
    return { path, commit: out.commit };
  }
};

/* The signed-in editor: the token verified, then the email's id looked up in the editors list (the first admin is
   an admin whether listed or not). Returns { name, id, admin, editors (the list as stored), editorsSha }. */
async function signedIn(req, env) {
  const m = /^Bearer\s+(\S+)$/.exec(req.headers.get("Authorization") || "");
  if (!m) throw new HttpError(401, "signin", "Sign in with Google to edit.");
  let token;
  try { token = await verifyGoogleIdToken(m[1], env.GOOGLE_CLIENT_ID); }
  catch (e) { throw new HttpError(401, "signin", "Your sign-in has expired or isn't valid. Sign in again."); }
  const id = await editorId(token.email, env);
  const file = await getFile(env, EDITORS_PATH);
  let editors = [];
  try { editors = file ? JSON.parse(file.text).editors : []; } catch (e) { editors = []; }
  if (!Array.isArray(editors)) editors = [];
  editors = editors.filter(x => isObj(x) && typeof x.id === "string").map(x => ({ name: cleanName(x.name) || "Editor", id: x.id, admin: x.admin === true }));
  const me = editors.find(x => x.id === id);
  const first = token.email === firstAdminEmail(env);
  if (!me && !first) throw new HttpError(403, "not-editor", token.email + " isn't on the editors list. Ask a club admin to add you.");
  const name = me ? me.name : cleanName(token.givenName) || "First admin";
  return { name, id, admin: first || me.admin, editors, editorsSha: file ? file.sha : null };
}
const firstAdminEmail = env => String(env.FIRST_ADMIN_EMAIL || "").trim().toLowerCase();
/* A name as typed by an admin, made safe for a commit message: one line, at most 60 characters. */
const cleanName = n => typeof n === "string" ? n.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 60) : "";

/* An editor's id: HMAC-SHA-256(EDITOR_SALT, lower-cased trimmed email), hex. The key is imported once per isolate. */
let saltKey = { salt: null, key: null };
async function editorId(email, env) {
  if (!env.EDITOR_SALT) throw new HttpError(500, "setup", "The editor service isn't set up (EDITOR_SALT is missing).");
  if (saltKey.salt !== env.EDITOR_SALT)
    saltKey = { salt: env.EDITOR_SALT, key: await crypto.subtle.importKey("raw", utf8(env.EDITOR_SALT), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]) };
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", saltKey.key, utf8(email.trim().toLowerCase())));
  return [...mac].map(b => b.toString(16).padStart(2, "0")).join("");
}

function conflict(current) {
  return new HttpError(409, "conflict", "Someone else saved changes after you opened the editor. Load the latest version first.", { sha: current ? current.sha : null });
}

async function readJson(req, maxBytes) {
  const text = await req.text();
  if (text.length > maxBytes) throw new HttpError(413, "too-large", "The request is too large.");
  try { const v = JSON.parse(text); if (v && typeof v === "object") return v; } catch (e) {}
  throw new HttpError(400, "invalid", "The request isn't valid JSON.");
}

//==== CONTENT CHECKS ====

const isObj = v => v !== null && typeof v === "object" && !Array.isArray(v);

/* What the page needs to render at all; returns what's wrong, or "" when the content is usable. */
function siteProblem(c) {
  if (!isObj(c)) return "it isn't an object";
  if (!isObj(c.site) || !isObj(c.site.theme) || !isObj(c.site.venue) || !Array.isArray(c.site.social)) return "the club details are incomplete";
  if (!Array.isArray(c.pages) || !c.pages.length) return "there must be at least one page";
  const slugs = new Set();
  for (const p of c.pages) {
    if (!isObj(p) || typeof p.slug !== "string" || !/^[a-z0-9-]{1,80}$/.test(p.slug) || typeof p.type !== "string" || !Array.isArray(p.sections)) return "a page is malformed";
    if (slugs.has(p.slug)) return "two pages share the address #" + p.slug;
    slugs.add(p.slug);
  }
  for (const k of ["news", "events", "rates", "minutes", "press"])
    if (!Array.isArray(c[k]) || !c[k].every(isObj)) return "the " + k + " list is malformed";
  if ("schedule" in c && !Array.isArray(c.schedule)) return "the schedule list is malformed";   // retired: the schedule is worked out from events
  return "";
}

/* "<what>" of the commit message: the parts of the site that changed, pages named by title. "" when nothing did. */
const PART_NAMES = { site: "club details", news: "news", events: "events", schedule: "schedule", rates: "rates", minutes: "minutes", press: "press links", pageTypes: "page types" };
function describeSite(before, after) {
  const parts = [];
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  for (const k of new Set([...Object.keys(before || {}), ...Object.keys(after)])) {
    const a = before ? before[k] : undefined, b = after[k];
    if (same(a, b)) continue;
    if (k === "pages" && Array.isArray(a)) {
      const old = new Map(a.map(p => [p.slug, p]));
      const added = b.filter(p => !old.has(p.slug)), removed = a.filter(p => !b.some(q => q.slug === p.slug));
      const edited = b.filter(p => old.has(p.slug) && !same(old.get(p.slug), p));
      const kept = b.filter(p => old.has(p.slug)).map(p => p.slug), oldKept = a.filter(p => kept.includes(p.slug)).map(p => p.slug);
      if (added.length) parts.push("added page " + added.map(p => p.title || p.slug).join(", "));
      if (removed.length) parts.push("removed page " + removed.map(p => p.title || p.slug).join(", "));
      if (edited.length) parts.push("page " + edited.map(p => p.title || p.slug).join(", "));
      if (!same(kept, oldKept)) parts.push("menu order");
      continue;
    }
    let name = PART_NAMES[k] || k;
    if (Array.isArray(a) && Array.isArray(b) && a.length !== b.length) name += ` (${b.length > a.length ? "+" : ""}${b.length - a.length})`;
    parts.push(name);
  }
  const s = parts.join("; ");
  return s.length > 200 ? s.slice(0, 197) + "..." : s;
}

/* The editors list made canonical, or 400 with why not. Kept entries come as { id, name, admin }; new ones as
   { email, name, admin }, the email turned into its id here and dropped - no email is ever stored. */
const EMAIL = /^[^@\s"<>]+@[^@\s"<>]+\.[^@\s"<>]+$/;
async function normaliseEditors(list, env) {
  if (!Array.isArray(list)) throw new HttpError(400, "invalid", "The editors list is malformed.");
  if (list.length > MAX_EDITORS) throw new HttpError(400, "invalid", "At most " + MAX_EDITORS + " editors.");
  const out = [], seen = new Set();
  for (const x of list) {
    if (!isObj(x)) throw new HttpError(400, "invalid", "The editors list is malformed.");
    const name = cleanName(x.name);
    if (!name) throw new HttpError(400, "invalid", "Every editor needs a name.");
    let id;
    if (typeof x.email === "string") {
      const email = x.email.trim().toLowerCase();
      if (!EMAIL.test(email) || email.length > 254) throw new HttpError(400, "invalid", `The email for ${name} isn't an email address.`);
      id = await editorId(email, env);
    } else if (typeof x.id === "string" && /^[0-9a-f]{64}$/.test(x.id)) id = x.id;
    else throw new HttpError(400, "invalid", "The editors list is malformed.");
    if (seen.has(id)) throw new HttpError(400, "invalid", name + " is already on the list (the same email twice).");
    seen.add(id); out.push({ name, id, admin: x.admin === true });
  }
  if (!out.some(x => x.admin) && !firstAdminEmail(env)) throw new HttpError(400, "last-admin", "At least one editor must stay an admin.");
  return out;
}

/* "<what>" of an editors commit, by name: "added Sam as admin; Jo made admin; removed Pat". */
function describeEditors(before, after) {
  const old = new Map(before.map(x => [x.id, x]));
  const now = new Map(after.map(x => [x.id, x]));
  const parts = [];
  for (const [id, x] of now) {
    const o = old.get(id);
    if (!o) parts.push("added " + x.name + (x.admin ? " as admin" : ""));
    else {
      if (o.name !== x.name) parts.push(o.name + " renamed " + x.name);
      if (o.admin !== x.admin) parts.push(x.name + (x.admin ? " made admin" : " no longer admin"));
    }
  }
  for (const [id, o] of old) if (!now.has(id)) parts.push("removed " + o.name);
  return parts.join("; ").slice(0, 300);
}

/* The first bytes of each image type, so a renamed file of another kind is refused. */
function matchesType(b, ext) {
  const at = (i, ...v) => v.every((x, j) => b[i + j] === x);
  if (ext === "jpg") return at(0, 0xff, 0xd8, 0xff);
  if (ext === "png") return at(0, 0x89, 0x50, 0x4e, 0x47);
  if (ext === "gif") return at(0, 0x47, 0x49, 0x46, 0x38);
  if (ext === "webp") return at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50);
  return false;
}

//==== GOOGLE SIGN-IN ====

/* Google's signing keys, kept as long as Google's Cache-Control says (hours); fetched again once when a token names a
   key not in them (Google rotated), at most once a minute. */
let googleKeys = { byKid: new Map(), until: 0, fetched: 0 };
async function googleKey(kid) {
  const now = Date.now();
  if (now > googleKeys.until || (!googleKeys.byKid.has(kid) && now - googleKeys.fetched > 60_000)) {
    const res = await fetch(GOOGLE_JWKS_URL);
    if (!res.ok) throw new Error("Google keys unavailable: " + res.status);
    const maxAge = +((/max-age=(\d+)/.exec(res.headers.get("Cache-Control") || "") || [])[1] || 3600);
    const byKid = new Map();
    for (const jwk of (await res.json()).keys || [])
      if (jwk.kty === "RSA" && jwk.kid) byKid.set(jwk.kid, await crypto.subtle.importKey("jwk", { kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
        { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]));
    googleKeys = { byKid, until: now + maxAge * 1000, fetched: now };
  }
  return googleKeys.byKid.get(kid);
}

/* Returns { email (lower-cased), givenName } if it is a valid Google ID token for this site's client ID; throws otherwise. */
async function verifyGoogleIdToken(token, clientId) {
  if (!clientId) throw new Error("GOOGLE_CLIENT_ID isn't set");
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("not a JWT");
  const header = JSON.parse(new TextDecoder().decode(fromBase64Url(parts[0])));
  if (header.alg !== "RS256" || typeof header.kid !== "string") throw new Error("unexpected algorithm");
  const key = await googleKey(header.kid);
  if (!key) throw new Error("unknown key");
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, fromBase64Url(parts[2]), new TextEncoder().encode(parts[0] + "." + parts[1]));
  if (!ok) throw new Error("bad signature");
  const p = JSON.parse(new TextDecoder().decode(fromBase64Url(parts[1])));
  const now = Date.now() / 1000;
  if (!GOOGLE_ISSUERS.includes(p.iss)) throw new Error("wrong issuer");
  if (p.aud !== clientId) throw new Error("wrong audience");
  if (typeof p.exp !== "number" || p.exp + CLOCK_SKEW_S < now) throw new Error("expired");
  if (typeof p.iat === "number" && p.iat - CLOCK_SKEW_S > now) throw new Error("issued in the future");
  if (typeof p.email !== "string" || !(p.email_verified === true || p.email_verified === "true")) throw new Error("no verified email");
  return { email: p.email.trim().toLowerCase(), givenName: p.given_name || p.name || "" };
}

//==== GITHUB ====

/* The installation token, kept until 5 minutes before GitHub says it expires (it lasts an hour). */
let installation = { token: "", until: 0 };
async function installationToken(env) {
  if (installation.token && Date.now() < installation.until) return installation.token;
  const res = await fetch(`${GITHUB_API}/app/installations/${env.GITHUB_INSTALLATION_ID}/access_tokens`, {
    method: "POST",
    headers: { ...GH_HEADERS, Authorization: "Bearer " + await appJwt(env) },
    // Narrowed to this one repository's contents, whatever else the app may later be granted.
    body: JSON.stringify({ repositories: [GITHUB_REPO], permissions: { contents: "write" } })
  });
  if (!res.ok) throw new HttpError(502, "github", "GitHub refused the app's sign-in (" + res.status + "). See SETUP.md.");
  const out = await res.json();
  installation = { token: out.token, until: Date.parse(out.expires_at) - 5 * 60_000 };
  return installation.token;
}

/* The GitHub App's JWT: RS256 over { iat, exp (10 minutes at most; 9 used), iss: app ID }, signed with its private key. */
async function appJwt(env) {
  const now = Math.floor(Date.now() / 1000);
  const enc = o => toBase64Url(utf8(JSON.stringify(o)));
  const unsigned = enc({ alg: "RS256", typ: "JWT" }) + "." + enc({ iat: now - 60, exp: now + 540, iss: String(env.GITHUB_APP_ID) });
  const key = await crypto.subtle.importKey("pkcs8", pemToPkcs8(env.GITHUB_APP_PRIVATE_KEY), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, utf8(unsigned));
  return unsigned + "." + toBase64Url(new Uint8Array(sig));
}

/* GitHub hands out PKCS#1 keys ("BEGIN RSA PRIVATE KEY"); WebCrypto imports only PKCS#8, so a PKCS#1 key is wrapped in
   PKCS#8's DER envelope (version 0, the rsaEncryption algorithm, the key as an octet string). A PKCS#8 key
   ("BEGIN PRIVATE KEY") passes through. Accepts a key pasted with literal "\n"s. */
function pemToPkcs8(pem) {
  pem = String(pem || "").replace(/\\n/g, "\n");
  const pkcs1 = pem.includes("BEGIN RSA PRIVATE KEY");
  const der = fromBase64(pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, ""));
  if (!pkcs1) return der;
  const len = n => n < 128 ? [n] : n < 256 ? [0x81, n] : n < 65536 ? [0x82, n >> 8, n & 255] : [0x83, n >> 16, (n >> 8) & 255, n & 255];
  const algo = [0x02, 0x01, 0x00, 0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00];
  const octet = [0x04, ...len(der.length)];
  const inner = algo.length + octet.length + der.length;
  const out = new Uint8Array([0x30, ...len(inner), ...algo, ...octet, ...der]);
  return out;
}

const GH_HEADERS = { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "inwcc-site-editor" };
async function gh(env, method, path, body) {
  return fetch(GITHUB_API + path, {
    method, headers: { ...GH_HEADERS, Authorization: "Bearer " + await installationToken(env) },
    body: body ? JSON.stringify(body) : undefined
  });
}
const contentsUrl = (env, path) => `/repos/${GITHUB_OWNER}/${GITHUB_REPO}/contents/${path}`;

/* A file on the branch: its blob SHA and its text, or null if it isn't there. */
async function getFile(env, path) {
  const res = await gh(env, "GET", contentsUrl(env, path) + "?ref=" + encodeURIComponent(GITHUB_BRANCH));
  if (res.status === 404) return null;
  if (!res.ok) throw new HttpError(502, "github", "Couldn't read " + path + " from GitHub (" + res.status + ").");
  const f = await res.json();
  return { sha: f.sha, text: new TextDecoder().decode(fromBase64(f.content || "")) };
}

/* One commit writing one file under content/. sha: the blob SHA being replaced (GitHub refuses with 409 if the file is
   no longer at it), null for a new file. Every write in this Worker goes through here, so the path check is the rule. */
async function commitFile(env, path, bytes, message, sha) {
  if (!WRITABLE.test(path) || path.includes("..")) throw new HttpError(403, "path", "The editor may only write inside content/.");
  const body = { message, content: toBase64(bytes), branch: GITHUB_BRANCH };
  if (sha) body.sha = sha;
  const res = await gh(env, "PUT", contentsUrl(env, path), body);
  if (res.status === 409 || (res.status === 422 && !sha)) throw conflict(null);
  if (!res.ok) throw new HttpError(502, "github", "GitHub didn't accept the save (" + res.status + ").");
  const out = await res.json();
  return { sha: out.content.sha, commit: out.commit.sha };
}

//==== BYTES ====

const utf8 = s => new TextEncoder().encode(s);
function toBase64(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
function fromBase64(b64) {
  const s = atob(b64.replace(/\s+/g, ""));
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}
const toBase64Url = bytes => toBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromBase64Url = s => fromBase64(s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "="));
