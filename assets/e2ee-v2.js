// radiochan private channels: keys that change as people come and go.
//
// The invite link's secret still decides who may join, but it no longer
// unlocks the audio by itself. Every speaker makes a fresh random audio key
// and hands it to each member separately, sealed to that member's own
// one-time public key with X-Wing (X25519 together with ML-KEM-768, the
// post-quantum standard), so a future quantum computer can't open recordings
// of the exchange. The key moves forward every minute and whenever someone
// joins, and is replaced outright whenever someone leaves, so:
//   - a link that leaks later can't decrypt audio someone recorded earlier,
//   - people who leave or are removed stop getting keys,
//   - newcomers can't decrypt what was said before they arrived.
// Every exchange message is signed with a key from the link, so the server,
// which only forwards them, can't slip in keys of its own. Members can
// compare a short safety code to check they all see the same people.
//
// If anything here fails, audio carries on with the link's key, as before.
import { xwing } from "./pq.js?v=1";

const te = new TextEncoder();
const b64u = (buf) => {
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000));
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const unb64u = (str) => Uint8Array.from(atob(String(str).replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const rand = (n) => crypto.getRandomValues(new Uint8Array(n));
const hex = (b) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");

async function hkdf(raw, info, salt) {
  const k = await crypto.subtle.importKey("raw", raw, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: te.encode(salt || "radiochan v2"), info: te.encode(info) }, k, 256));
}
// one step forward for an audio key; the worker does the same
export const ratchet = (raw) => hkdf(raw, "ratchet");

const GRACE_MS = 4000;      // how long a newcomer has to say hello before we assume an older version
// Pages opened before this version still use the link key alone. Until this
// date someone like that makes the channel fall back to the link key, so
// they still hear. After it they're simply left out of the new keys, so a
// stranger who learns a channel's code can't push everyone back.
const OLD_PAGES_UNTIL = Date.parse("2026-12-20T00:00:00Z");
const ROTATE_MS = 60000;    // the key moves forward this often while you speak
const SWITCH_MAX_MS = 1500; // after a leave, wait at most this long for everyone to have the new key

