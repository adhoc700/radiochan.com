// radiochan account crypto, run in a Web Worker so the page never freezes.
// The password only ever exists here and in the form field; what leaves the
// device is a blinded point (RFC 9497 OPRF), a public key and signatures.
import { ristretto255_oprf as O, ed25519 } from '@noble/curves/ed25519.js';
import { argon2id } from '@noble/hashes/argon2.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';

const te = new TextEncoder();
const b64u = (u8) => { let s = ''; for (const b of u8) s += String.fromCharCode(b); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
const unb64u = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
const pwInput = (pw) => te.encode('radiochan password v1\u0000' + String(pw).normalize('NFKC'));

const blinds = new Map(); // id -> { input, blind }
const keys = new Map(); // id -> secret seed

async function derive(input, blind, evaluated, cred, argon) {
  const out = O.oprf.finalize(input, blind, unb64u(evaluated));
  const [t, m] = String(argon || '3.65536').split('.').map(Number);
  if (!(t >= 1 && t <= 10 && m >= 8192 && m <= 262144)) throw new Error('bad argon settings');
  const st = argon2id(out, te.encode('radiochan argon2id v1|' + cred), { t, m, p: 1, dkLen: 32 });
  return hkdf(sha256, st, undefined, te.encode('radiochan login key v1'), 32);
}

const ops = {
  blind({ id, password }) {
    const input = pwInput(password);
    const { blind, blinded } = O.oprf.blind(input);
    blinds.set(id, { input, blind });
    return { blinded: b64u(blinded) };
  },
  // turns the server's answer into a key pair; only the public half comes back
  async key({ id, from, evaluated, cred, argon }) {
    const b = blinds.get(from);
    if (!b) throw new Error('no blind');
    const seed = await derive(b.input, b.blind, evaluated, cred, argon);
    keys.set(id, seed);
    return { pub: b64u(ed25519.getPublicKey(seed)) };
  },
  sign({ id, msg }) {
    const seed = keys.get(id);
    if (!seed) throw new Error('no key');
    return { sig: b64u(ed25519.sign(te.encode(msg), seed)) };
  },
  pow({ p, bits }) {
    for (let n = 0; n < 1e8; n++) {
      const nonce = n.toString(36);
      const d = sha256(te.encode('radiochan pow|' + p + '|' + nonce));
      let z = 0;
      for (const byte of d) { if (byte === 0) { z += 8; continue; } z += Math.clz32(byte) - 24; break; }
      if (z >= bits) return { nonce };
    }
    throw new Error('no nonce');
  },
  forget() {
    for (const v of blinds.values()) { v.input.fill(0); }
    for (const k of keys.values()) k.fill(0);
    blinds.clear(); keys.clear();
    return {};
  },
};

self.onmessage = async (e) => {
  const { n, op, args } = e.data || {};
  try { self.postMessage({ n, ok: await ops[op](args || {}) }); }
  catch (err) { self.postMessage({ n, error: String((err && err.message) || err) }); }
};
