// radiochan end-to-end encryption for private channels. Every audio frame is
// encrypted on the speaker's device with AES-256-GCM before it leaves, and
// decrypted on each listener's device. The key comes from the invite link's
// # part, which browsers never send to any server, so the relay only ever
// carries ciphertext. A frame that fails to decrypt is dropped, never played.
let key = null, haveKey;
const ready = new Promise((r) => (haveKey = r));

function pipe(op, readable, writable) {
  const salt = crypto.getRandomValues(new Uint8Array(4));
  let hi = 0, lo = 0;
  readable.pipeThrough(new TransformStream({
    async transform(frame, out) {
      await ready;
      try {
        if (op === "enc") {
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
        } else {
          const d = new Uint8Array(frame.data);
          if (d.length < 29) return;
          const iv = d.slice(d.length - 12);
          frame.data = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, d.subarray(0, d.length - 12));
        }
        out.enqueue(frame);
      } catch (e) { /* wrong key or tampered frame: drop it */ }
    },
  })).pipeTo(writable).catch(() => {});
}

self.onmessage = async (e) => {
  const d = e.data || {};
  if (d.t === "key") { key = await crypto.subtle.importKey("raw", d.raw, "AES-GCM", false, ["encrypt", "decrypt"]); haveKey(); }
  if (d.t === "stream") pipe(d.op, d.readable, d.writable);
};
self.onrtctransform = (e) => pipe(e.transformer.options.op, e.transformer.readable, e.transformer.writable);