export async function createKeys({ code, master, send, worker, onChange }) {
  const macKey = await crypto.subtle.importKey("raw", await hkdf(master, "e2e auth", "radiochan " + code), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
  const sign = async (parts) => b64u(await crypto.subtle.sign("HMAC", macKey, te.encode(parts.join("|"))));
  const check = async (parts, mac) => {
    try { return await crypto.subtle.verify("HMAC", macKey, unb64u(mac), te.encode(parts.join("|"))); } catch { return false; }
  };

  const kp = xwing.keygen();
  const pubB64 = b64u(kp.publicKey);
  let myId = "";
  let peers = new Map();        // id -> { pub }
  let visible = new Map();      // id -> first seen (ms)
  let speaking = false;
  let chain = null;             // the key you send with: { tag, gen, raw }
  let next = null;              // a replacement waiting on everyone: { chain, waiting:Set, timer }
  const given = new Set();      // members who have your current chain
  let rotateTimer = null;
  let failed = false;
  let lastShown = "";
  const asked = new Map();      // "id|tag" -> last time a member asked for a key again
  const reported = new Map();   // tag -> bad reports
  const misses = new Map();     // tag -> times we asked for it since it last arrived
  let openFails = 0;
  // something keeps going wrong on this device: everyone goes back to the link key
  async function giveUp() {
    if (failed) return;
    failed = true;
    out({ k: "fail", mac: await sign(["fail", code, myId]) });
    sync();
  }
  let sendLegacy = true;        // what the worker currently sends

  const post = (m) => { try { worker.postMessage(m); } catch {} };
  const out = (m) => send(m);

  async function hello(to) {
    if (!myId) return;
    const mac = await sign(["hi", code, myId, pubB64]);
    out(to ? { k: "hi", to, pub: pubB64, mac, re: 1 } : { k: "hi", pub: pubB64, mac });
  }

  // seal a chain for one member
  async function wrap(id, c) {
    const p = peers.get(id);
    if (!p) return null;
    const { cipherText, sharedSecret } = xwing.encapsulate(p.pub);
    const kk = await crypto.subtle.importKey("raw", await hkdf(sharedSecret, "wrap " + myId + " " + id), "AES-GCM", false, ["encrypt"]);
    const iv = rand(12);
    const body = new Uint8Array(37);
    body.set(c.tag); body[4] = c.gen; body.set(c.raw, 5);
    const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, kk, body));
    const box = new Uint8Array(12 + sealed.length);
    box.set(iv); box.set(sealed, 12);
    const ct = b64u(cipherText), bx = b64u(box);
    return { to: id, k: "key", ct, box: bx, mac: await sign(["key", code, myId, id, ct, bx]) };
  }
  async function giveTo(ids, c) {
    const list = [];
    for (const id of ids) {
      try { const m = await wrap(id, c); if (m) list.push(m); } catch (e) { console.warn("key wrap failed", e); }
    }
    for (let i = 0; i < list.length; i += 60) out({ batch: list.slice(i, i + 60) });
    return list.map((m) => m.to);
  }

  const ready = (id) => peers.has(id) && visible.has(id);
  // Everyone you can see has said hello, or only just arrived.
  function allNew() {
    const now = Date.now();
    if (now > OLD_PAGES_UNTIL) return true;
    for (const [id, since] of visible) if (!peers.has(id) && now - since >= GRACE_MS) return false;
    return true;
  }

  function sync() {
    const v2 = !failed && speaking && !!chain && allNew();
    const legacy = !v2;
    if (legacy !== sendLegacy || !legacy) {
      sendLegacy = legacy;
      post({ t: "send", chain: legacy ? null : { tag: chain.tag, gen: chain.gen, raw: chain.raw } });
    }
    show();
  }

  async function code8() {
    const ids = [myId, ...[...visible.keys()].filter((id) => peers.has(id))];
    const pubs = ids.map((id) => (id === myId ? pubB64 : b64u(peers.get(id).pub))).sort();
    const d = new Uint8Array(await crypto.subtle.sign("HMAC", macKey, te.encode("safety|" + pubs.join(","))));
    const n = ((d[0] << 24) >>> 0) + (d[1] << 16) + (d[2] << 8) + d[3];
    const s = String(n % 100000000).padStart(8, "0");
    return s.slice(0, 4) + " " + s.slice(4);
  }
  let recheck = null;
  async function show() {
    const now = Date.now();
    let all = !failed && !!myId;
    let soonest = Infinity;
    for (const [id, since] of visible) {
      if (peers.has(id)) continue;
      if (now - since < GRACE_MS) { all = false; soonest = Math.min(soonest, GRACE_MS - (now - since) + 50); }
      else if (now <= OLD_PAGES_UNTIL) all = false; // an older page: the link key is in use
      // after the cut-off they just don't get keys, and the rest stay on new ones
    }
    if (soonest < Infinity && !recheck) recheck = setTimeout(() => { recheck = null; sync(); }, soonest);
    const info = { v2: all, code: all ? await code8() : "" };
    const key = info.v2 + info.code;
    if (key !== lastShown) { lastShown = key; try { onChange(info); } catch {} }
  }

  async function fresh() {
    return { tag: rand(4), gen: 0, raw: rand(32) };
  }
  async function step() {
    if (!chain) return;
    chain = { tag: chain.tag, gen: (chain.gen + 1) & 255, raw: await ratchet(chain.raw) };
    sync();
  }

  async function startSpeaking() {
    chain = await fresh();
    given.clear();
    const ids = [...visible.keys()].filter(ready);
    sync();
    for (const id of await giveTo(ids, chain)) given.add(id);
    clearInterval(rotateTimer);
    rotateTimer = setInterval(step, ROTATE_MS);
  }
  function stopSpeaking() {
    chain = null; next = null; given.clear();
    clearInterval(rotateTimer); rotateTimer = null;
    sync();
  }

  // someone left: a new key for everyone still here
  async function replace() {
    if (!chain) return;
    const c = await fresh();
    const ids = [...visible.keys()].filter(ready);
    const sent = await giveTo(ids, c);
    const waiting = new Set(sent);
    const done = () => {
      if (!next || next.chain !== c) return;
      clearTimeout(next.timer);
      next = null;
      chain = c;
      // everyone reachable now got it, either in the first round or on arrival
      given.clear();
      for (const id of visible.keys()) if (ready(id)) given.add(id);
      sync();
    };
    if (next) clearTimeout(next.timer);
    next = { chain: c, waiting, done, timer: setTimeout(done, SWITCH_MAX_MS) };
    if (!waiting.size) done();
  }

  // a member just became reachable: move the key forward and hand it over
  async function welcome(id) {
    if (!chain || given.has(id)) return;
    if (next) { next.waiting.delete(id); }
    await step();
    given.add(id);
    await giveTo([id], chain);
    if (next) await giveTo([id], next.chain);
  }

  // one change at a time, in the order they arrive
  let queue = Promise.resolve();
  const run = (fn) => (queue = queue.then(fn).catch((e) => console.warn("e2e", e)));

  const api = {
    async start(id) {
      myId = id;
      peers = new Map();
      given.clear();
      lastShown = "";
      if (speaking) await startSpeaking();
      await hello();
      sync();
    },
    stop() {
      myId = "";
      peers = new Map();
      visible = new Map();
      stopSpeaking();
    },
    // the people in the channel, not counting you
    async members(ids) {
      const now = Date.now();
      const nowSet = new Set(ids);
      let left = false;
      for (const id of [...visible.keys()]) if (!nowSet.has(id)) { visible.delete(id); peers.delete(id); if (given.delete(id)) left = true; }
      const added = [];
      for (const id of ids) if (!visible.has(id)) { visible.set(id, now); if (peers.has(id)) added.push(id); }
      // hellos from people who never showed up, or already left
      for (const [id, p] of peers) if (!visible.has(id) && now - p.at > 30000) peers.delete(id);
      if (left) await replace();
      for (const id of added) await welcome(id);
      sync();
    },
    async speaking(on) {
      on = !!on;
      if (on === speaking) return;
      speaking = on;
      if (on && myId) await startSpeaking(); else if (!on) stopSpeaking();
    },
    async onMessage(m) {
      if (!myId || !m || typeof m.from !== "string" || m.from === myId) return;
      const from = m.from;
      if (m.k === "hi") {
        if (typeof m.pub !== "string" || !(await check(["hi", code, from, m.pub], m.mac))) return;
        let pub;
        try { pub = unb64u(m.pub); } catch { return; }
        if (pub.length !== 1216) return;
        const had = peers.get(from);
        if (had && b64u(had.pub) === m.pub) { if (!m.re) await hello(from); return; }
        peers.set(from, { pub, at: Date.now() });
        given.delete(from);
        if (!m.re) await hello(from);
        if (visible.has(from)) await welcome(from);
        sync();
      } else if (m.k === "key") {
        if (typeof m.ct !== "string" || typeof m.box !== "string") return;
        if (!(await check(["key", code, from, myId, m.ct, m.box], m.mac))) return;
        try {
          const ss = xwing.decapsulate(unb64u(m.ct), kp.secretKey);
          const kk = await crypto.subtle.importKey("raw", await hkdf(ss, "wrap " + from + " " + myId), "AES-GCM", false, ["decrypt"]);
          const box = unb64u(m.box);
          const body = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: box.subarray(0, 12) }, kk, box.subarray(12)));
          if (body.length !== 37) return;
          const tag = body.slice(0, 4);
          post({ t: "rk", tag, gen: body[4], raw: body.slice(5) });
          const t = b64u(tag);
          misses.delete(t);
          out({ k: "ok", to: from, tag: t, mac: await sign(["ok", code, myId, from, t]) });
        } catch (e) { console.warn("key open failed", e); if (++openFails >= 2) await giveUp(); }
      } else if (m.k === "ok") {
        if (!next || typeof m.tag !== "string" || m.tag !== b64u(next.chain.tag)) return;
        if (!(await check(["ok", code, from, myId, m.tag], m.mac))) return;
        next.waiting.delete(from);
        if (!next.waiting.size) next.done();
      } else if (m.k === "need") {
        // a member couldn't find your key: send it again, at most every few seconds
        if (!chain || typeof m.tag !== "string" || !ready(from)) return;
        if (m.tag !== b64u(chain.tag) && !(next && m.tag === b64u(next.chain.tag))) return;
        if (!(await check(["need", code, from, m.tag], m.mac))) return;
        const k = from + "|" + m.tag, now = Date.now();
        if (now - (asked.get(k) || 0) < 3000) return;
        asked.set(k, now);
        given.add(from);
        await giveTo([from], next && m.tag === b64u(next.chain.tag) ? next.chain : chain);
      } else if (m.k === "fail") {
        if (!(await check(["fail", code, from], m.mac))) return;
        failed = true;
        sync();
      }
    },
    // notes from the audio worker
    async onWorker(d) {
      if (!d || !myId) return;
      if (d.t === "miss" && d.tag) {
        const t = b64u(d.tag);
        const n = (misses.get(t) || 0) + 1;
        misses.set(t, n);
        if (n >= 6) return giveUp(); // about ten seconds of asking with nothing arriving
        out({ k: "need", tag: t, mac: await sign(["need", code, myId, t]) });
      } else if (d.t === "bad" && d.tag) {
        // a key that keeps failing: give up on new keys for this visit
        const t = b64u(d.tag);
        const n = (reported.get(t) || 0) + 1;
        reported.set(t, n);
        if (n >= 2) await giveUp();
      }
    },
  };
  return {
    start: (id) => run(() => api.start(id)),
    stop: () => run(() => api.stop()),
    members: (ids) => run(() => api.members(ids)),
    speaking: (on) => run(() => api.speaking(on)),
    onMessage: (m) => run(() => api.onMessage(m)),
    onWorker: (d) => run(() => api.onWorker(d)),
    status: () => ({ v2: lastShown.startsWith("true"), failed, speaking, peers: peers.size, visible: visible.size, chain: chain && { tag: hex(chain.tag), gen: chain.gen } }),
  };
}
