// Direct messages, sealed in the browser.
//
// Each visit makes a fresh P-256 key pair. Only the public half leaves this
// page, and it names the conversation (the safety code is made from it).
//
// Two ways to seal, picked per person:
//
// v2, post-quantum. Each side also makes an X-Wing key pair (X25519 joined
// with ML-KEM-768) for each person it talks to, and sends the public half
// with a tag made from the P-256 secret, so the server can't swap it. A
// sender opens a "chain" by sealing a fresh X-Wing secret to the other
// person's key; the chain key comes from that secret together with the P-256
// secret, so breaking one of them is not enough. Every message steps the
// chain forward and the old step is thrown away, so a key taken later can't
// open earlier messages. When a chain is opened on your key, you make a new
// key pair and send it, so the next chain starts from fresh secrets (a stolen
// key stops working after the next reply). Messages are padded to steps of
// 64 bytes so their length says little.
//
// v1, for pages that haven't loaded the new version yet: one AES-GCM key
// per pair from P-256 alone. It is used only when the other page never
// answers the v2 hello.
//
// The server only passes the sealed bytes along and keeps nothing, so a new
// visit means new keys and old messages can't be opened again by anyone.
(() => {
  "use strict";
  const subtle = crypto.subtle;
  const te = new TextEncoder(), td = new TextDecoder();
  const b64 = (buf) => {
    let s = "";
    for (const b of new Uint8Array(buf)) s += String.fromCharCode(b);
    return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  };
  const unb64 = (s) => {
    const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  };
  const cat = (...parts) => {
    let n = 0;
    for (const p of parts) n += p.length;
    const out = new Uint8Array(n);
    let o = 0;
    for (const p of parts) { out.set(p, o); o += p.length; }
    return out;
  };
  const hex = (u) => Array.from(u, (b) => b.toString(16).padStart(2, "0")).join("");
  const u32 = (n) => new Uint8Array([n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
  const rd32 = (u, o) => ((u[o] << 24) | (u[o + 1] << 16) | (u[o + 2] << 8) | u[o + 3]) >>> 0;
  const same = (a, b) => {
    if (a.length !== b.length) return false;
    let d = 0;
    for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
    return d === 0;
  };

  let pair = null, mine = "";
  const ready = (async () => {
    try {
      pair = await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
      mine = b64(await subtle.exportKey("raw", pair.publicKey));
    } catch { mine = ""; }
    return mine;
  })();

  // The shared P-256 secret with one person, as raw bits.
  const bitsCache = new Map();
  function bitsFor(theirs) {
    if (!bitsCache.has(theirs)) {
      bitsCache.set(theirs, (async () => {
        const pub = await subtle.importKey("raw", unb64(theirs), { name: "ECDH", namedCurve: "P-256" }, false, []);
        return new Uint8Array(await subtle.deriveBits({ name: "ECDH", public: pub }, pair.privateKey, 256));
      })());
    }
    return bitsCache.get(theirs);
  }

  // ---------- v1 ----------
  const keys = new Map();
  function keyFor(theirs) {
    if (!keys.has(theirs)) {
      keys.set(theirs, (async () => {
        const base = await subtle.importKey("raw", await bitsFor(theirs), "HKDF", false, ["deriveKey"]);
        const [a, b] = [mine, theirs].sort();
        return subtle.deriveKey(
          { name: "HKDF", hash: "SHA-256", salt: te.encode("radiochan dm v1"), info: te.encode(a + "." + b) },
          base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
      })());
    }
    return keys.get(theirs);
  }

  // The sender's key is bound into every message, so one can't be passed off
  // as coming from the other person.
  async function seal1(theirs, text) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await subtle.encrypt({ name: "AES-GCM", iv, additionalData: te.encode("from:" + mine) }, await keyFor(theirs), te.encode(text));
    return { v: 1, iv: b64(iv), ct: b64(ct) };
  }
  async function open(theirs, iv, ct) {
    try {
      const pt = await subtle.decrypt({ name: "AES-GCM", iv: unb64(iv), additionalData: te.encode("from:" + theirs) }, await keyFor(theirs), unb64(ct));
      return td.decode(pt);
    } catch { return null; }
  }

  // ---------- v2 ----------
  let pqMod = null;
  const pq = () => (pqMod = pqMod || import("/assets/pq.js?v=1").then((m) => m.xwing));
  const SALT = te.encode("radiochan dm v2");
  async function hkdf(ikm, info, len = 32) {
    const k = await subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
    return new Uint8Array(await subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: SALT, info: te.encode(info) }, k, len * 8));
  }
  async function hmac(key, data) {
    const k = await subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    return new Uint8Array(await subtle.sign("HMAC", k, data));
  }

  const HELLO_WAIT_MS = 2500;   // no answer by then: their page is older, use v1
  const CHAIN_MAX = 30;         // messages on one chain before a fresh one
  const CHAIN_AGE_MS = 5 * 60 * 1000;
  const SKIP_MAX = 200;         // messages that may arrive out of order
  const PK_LEN = 1216, KCT_LEN = 1120;

  let hooks = { send: () => {}, onStatus: () => {} };
  const peers = new Map(); // their P-256 key -> state

  function peer(theirs) {
    let p = peers.get(theirs);
    if (!p) {
      p = {
        q: Promise.resolve(),
        status: "wait",      // wait | pq | classic
        sentSeq: 0, mySeq: 0, myKeys: [],
        theirPk: null, theirPkId: null, theirSeq: 0,
        sending: null, recv: new Map(),
        helloAt: 0, waiters: [], lastReset: 0, lastHello: 0,
      };
      peers.set(theirs, p);
    }
    return p;
  }
  // One thing at a time per person, so the chains never step out of order.
  function run(p, fn) {
    const r = p.q.then(fn, fn);
    p.q = r.catch(() => {});
    return r;
  }
  function setStatus(theirs, p, s) {
    if (p.status === s) return;
    p.status = s;
    try { hooks.onStatus(theirs, s); } catch {}
  }

  async function newKey(p) {
    const x = await pq();
    const kp = x.keygen();
    const id = crypto.getRandomValues(new Uint8Array(4));
    p.myKeys.push({ id, pk: kp.publicKey, sk: kp.secretKey });
    // older keys are kept a little for messages already on the way
    while (p.myKeys.length > 3) { const old = p.myKeys.shift(); old.sk.fill(0); }
  }

  // hello: seq(4) id(4) flags(1) pk(1216) tag(32)
  // flags: 1 = please send yours, 2 = I couldn't open your last chain,
  //        4 = this page understands replies and deletes (older pages ignore it)
  async function sendHello(theirs, p, flags) {
    flags |= 4;
    if (!p.myKeys.length) await newKey(p);
    const k = p.myKeys[p.myKeys.length - 1];
    const auth = await hkdf(await bitsFor(theirs), "dm2 auth");
    const body = cat(u32(++p.mySeq), k.id, new Uint8Array([flags]), k.pk);
    const tag = await hmac(auth, cat(te.encode("h|" + mine + "|" + theirs + "|"), body));
    p.lastHello = Date.now();
    hooks.send(theirs, "h", b64(cat(body, tag)));
  }

  async function onHello(theirs, p, raw) {
    if (raw.length !== 9 + PK_LEN + 32) return;
    const body = raw.subarray(0, raw.length - 32), tag = raw.subarray(raw.length - 32);
    const auth = await hkdf(await bitsFor(theirs), "dm2 auth");
    if (!same(tag, await hmac(auth, cat(te.encode("h|" + theirs + "|" + mine + "|"), body)))) return;
    const seq = rd32(body, 0);
    if (seq <= p.theirSeq) return; // an old hello played again
    p.theirSeq = seq;
    const id = body.slice(4, 8), flags = body[8];
    p.theirPk = body.slice(9);
    p.theirPkId = id;
    p.rich = !!(flags & 4);
    // their key changed, or they lost our chain: the next message opens a new one
    if (p.sending && (!same(p.sending.pkid, id) || (flags & 2))) p.sending = null;
    setStatus(theirs, p, "pq");
    for (const w of p.waiters.splice(0)) w();
    if ((flags & 1) || !p.sentSeq) { p.sentSeq = 1; await sendHello(theirs, p, 0); }
  }

  // Start the v2 hello with someone, if it hasn't been started yet.
  function prepare(theirs) {
    if (!theirs || !mine) return;
    const p = peer(theirs);
    if (p.helloAt) return;
    p.helloAt = Date.now();
    if (p.status === "pq") return; // they said hello first and we answered
    run(p, async () => { p.sentSeq = 1; await sendHello(theirs, p, 1); });
    setTimeout(() => {
      if (p.status === "wait") setStatus(theirs, p, "classic");
      for (const w of p.waiters.splice(0)) w();
    }, HELLO_WAIT_MS);
  }

  function pad(bytes) {
    const n = Math.ceil((bytes.length + 1) / 64) * 64;
    const out = new Uint8Array(n);
    out.set(bytes);
    out[bytes.length] = 0x80;
    return out;
  }
  function unpad(bytes) {
    let i = bytes.length - 1;
    while (i >= 0 && bytes[i] === 0) i--;
    return i >= 0 && bytes[i] === 0x80 ? bytes.subarray(0, i) : null;
  }
  const ad = (from, to, head) => cat(te.encode("dm2|" + from + "|" + to + "|"), head);
  async function step(ck) {
    return { mk: await hkdf(ck, "dm2 msg"), next: await hkdf(ck, "dm2 next") };
  }

  // message: epoch(4) pkid(4) n(4) kemct(1120) iv(12) sealed
  async function seal2(theirs, p, text) {
    const now = Date.now();
    let s = p.sending;
    if (!s || s.n >= CHAIN_MAX || now - s.at > CHAIN_AGE_MS || !same(s.pkid, p.theirPkId)) {
      const x = await pq();
      const { cipherText, sharedSecret } = x.encapsulate(p.theirPk);
      const epoch = crypto.getRandomValues(new Uint8Array(4));
      const ck = await hkdf(cat(sharedSecret, await bitsFor(theirs)), "dm2 chain|" + mine + "|" + theirs + "|" + hex(epoch) + "|" + hex(p.theirPkId));
      sharedSecret.fill(0);
      s = p.sending = { epoch, pkid: p.theirPkId, kct: cipherText, ck, n: 0, at: now };
    }
    const { mk, next } = await step(s.ck);
    s.ck.fill(0);
    s.ck = next;
    const head = cat(s.epoch, s.pkid, u32(s.n++), s.kct);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const key = await subtle.importKey("raw", mk, "AES-GCM", false, ["encrypt"]);
    mk.fill(0);
    const ct = new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv, additionalData: ad(mine, theirs, head) }, key, pad(te.encode(text))));
    return { v: 2, p: b64(cat(head, iv, ct)) };
  }

  async function open2(theirs, p, raw) {
    if (raw.length < 12 + KCT_LEN + 12 + 16 + 64) return null;
    const head = raw.subarray(0, 12 + KCT_LEN);
    const epoch = raw.slice(0, 4), pkid = raw.slice(4, 8), n = rd32(raw, 8);
    const kct = raw.subarray(12, 12 + KCT_LEN);
    const iv = raw.subarray(12 + KCT_LEN, 24 + KCT_LEN), ct = raw.subarray(24 + KCT_LEN);
    const eh = hex(epoch);
    let r = p.recv.get(eh), fresh = false;
    if (!r) {
      const k = p.myKeys.find((x) => same(x.id, pkid));
      if (!k) return null;
      const x = await pq();
      let ss;
      try { ss = x.decapsulate(kct, k.sk); } catch { return null; }
      const ck = await hkdf(cat(ss, await bitsFor(theirs)), "dm2 chain|" + theirs + "|" + mine + "|" + eh + "|" + hex(pkid));
      ss.fill(0);
      r = { ck, n: 0, skipped: new Map(), kct: kct.slice() };
      fresh = true;
    } else if (!same(r.kct, kct)) return null;
    let mk;
    if (n < r.n) {
      mk = r.skipped.get(n);
      if (!mk) return null;
    } else {
      if (n - r.n > SKIP_MAX) return null;
      let ck = r.ck, at = r.n;
      const kept = [];
      while (at < n) { const s = await step(ck); kept.push([at, s.mk]); ck = s.next; at++; }
      const s = await step(ck);
      mk = s.mk;
      // only now that the message checks out do the chain and the store move
      const pt = await tryOpen(mk, iv, ct, ad(theirs, mine, head));
      if (pt == null) return null;
      for (const [i, m] of kept) r.skipped.set(i, m);
      while (r.skipped.size > SKIP_MAX) { const [first] = r.skipped.keys(); r.skipped.get(first).fill(0); r.skipped.delete(first); }
      r.ck = s.next;
      r.n = n + 1;
      if (fresh) await adopt(theirs, p, eh, r, pkid);
      return pt;
    }
    const pt = await tryOpen(mk, iv, ct, ad(theirs, mine, head));
    if (pt != null) { r.skipped.delete(n); mk.fill(0); }
    return pt;
  }
  async function tryOpen(mk, iv, ct, aad) {
    try {
      const key = await subtle.importKey("raw", mk, "AES-GCM", false, ["decrypt"]);
      const raw = unpad(new Uint8Array(await subtle.decrypt({ name: "AES-GCM", iv, additionalData: aad }, key, ct)));
      return raw ? td.decode(raw) : null;
    } catch { return null; }
  }
  // A new chain opened on our key: keep it, and send a fresh key for the next one.
  async function adopt(theirs, p, eh, r, pkid) {
    p.recv.set(eh, r);
    while (p.recv.size > 6) { const [first] = p.recv.keys(); p.recv.delete(first); }
    const cur = p.myKeys[p.myKeys.length - 1];
    if (cur && same(cur.id, pkid)) { await newKey(p); await sendHello(theirs, p, 0); }
  }

  // Seal for one person: v2 once they've answered, v1 if their page never does.
  function seal(theirs, text) {
    const p = peer(theirs);
    prepare(theirs);
    // wait outside the queue, since their hello comes in through it
    const asked = p.status === "wait" ? new Promise((res) => p.waiters.push(res)) : null;
    return (asked || Promise.resolve()).then(() => run(p, async () => {
      if (p.theirPk) {
        try { return await seal2(theirs, p, text); } catch {}
      }
      return seal1(theirs, text);
    }));
  }

  // Something from the newer path. A hello returns null; a message returns its text.
  function onX(theirs, k, p64) {
    if (!theirs || typeof p64 !== "string") return Promise.resolve(null);
    const p = peer(theirs);
    let raw;
    try { raw = unb64(p64); } catch { return Promise.resolve(null); }
    return run(p, async () => {
      if (k === "h") { await onHello(theirs, p, raw); return null; }
      if (k !== "m") return null;
      const text = await open2(theirs, p, raw);
      if (text == null && Date.now() - p.lastReset > 10000) {
        // tell them to start a new chain; the one message is lost
        p.lastReset = Date.now();
        await sendHello(theirs, p, 2);
      }
      return text;
    });
  }

  // A short code both people see the same way. If it matches when read out
  // on stage, no one in the middle swapped the keys.
  async function code(theirs) {
    const [a, b] = [mine, theirs].sort();
    const h = new Uint8Array(await subtle.digest("SHA-256", te.encode(a + "." + b)));
    const parts = [];
    for (let i = 0; i < 3; i++) parts.push(String(((h[i * 2] << 8) | h[i * 2 + 1]) % 10000).padStart(4, "0"));
    return parts.join(" ");
  }

  // "pq": post-quantum sealing is on with them. "classic": their page is
  // older, so messages use v1. "wait": still finding out.
  const status = (theirs) => (peers.get(theirs) || { status: "wait" }).status;
  const link = (h) => { hooks = Object.assign({ send: () => {}, onStatus: () => {} }, h); };

  // whether their page takes replies and deletes
  const rich = (theirs) => { const p = peers.get(theirs); return !!(p && p.status === "pq" && p.rich); };
  window.RCDM = { ready, pub: () => mine, seal, open, onX, prepare, status, rich, link, code };
})();
