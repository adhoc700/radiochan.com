// radiochan end-to-end encryption for private channels. Every audio frame is
// encrypted on the speaker's device with AES-256-GCM before it leaves, and
// decrypted on each listener's device, so the relay only ever carries
// ciphertext. A frame that fails to decrypt is dropped, never played.
//
// Two kinds of frame:
//  - link key: the key comes from the invite link's # part, which browsers
//    never send to any server. Used while someone in the channel runs an
//    older version of the page, and as the fallback if anything goes wrong.
//  - changing keys (e2ee-v2.js): each speaker's own random key, handed to
//    each member sealed with post-quantum X-Wing, moved forward every minute
//    and on every join, replaced on every leave. These frames end with a
//    short trailer naming the key: 12-byte nonce, 4-byte key tag, 1-byte step,
//    and two marker bytes.
let key = null, haveKey;
const ready = new Promise((r) => (haveKey = r));
const te = new TextEncoder();
const MAGIC0 = 0x52, MAGIC1 = 0xc2;
const TRAIL = 12 + 4 + 1 + 2;

async function derive(raw, info) {
  const k = await crypto.subtle.importKey("raw", raw, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: te.encode("radiochan v2"), info: te.encode(info) }, k, 256));
}
const frameKey = async (raw) => crypto.subtle.importKey("raw", await derive(raw, "frame"), "AES-GCM", false, ["encrypt", "decrypt"]);
const tagNum = (t) => ((t[0] << 24) >>> 0) + (t[1] << 16) + (t[2] << 8) + t[3];

// what this device sends with: null means the link key
let sendChain = null; // { tag: Uint8Array, gen, key, salt, hi, lo }
// keys from other speakers, by tag: { gen, raw, key, prev: { gen, key, until }, used }
const chains = new Map();
const notes = new Map(); // tag -> last time we told the page about it

function note(kind, tag) {
  const k = kind + tagNum(tag), now = Date.now();
  if (now - (notes.get(k) || 0) < 2000) return;
  notes.set(k, now);
  self.postMessage({ t: kind, tag: tag.slice() });
}

async function setSend(c) {
  if (!c) { sendChain = null; return; }
  if (sendChain && tagNum(sendChain.tag) === tagNum(c.tag) && sendChain.gen === c.gen) return;
  const k = await frameKey(c.raw);
  const same = sendChain && tagNum(sendChain.tag) === tagNum(c.tag);
  sendChain = { tag: c.tag, gen: c.gen, key: k, salt: same ? sendChain.salt : crypto.getRandomValues(new Uint8Array(4)), hi: same ? sendChain.hi : 0, lo: same ? sendChain.lo : 0 };
}

async function addChain(tag, gen, raw) {
  const n = tagNum(tag);
  const had = chains.get(n);
  if (had && had.gen === gen) return;
  chains.set(n, { gen, raw, key: await frameKey(raw), prev: had ? { gen: had.gen, key: had.key, until: Date.now() + 3000 } : null, used: Date.now() });
  // forget keys nobody has used for a while
  for (const [t, c] of chains) if (Date.now() - c.used > 120000) chains.delete(t);
}

// the key for a frame's step, moving a chain forward when its speaker has
async function keyFor(tag, gen) {
  const c = chains.get(tagNum(tag));
  if (!c) return null;
  c.used = Date.now();
  if (gen === c.gen) return c.key;
  const ahead = (gen - c.gen + 256) & 255;
  if (ahead >= 1 && ahead <= 64) {
    let raw = c.raw;
    for (let i = 0; i < ahead; i++) raw = await derive(raw, "ratchet");
    c.prev = { gen: c.gen, key: c.key, until: Date.now() + 3000 };
    c.raw = raw; c.gen = gen; c.key = await frameKey(raw);
    return c.key;
  }
  if (c.prev && c.prev.gen === gen && Date.now() < c.prev.until) return c.prev.key;
  return null;
}

let badRun = 0;
async function decryptV2(d) {
  const n = d.length;
  if (n < 16 + TRAIL || d[n - 2] !== MAGIC0 || d[n - 1] !== MAGIC1) return null;
  const iv = d.slice(n - TRAIL, n - TRAIL + 12);
  const tag = d.slice(n - 7, n - 3);
  const gen = d[n - 3];
  const k = await keyFor(tag, gen);
  // unknown key, or one too far ahead (a long mute): ask the speaker for it again
  if (!k) { note("miss", tag); return null; }
  try {
    const out = await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: d.subarray(n - 7) }, k, d.subarray(0, n - TRAIL));
    badRun = 0;
    return out;
  } catch {
    if (++badRun > 150) { badRun = 0; note("bad", tag); }
    return null;
  }
}

function pipe(op, readable, writable) {
  const salt = crypto.getRandomValues(new Uint8Array(4));
  let hi = 0, lo = 0;
  readable.pipeThrough(new TransformStream({
    async transform(frame, out) {
      await ready;
      try {
        if (op === "enc") {
          const sc = sendChain;
          if (sc) {
            if (++sc.lo > 0xffffffff) { sc.lo = 0; sc.hi++; }
            const buf = new Uint8Array(frame.data.byteLength + 16 + TRAIL);
            const n = buf.length;
            const iv = buf.subarray(n - TRAIL, n - TRAIL + 12);
            iv.set(sc.salt);
            new DataView(buf.buffer).setUint32(n - TRAIL + 4, sc.hi);
            new DataView(buf.buffer).setUint32(n - TRAIL + 8, sc.lo);
            buf.set(sc.tag, n - 7);
            buf[n - 3] = sc.gen;
            buf[n - 2] = MAGIC0; buf[n - 1] = MAGIC1;
            const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv: iv.slice(), additionalData: buf.slice(n - 7) }, sc.key, frame.data);
            buf.set(new Uint8Array(ct), 0);
            frame.data = buf.buffer;
          } else {
            const iv = new Uint8Array(12);
            iv.set(salt);
            if (++lo > 0xffffffff) { lo = 0; hi++; }
            new DataView(iv.buffer).setUint32(4, hi);
            new DataView(iv.buffer).setUint32(8, lo);
            const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, frame.data);
            const buf = new Uint8Array(ct.byteLength + 12);
            buf.set(new Uint8Array(ct));
            buf.set(iv, ct.byteLength);
            frame.data = buf.buffer;
          }
        } else {
          const d = new Uint8Array(frame.data);
          let plain = await decryptV2(d);
          if (!plain) {
            if (d.length < 29) return;
            const iv = d.slice(d.length - 12);
            plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, d.subarray(0, d.length - 12));
          }
          frame.data = plain;
        }
        out.enqueue(frame);
      } catch (e) { /* wrong key or tampered frame: drop it */ }
    },
  })).pipeTo(writable).catch(() => {});
}

// key changes are applied one at a time, in the order the page sent them
let queue = Promise.resolve();
self.onmessage = (e) => {
  const d = e.data || {};
  if (d.t === "stream") return pipe(d.op, d.readable, d.writable);
  queue = queue.then(async () => {
    if (d.t === "key") { key = await crypto.subtle.importKey("raw", d.raw, "AES-GCM", false, ["encrypt", "decrypt"]); haveKey(); }
    if (d.t === "send") await setSend(d.chain);
    if (d.t === "rk") await addChain(d.tag, d.gen, d.raw);
  }).catch(() => {});
};
self.onrtctransform = (e) => pipe(e.transformer.options.op, e.transformer.readable, e.transformer.writable);
