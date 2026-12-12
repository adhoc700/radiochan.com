// radiochan's own file cache, kept in this browser.
//
// Files with a version in their address (style.css?v=90, app.js?v=93) never
// change, so once fetched they come straight from here: a return visit or a
// hop into a channel doesn't wait on the network for them. Pictures, emoji,
// flags and fonts come from here too, and are quietly refreshed in the
// background. Pages themselves, the room server, voice files and anything
// from another site always go to the network as before.
//
// To switch this off for everyone, replace this file with one that only calls
// self.registration.unregister().
const STATIC = "rc-static-1"; // versioned code and styles
const MEDIA = "rc-media-1"; // pictures, emoji, flags, fonts, sounds
const MEDIA_MAX = 600;

self.addEventListener("install", (e) => {
  // pages skip this worker entirely where the browser allows it
  if (e.addRoutes) {
    try {
      e.addRoutes([{ condition: { requestMode: "navigate" }, source: "network" }]);
    } catch {}
  }
  self.skipWaiting();
});

self.addEventListener("activate", (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.startsWith("rc-") && k !== STATIC && k !== MEDIA) await caches.delete(k);
    await self.clients.claim();
  })());
});

const MEDIA_RE = /\.(?:webp|png|svg|jpg|jpeg|gif|ico|woff2|mp3|ogg|opus|wav|m4a)$/i;

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET" || req.mode === "navigate" || req.headers.has("range")) return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  const p = url.pathname;
  if (!p.startsWith("/assets/") || p.startsWith("/assets/voice/")) return;
  if (/[?&]v=/.test(url.search)) e.respondWith(versioned(req, url, e));
  else if (MEDIA_RE.test(p)) e.respondWith(media(req, e));
});

const usable = (res) => res && res.ok && res.status === 200 && res.type === "basic";

// how old a kept copy can get before it's quietly checked again (the same
// ten minutes the site's host gives files); a checked copy is still served
// at once, the fresh one is used next time
const FRESH_MS = 10 * 60 * 1000;
const stale = (res) => { const d = Date.parse(res.headers.get("date") || ""); return !d || Date.now() - d > FRESH_MS; };

async function keep(cache, req, res, after) {
  if (!usable(res)) return;
  await cache.put(req, res.clone());
  if (after) await after();
}

// a versioned file: from here if we have it, otherwise fetched and kept, and
// older versions of the same file are dropped
async function versioned(req, url, e) {
  const cache = await caches.open(STATIC);
  const hit = await cache.match(req);
  const dropOld = async () => {
    for (const k of await cache.keys()) {
      const u = new URL(k.url);
      if (u.pathname === url.pathname && u.search !== url.search) await cache.delete(k);
    }
  };
  if (hit) {
    if (stale(hit)) e.waitUntil(fetch(req).then((res) => keep(cache, req, res)).catch(() => {}));
    return hit;
  }
  const res = await fetch(req);
  e.waitUntil(keep(cache, req, res, dropOld).catch(() => {}));
  return res;
}

// a picture or font: from here straight away when we have it, checked again
// in the background once it's a while old
async function media(req, e) {
  const cache = await caches.open(MEDIA);
  const hit = await cache.match(req);
  if (hit) {
    if (stale(hit)) e.waitUntil(fetch(req).then((res) => keep(cache, req, res)).catch(() => {}));
    return hit;
  }
  const res = await fetch(req);
  e.waitUntil(keep(cache, req, res, () => trim(cache)).catch(() => {}));
  return res;
}

let trimming = false;
async function trim(cache) {
  if (trimming) return;
  trimming = true;
  try {
    const keys = await cache.keys();
    for (let i = 0; i < keys.length - MEDIA_MAX; i++) await cache.delete(keys[i]);
  } finally {
    trimming = false;
  }
}
