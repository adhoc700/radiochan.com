// Direct messages, sealed in the browser.
//
// Each visit makes a fresh P-256 key pair. Only the public half leaves this
// page. Two people derive the same secret from their keys (ECDH), stretch it
// with HKDF into an AES-GCM key, and seal every message with it. The server
// only passes the sealed bytes along and keeps nothing, so a new visit means
// new keys and the old messages can't be opened again by anyone.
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

  let pair = null, mine = "";
  const ready = (async () => {
    try {
      pair = await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
      mine = b64(await subtle.exportKey("raw", pair.publicKey));
    } catch { mine = ""; }
    return mine;
  })();

  const keys = new Map();
  function keyFor(theirs) {
    if (!keys.has(theirs)) {
      keys.set(theirs, (async () => {
        const pub = await subtle.importKey("raw", unb64(theirs), { name: "ECDH", namedCurve: "P-256" }, false, []);
        const bits = await subtle.deriveBits({ name: "ECDH", public: pub }, pair.privateKey, 256);
        const base = await subtle.importKey("raw", bits, "HKDF", false, ["deriveKey"]);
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
  async function seal(theirs, text) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await subtle.encrypt({ name: "AES-GCM", iv, additionalData: te.encode("from:" + mine) }, await keyFor(theirs), te.encode(text));
    return { iv: b64(iv), ct: b64(ct) };
  }
  async function open(theirs, iv, ct) {
    try {
      const pt = await subtle.decrypt({ name: "AES-GCM", iv: unb64(iv), additionalData: te.encode("from:" + theirs) }, await keyFor(theirs), unb64(ct));
      return td.decode(pt);
    } catch { return null; }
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

  window.RCDM = { ready, pub: () => mine, seal, open, code };
})();
