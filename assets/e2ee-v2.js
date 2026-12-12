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
// Chat works the same way: each person's chat key is replaced, from their next
// message on, whenever anyone joins or leaves, and handed only to the people
// there at that moment. So the server never sees a chat key, a link that leaks
// later doesn't open stored messages, people who leave can't read what's said
// after they go, and people who join only read what's said after they arrive.
// The one key a newcomer may ask for is the one that opens the pinned message,
// since the pin is part of the channel (polls are sealed with the link key for
// the same reason). The server sends newcomers no older messages to try it on.
//
// If anything here fails, audio and chat carry on with the link's key, as before.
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

const CHAT_MAGIC = [0x52, 0xc3]; // starts a chat message sealed with a chat key
const RING_MARK = [0xc1, 0xc1];   // starts a box of chat keys (audio boxes are 37 bytes)

export async function createKeys({ code, master, send, worker, onChange, onChatKeys, stateTags }) {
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
  // chat: every key we hold (ours and others'), oldest first, and our own
  const ring = new Map();       // tag hex -> { tag, raw, key }
  let myChat = null;            // { tag, raw }
  let chatStale = true;         // someone joined or left since our key was made
  const cAsked = new Map();     // "id|tag" -> last time a member asked again

  const post = (m) => { try { worker.postMessage(m); } catch {} };
  const out = (m) => send(m);

  async function hello(to) {
    if (!myId) return;
    const mac = await sign(["hi", code, myId, pubB64]);
    out(to ? { k: "hi", to, pub: pubB64, mac, re: 1 } : { k: "hi", pub: pubB64, mac });
  }

  // seal a chain for one member
  function chainBody(c) {
    const body = new Uint8Array(37);
    body.set(c.tag); body[4] = c.gen; body.set(c.raw, 5);
    return body;
  }
  async function wrap(id, body) {
    const p = peers.get(id);
    if (!p) return null;
    const { cipherText, sharedSecret } = xwing.encapsulate(p.pub);
    const kk = await crypto.subtle.importKey("raw", await hkdf(sharedSecret, "wrap " + myId + " " + id), "AES-GCM", false, ["encrypt"]);
    const iv = rand(12);
    const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, kk, body));
    const box = new Uint8Array(12 + sealed.length);
    box.set(iv); box.set(sealed, 12);
    const ct = b64u(cipherText), bx = b64u(box);
    return { to: id, k: "key", ct, box: bx, mac: await sign(["key", code, myId, id, ct, bx]) };
  }
  async function giveTo(ids, c) {
    const list = [];
    const body = c instanceof Uint8Array ? c : chainBody(c);
    for (const id of ids) {
      try { const m = await wrap(id, body); if (m) list.push(m); } catch (e) { console.warn("key wrap failed", e); }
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

  // ---------- chat keys ----------
  function ringBody(entries) {
    const body = new Uint8Array(2 + entries.length * 36);
    body.set(RING_MARK);
    entries.forEach((e, i) => { body.set(e.tag, 2 + i * 36); body.set(e.raw, 6 + i * 36); });
    return body;
  }
  function addRing(tag, raw) {
    const t = hex(tag);
    if (ring.has(t)) return false;
    ring.set(t, { tag, raw, key: null });
    while (ring.size > 200) ring.delete(ring.keys().next().value);
    return true;
  }
  async function chatKey(e) {
    if (!e.key) e.key = crypto.subtle.importKey("raw", await hkdf(e.raw, "chat " + code), "AES-GCM", false, ["encrypt", "decrypt"]);
    return e.key;
  }
  // keys for what everyone in the channel should read (the pinned message)
  function isState(t) {
    try { return (stateTags ? stateTags() : []).includes(t); } catch { return false; }
  }
  async function newChat() {
    const ids = [...visible.keys()].filter(ready);
    myChat = { tag: rand(4), raw: rand(32), for: new Set(ids) };
    addRing(myChat.tag, myChat.raw);
    chatStale = false;
    await giveTo(ids, ringBody([myChat]));
  }
  async function sealChat(text, from) {
    // until older pages are cut off, anyone who hasn't said hello yet means
    // the link key, so an older page never gets a message it can't open
    if (failed || !myId) return null;
    if (Date.now() <= OLD_PAGES_UNTIL) for (const id of visible.keys()) if (!peers.has(id)) return null;
    if (!myChat || chatStale) await newChat();
    const e = ring.get(hex(myChat.tag));
    const iv = rand(12);
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: te.encode("chat|" + code + "|" + from) }, await chatKey(e), te.encode(text)));
    const out = new Uint8Array(18 + ct.length);
    out.set(CHAT_MAGIC); out.set(myChat.tag, 2); out.set(iv, 6); out.set(ct, 18);
    return b64u(out);
  }
  // { text } when it opens, { missing: tag } when we don't hold its key yet,
  // null when it isn't a chat-key message (try the link key)
  async function openChat(enc, from) {
    let d;
    try { d = unb64u(enc); } catch { return null; }
    if (d.length < 34 || d[0] !== CHAT_MAGIC[0] || d[1] !== CHAT_MAGIC[1]) return null;
    const t = hex(d.subarray(2, 6));
    const e = ring.get(t);
    if (!e) return { missing: t };
    try {
      const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: d.subarray(6, 18), additionalData: te.encode("chat|" + code + "|" + from) }, await chatKey(e), d.subarray(18));
      return { text: new TextDecoder().decode(pt) };
    } catch { return null; }
  }

  // one change at a time, in the order they arrive
  let queue = Promise.resolve();
  const run = (fn) => (queue = queue.then(fn).catch((e) => console.warn("e2e", e)));

  const api = {
    async start(id) {
      myId = id;
      peers = new Map();
      given.clear();
      chatStale = true;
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
      for (const id of [...visible.keys()]) if (!nowSet.has(id)) {
        visible.delete(id); peers.delete(id);
        chatStale = true;
        if (given.delete(id)) left = true;
      }
      const added = [];
      // someone new: our next message gets a key they never had what came before with
      for (const id of ids) if (!visible.has(id)) { visible.set(id, now); chatStale = true; if (peers.has(id)) added.push(id); }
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
        // ready now: our next message gets a key they hold too
        if (visible.has(from)) { chatStale = true; await welcome(from); }
        sync();
      } else if (m.k === "key") {
        if (typeof m.ct !== "string" || typeof m.box !== "string") return;
        if (!(await check(["key", code, from, myId, m.ct, m.box], m.mac))) return;
        try {
          const ss = xwing.decapsulate(unb64u(m.ct), kp.secretKey);
          const kk = await crypto.subtle.importKey("raw", await hkdf(ss, "wrap " + from + " " + myId), "AES-GCM", false, ["decrypt"]);
          const box = unb64u(m.box);
          const body = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: box.subarray(0, 12) }, kk, box.subarray(12)));
          if (body.length >= 38 && body[0] === RING_MARK[0] && body[1] === RING_MARK[1] && (body.length - 2) % 36 === 0) {
            let added = 0;
            for (let i = 2; i < body.length; i += 36) if (addRing(body.slice(i, i + 4), body.slice(i + 4, i + 36))) added++;
            if (added) { try { onChatKeys && onChatKeys(); } catch {} }
            return;
          }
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
      } else if (m.k === "cneed") {
        // someone is missing a chat key: send ours again if they were there when
        // it was made, or the pinned message's key to anyone; at most every few seconds
        if (typeof m.tag !== "string" || !ready(from)) return;
        const mine = myChat && m.tag === hex(myChat.tag) && myChat.for.has(from);
        const e = isState(m.tag) ? ring.get(m.tag) : null;
        if (!mine && !e) return;
        if (!(await check(["cneed", code, from, m.tag], m.mac))) return;
        const k = from + "|" + m.tag, now = Date.now();
        if (now - (cAsked.get(k) || 0) < 3000) return;
        cAsked.set(k, now);
        await giveTo([from], ringBody([mine ? myChat : e]));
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
    // chat: null means use the link key
    sealChat: (text) => run(() => sealChat(text, myId)),
    openChat: (enc, from) => openChat(enc, from),
    needChat: (tag) => run(async () => { if (myId) out({ k: "cneed", tag, mac: await sign(["cneed", code, myId, tag]) }); }),
    status: () => ({ v2: lastShown.startsWith("true"), failed, speaking, peers: peers.size, visible: visible.size, chain: chain && { tag: hex(chain.tag), gen: chain.gen } }),
  };
}
