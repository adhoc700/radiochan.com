// radiochan soundboard. Most built-in sounds are made here, in the browser,
// from oscillators and noise; a few are short recordings from the site's own
// folder. Either way every listener's browser plays it at full quality (it
// never goes through the voice codec).
(() => {
  "use strict";
  const SR = 48000;

  // ---------- small helpers ----------
  const osc = (c, type, f) => { const o = c.createOscillator(); o.type = type; o.frequency.value = f; return o; };
  const gain = (c, v = 0) => { const g = c.createGain(); g.gain.value = v; return g; };
  const filt = (c, type, f, Q = 0.707, g = 0) => { const n = c.createBiquadFilter(); n.type = type; n.frequency.value = f; n.Q.value = Q; n.gain.value = g; return n; };
  const pipe = (...n) => { for (let i = 0; i < n.length - 1; i++) n[i].connect(n[i + 1]); return n[0]; };
  function noise(c, dur, ch = 1) {
    const b = c.createBuffer(ch, Math.ceil(dur * SR), SR);
    for (let k = 0; k < ch; k++) { const d = b.getChannelData(k); for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1; }
    return b;
  }
  function bufOf(c, dur, fill, ch = 1) {
    const b = c.createBuffer(ch, Math.ceil(dur * SR), SR);
    for (let k = 0; k < ch; k++) fill(b.getChannelData(k), k);
    return b;
  }
  function src(c, b, t, out) { const s = c.createBufferSource(); s.buffer = b; s.connect(out); s.start(t); return s; }
  function shaper(c, drive) {
    const w = c.createWaveShaper(), n = 2048, cv = new Float32Array(n);
    for (let i = 0; i < n; i++) { const x = (i / (n - 1)) * 2 - 1; cv[i] = Math.tanh(x * drive) / Math.tanh(drive); }
    w.curve = cv; w.oversample = "4x";
    return w;
  }
  // attack, hold, release envelope on a gain param
  function env(p, t, a, hold, r, peak = 1) {
    p.setValueAtTime(0, t);
    p.linearRampToValueAtTime(peak, t + a);
    p.setValueAtTime(peak, t + a + hold);
    p.exponentialRampToValueAtTime(0.0001, t + a + hold + r);
  }
  function decay(p, t, peak, dur, a = 0.002) {
    p.setValueAtTime(0, t);
    p.linearRampToValueAtTime(peak, t + a);
    p.exponentialRampToValueAtTime(0.0001, t + a + dur);
  }
  // a crash or ride cymbal: six detuned square waves (the classic analog
  // recipe) plus hiss, both kept to the top end
  function cymbal(c, t, dur, out, level = 0.5) {
    const bus = gain(c, 0);
    decay(bus.gain, t, level, dur, 0.003);
    const hp = filt(c, "highpass", 6500, 0.9);
    const bp = filt(c, "bandpass", 10000, 0.6);
    pipe(bp, hp, bus, out);
    for (const f of [205.3, 304.4, 369.6, 522.7, 540, 800]) { const o = osc(c, "square", f * 1.7); const g = gain(c, 0.12); pipe(o, g, bp); o.start(t); o.stop(t + dur + 0.05); }
    const nz = gain(c, 0.55);
    pipe(nz, filt(c, "highpass", 8000, 0.7), bus);
    src(c, noise(c, dur + 0.1), t, nz);
  }
  function tom(c, t, f0, out, level = 0.9) {
    const o = osc(c, "sine", f0 * 1.7);
    o.frequency.setValueAtTime(f0 * 1.7, t);
    o.frequency.exponentialRampToValueAtTime(f0, t + 0.09);
    const g = gain(c, 0);
    decay(g.gain, t, level, 0.42);
    pipe(o, g, out);
    o.start(t); o.stop(t + 0.5);
    const click = gain(c, 0);
    decay(click.gain, t, 0.35, 0.03, 0.001);
    pipe(click, filt(c, "bandpass", 2200, 1.2), out);
    src(c, noise(c, 0.05), t, click);
  }
  function snare(c, t, out, level) {
    const n = gain(c, 0);
    decay(n.gain, t, level, 0.11, 0.001);
    pipe(n, filt(c, "highpass", 1400, 0.8), filt(c, "peaking", 4500, 1, 4), out);
    src(c, noise(c, 0.15), t, n);
    const b = osc(c, "triangle", 190);
    b.frequency.setValueAtTime(240, t);
    b.frequency.exponentialRampToValueAtTime(175, t + 0.05);
    const bg = gain(c, 0);
    decay(bg.gain, t, level * 0.55, 0.07);
    pipe(b, bg, out);
    b.start(t); b.stop(t + 0.12);
  }
  // a brass-like voice: detuned saws through a filter that opens on attack
  function brass(c, t, f, dur, out, level = 0.3, bright = 3200) {
    const lp = filt(c, "lowpass", 500, 1.2);
    lp.frequency.setValueAtTime(500, t);
    lp.frequency.linearRampToValueAtTime(bright, t + 0.05);
    lp.frequency.exponentialRampToValueAtTime(bright * 0.6, t + Math.max(0.1, dur));
    const g = gain(c, 0);
    env(g.gain, t, 0.03, Math.max(0, dur - 0.05), 0.18, level);
    pipe(lp, g, out);
    for (const d of [-6, 0, 7]) { const o = osc(c, "sawtooth", f); o.detune.value = d; o.frequency.setValueAtTime(f * 0.985, t); o.frequency.linearRampToValueAtTime(f, t + 0.04); o.connect(lp); o.start(t); o.stop(t + dur + 0.3); }
  }

  // ---------- the sounds ----------
  // name, length in seconds, stereo, build(ctx, out)
  const SOUNDS = [
    ["airhorn", 1.35, false, (c, out) => {
      const sh = shaper(c, 2.4);
      const tone = pipe(sh, filt(c, "peaking", 1800, 1, 6), filt(c, "lowpass", 7000, 0.7), out);
      for (const [t, len] of [[0, 0.13], [0.17, 0.13], [0.34, 0.85]]) {
        const g = gain(c, 0);
        env(g.gain, t, 0.008, len, 0.05, 0.5);
        g.connect(tone);
        for (const [f, v] of [[466, 1], [470.5, 0.8], [932, 0.35], [1398, 0.16]]) {
          const o = osc(c, "sawtooth", f);
          o.frequency.setValueAtTime(f * 0.93, t);
          o.frequency.exponentialRampToValueAtTime(f, t + 0.035);
          const og = gain(c, v * 0.3);
          pipe(o, og, g);
          o.start(t); o.stop(t + len + 0.1);
        }
      }
    }],
    ["rimshot", 2.1, false, (c, out) => {
      tom(c, 0, 190, out, 0.8);
      snare(c, 0, out, 0.35);
      tom(c, 0.2, 128, out, 0.9);
      cymbal(c, 0.44, 1.5, out, 0.55);
      tom(c, 0.44, 85, out, 0.6);
    }],
    ["sad trombone", 2.9, false, (c, out) => {
      const notes = [[0, 0.36, 311.1], [0.42, 0.36, 293.7], [0.84, 0.36, 277.2], [1.26, 1.4, 261.6]];
      for (const [t, len, f] of notes) {
        const last = len > 1;
        const lp = filt(c, "lowpass", 400, 7);
        lp.frequency.setValueAtTime(380, t);
        lp.frequency.linearRampToValueAtTime(1700, t + 0.12);
        lp.frequency.linearRampToValueAtTime(650, t + len);
        if (last) for (let k = 0; k < 6; k++) { lp.frequency.setValueAtTime(700, t + 0.3 + k * 0.18); lp.frequency.linearRampToValueAtTime(1300, t + 0.39 + k * 0.18); }
        const g = gain(c, 0);
        env(g.gain, t, 0.04, len - 0.06, 0.12, 0.45);
        pipe(lp, g, out);
        for (const [type, v] of [["sawtooth", 0.6], ["square", 0.22]]) {
          const o = osc(c, type, f);
          o.frequency.setValueAtTime(f * 0.975, t);
          o.frequency.linearRampToValueAtTime(f, t + 0.06);
          if (last) {
            const lfo = osc(c, "sine", 5.6), depth = gain(c, 0);
            depth.gain.setValueAtTime(0, t + 0.25);
            depth.gain.linearRampToValueAtTime(f * 0.035, t + 0.6);
            pipe(lfo, depth, o.frequency);
            lfo.start(t); lfo.stop(t + len + 0.2);
          }
          const og = gain(c, v);
          pipe(o, og, lp);
          o.start(t); o.stop(t + len + 0.2);
        }
      }
    }],
    ["applause", 3.4, true, (c, out) => {
      const dur = 3.3;
      const b = bufOf(c, dur, (d, ch) => {
        const rate = 210, n = Math.floor(rate * dur);
        for (let k = 0; k < n; k++) {
          const t = Math.random() * dur;
          const shape = t < 0.35 ? t / 0.35 : t < 2.2 ? 1 : Math.max(0, 1 - (t - 2.2) / 1.1);
          if (Math.random() > shape * shape) continue;
          const amp = (0.25 + Math.random() * 0.75) * (0.55 + 0.45 * (ch === 0 ? Math.random() : 1 - Math.random()));
          const len = Math.floor(SR * (0.006 + Math.random() * 0.01));
          const start = Math.floor(t * SR);
          // a clap is two or three tiny bursts a few milliseconds apart
          for (let rep = 0, at = start; rep < 2 + (Math.random() < 0.5 ? 1 : 0); rep++, at += Math.floor(SR * (0.003 + Math.random() * 0.004))) {
            for (let i = 0; i < len && at + i < d.length; i++) d[at + i] += (Math.random() * 2 - 1) * amp * Math.exp(-i / (len * 0.28)) * (rep ? 0.6 : 1);
          }
        }
      }, 2);
      const s = c.createBufferSource(); s.buffer = b;
      const chainIn = filt(c, "highpass", 500, 0.7);
      pipe(s, chainIn, filt(c, "peaking", 1900, 0.8, 5), filt(c, "highshelf", 7000, 0.7, -4), out);
      s.start(0);
    }],
    ["crickets", 3, true, (c, out) => {
      const b = bufOf(c, 3, (d, ch) => {
        const f = ch ? 4950 : 4600, off = ch ? 0.21 : 0, amp = ch ? 0.55 : 0.7;
        for (let chirp = off; chirp < 2.9; chirp += 0.48 + (ch ? 0.03 : 0)) {
          for (let p = 0; p < 3; p++) {
            const s0 = Math.floor((chirp + p * 0.034) * SR), len = Math.floor(0.02 * SR);
            for (let i = 0; i < len && s0 + i < d.length; i++) {
              const w = Math.sin(Math.PI * i / len);
              d[s0 + i] += Math.sin(2 * Math.PI * f * (s0 + i) / SR) * w * w * amp;
            }
          }
        }
      }, 2);
      const s = c.createBufferSource(); s.buffer = b; s.connect(out); s.start(0);
    }],
    ["drumroll", 3.4, false, (c, out) => {
      const len = 1.75, hits = Math.floor(len * 24);
      for (let i = 0; i < hits; i++) {
        const t = i / 24 + (Math.random() - 0.5) * 0.006;
        snare(c, Math.max(0, t), out, (0.14 + 0.5 * (i / hits)) * (i % 2 ? 0.82 : 1));
      }
      snare(c, len + 0.02, out, 0.9);
      tom(c, len + 0.02, 70, out, 1);
      cymbal(c, len + 0.02, 1.55, out, 0.6);
    }],
    ["tada", 2, false, (c, out) => {
      for (const f of [523.3, 659.3, 784]) brass(c, 0, f, 0.12, out, 0.16, 3600);
      for (const f of [523.3, 659.3, 784, 1046.5]) brass(c, 0.2, f, 1.25, out, 0.15, 4200);
      cymbal(c, 0.2, 1.4, out, 0.18);
    }],
    ["boing", 1.1, false, (c, out) => {
      const n = 1.0 * SR / 128, curve = new Float32Array(Math.floor(n));
      for (let i = 0; i < curve.length; i++) { const t = i / curve.length; curve[i] = 120 + 90 * t + 75 * Math.exp(-t * 3.2) * Math.sin(2 * Math.PI * 10 * t); }
      for (const [type, v, mul] of [["triangle", 0.55, 1], ["sine", 0.35, 2]]) {
        const o = osc(c, type, 120);
        o.frequency.setValueCurveAtTime(curve.map((x) => x * mul), 0, 1.0);
        const g = gain(c, 0);
        decay(g.gain, 0, v, 0.95, 0.004);
        pipe(o, g, filt(c, "lowpass", 2600, 4), out);
        o.start(0); o.stop(1.05);
      }
    }],
    ["record scratch", 0.8, false, (c, out) => {
      const bp = filt(c, "bandpass", 600, 7), bp2 = filt(c, "bandpass", 1200, 6);
      const g = gain(c, 0);
      const pts = [[0, 300, 0], [0.11, 2600, 0.9], [0.13, 2600, 0.2], [0.27, 380, 0.85], [0.3, 380, 0.15], [0.38, 2100, 0.8], [0.62, 250, 0.5], [0.7, 250, 0]];
      for (const [t, f, a] of pts) {
        bp.frequency.linearRampToValueAtTime(f, t); bp2.frequency.linearRampToValueAtTime(f * 2, t);
        g.gain.linearRampToValueAtTime(a, t);
      }
      const sum = gain(c, 1.6);
      pipe(sum, g, shaper(c, 1.6), out);
      bp.connect(sum); bp2.connect(sum);
      const s = c.createBufferSource(); s.buffer = noise(c, 0.8);
      s.connect(bp); s.connect(bp2); s.start(0);
    }],
    ["boom", 2.4, false, (c, out) => {
      const o = osc(c, "sine", 95);
      o.frequency.setValueAtTime(95, 0);
      o.frequency.exponentialRampToValueAtTime(34, 0.7);
      const g = gain(c, 0);
      decay(g.gain, 0, 1, 2.2, 0.004);
      pipe(o, g, shaper(c, 2.2), filt(c, "lowpass", 900, 0.7), out);
      o.start(0); o.stop(2.3);
      const thump = gain(c, 0);
      decay(thump.gain, 0, 0.8, 0.28, 0.002);
      pipe(thump, filt(c, "lowpass", 380, 0.9), out);
      src(c, noise(c, 0.35), 0, thump);
      const air = gain(c, 0);
      decay(air.gain, 0.01, 0.08, 1.6, 0.05);
      pipe(air, filt(c, "bandpass", 180, 0.8), out);
      src(c, noise(c, 1.8), 0, air);
    }],
    ["ding", 2, false, (c, out) => {
      for (const [t, f0] of [[0, 1318.5], [0.13, 1760]]) {
        for (const [r, v, d] of [[1, 0.5, 1.6], [2.0, 0.18, 1.0], [2.76, 0.14, 0.7], [5.4, 0.06, 0.35], [8.93, 0.025, 0.2]]) {
          const o = osc(c, "sine", f0 * r);
          const g = gain(c, 0);
          decay(g.gain, t, v, d, 0.002);
          pipe(o, g, out);
          o.start(t); o.stop(t + d + 0.05);
        }
      }
    }],
    ["buzzer", 1, false, (c, out) => {
      const g = gain(c, 0);
      env(g.gain, 0, 0.01, 0.78, 0.08, 0.5);
      pipe(g, shaper(c, 1.8), filt(c, "lowpass", 1500, 1.4), filt(c, "peaking", 600, 1, 5), out);
      for (const [type, f] of [["square", 98], ["sawtooth", 103.5], ["square", 196.5]]) { const o = osc(c, type, f); const og = gain(c, 0.35); pipe(o, og, g); o.start(0); o.stop(0.95); }
    }],
    ["whoosh", 1.1, true, (c, out) => {
      const bp = filt(c, "bandpass", 250, 1.6);
      bp.frequency.setValueAtTime(250, 0);
      bp.frequency.exponentialRampToValueAtTime(2800, 0.45);
      bp.frequency.exponentialRampToValueAtTime(500, 1.0);
      const g = gain(c, 0);
      g.gain.setValueAtTime(0, 0);
      g.gain.linearRampToValueAtTime(0.9, 0.42);
      g.gain.exponentialRampToValueAtTime(0.0001, 1.05);
      const pan = c.createStereoPanner();
      pan.pan.setValueAtTime(-0.8, 0);
      pan.pan.linearRampToValueAtTime(0.8, 1.0);
      pipe(bp, g, pan, out);
      src(c, noise(c, 1.1), 0, bp);
    }],
    ["dun dun dun", 3, false, (c, out) => {
      const chord = (t, root, len, v) => {
        for (const [m, w] of [[0.5, 0.5], [1, 0.8], [1.189, 0.45], [1.498, 0.5]]) brass(c, t, root * m, len, out, 0.09 * w * v, 1500);
      };
      chord(0, 293.7, 0.2, 1);
      chord(0.32, 293.7, 0.2, 1);
      chord(0.66, 277.2, 1.9, 1.15);
      tom(c, 0.66, 60, out, 0.7);
    }],
  ];
  // Only the sounds that hold up as synthesized ones are offered. The rest
  // (airhorn, applause, drumroll, rimshot, crickets, scratch, whoosh) are
  // kept out until real recordings replace them.
  // Real recordings, trimmed and levelled, stand in for the ones that didn't.
  // Credits are in assets/sounds/CREDITS.md and on the terms page.
  const RECORDED = { applause: "applause", laughter: "laughter", rimshot: "rimshot", nope: "nope" };
  const KEEP = ["applause", "laughter", "rimshot", "nope", "tada", "sad trombone", "ding", "boing", "buzzer", "dun dun dun", "boom"];
  for (let i = SOUNDS.length - 1; i >= 0; i--) if (!KEEP.includes(SOUNDS[i][0]) || RECORDED[SOUNDS[i][0]]) SOUNDS.splice(i, 1);
  const NAMES = KEEP.filter((n) => RECORDED[n] || SOUNDS.some((s) => s[0] === n));
  const DEFAULT_KEYS = Object.fromEntries(NAMES.slice(0, 10).map((n, i) => [n, String((i + 1) % 10)]));

  // Every sound, built-in or your own clip, is set to the same loudness as it
  // is heard (BS.1770, the broadcast measure), a little under how loud voices
  // come out of the voice chain (about -16 LUFS), so no sound jumps out or
  // gets lost. A sound whose peaks would go too high is held back to them.
  const SB_LUFS = -18, SB_PEAK = 0.8;
  function kBiquads(fs) {
    const make = (type, f, q, gain) => {
      const w = (2 * Math.PI * f) / fs, c = Math.cos(w), sn = Math.sin(w), al = sn / (2 * q), A = Math.pow(10, gain / 40);
      let b0, b1, b2, a0, a1, a2;
      if (type === "shelf") {
        const r = 2 * Math.sqrt(A) * al;
        b0 = A * (A + 1 + (A - 1) * c + r); b1 = -2 * A * (A - 1 + (A + 1) * c); b2 = A * (A + 1 + (A - 1) * c - r);
        a0 = A + 1 - (A - 1) * c + r; a1 = 2 * (A - 1 - (A + 1) * c); a2 = A + 1 - (A - 1) * c - r;
      } else {
        b0 = (1 + c) / 2; b1 = -(1 + c); b2 = (1 + c) / 2; a0 = 1 + al; a1 = -2 * c; a2 = 1 - al;
      }
      return [b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0];
    };
    return [make("shelf", 1681.97, 0.7072, 4.0), make("high", 38.135, 0.5003, 0)];
  }
  function loudness(buf) {
    const fs = buf.sampleRate, n = buf.length, ks = kBiquads(fs);
    const pw = new Float64Array(n);
    for (let k = 0; k < buf.numberOfChannels; k++) {
      let x = buf.getChannelData(k);
      for (const [b0, b1, b2, a1, a2] of ks) {
        const y = new Float32Array(n); let z1 = 0, z2 = 0;
        for (let i = 0; i < n; i++) { const v = b0 * x[i] + z1; z1 = b1 * x[i] - a1 * v + z2; z2 = b2 * x[i] - a2 * v; y[i] = v; }
        x = y;
      }
      for (let i = 0; i < n; i++) pw[i] += x[i] * x[i];
    }
    const B = Math.round(0.4 * fs), H = Math.round(0.1 * fs), blocks = [];
    if (n < B) { let s = 0; for (let i = 0; i < n; i++) s += pw[i]; blocks.push(s / Math.max(1, n)); }
    else for (let st = 0; st + B <= n; st += H) { let s = 0; for (let i = st; i < st + B; i++) s += pw[i]; blocks.push(s / B); }
    const L = (m) => -0.691 + 10 * Math.log10(m + 1e-20);
    const mean = (a) => a.reduce((p, q) => p + q, 0) / a.length;
    let g = blocks.filter((m) => L(m) > -70);
    if (!g.length) return -Infinity;
    const rel = L(mean(g)) - 10;
    g = g.filter((m) => L(m) > rel);
    return L(mean(g));
  }
  function level(buf, target = SB_LUFS, cap = SB_PEAK) {
    const lu = loudness(buf);
    if (!isFinite(lu)) return buf;
    let peak = 0;
    for (let k = 0; k < buf.numberOfChannels; k++) { const d = buf.getChannelData(k); for (let i = 0; i < d.length; i++) { const a = d[i] < 0 ? -d[i] : d[i]; if (a > peak) peak = a; } }
    let g = Math.pow(10, (target - lu) / 20);
    if (peak * g > cap) g = cap / peak;
    for (let k = 0; k < buf.numberOfChannels; k++) { const d = buf.getChannelData(k); for (let i = 0; i < d.length; i++) d[i] *= g; }
    return buf;
  }

  // renders once, then plays from memory
  const cache = new Map();
  function render(name) {
    if (cache.has(name)) return cache.get(name);
    const OAC0 = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    if (RECORDED[name]) {
      const p = fetch(`/assets/sounds/${RECORDED[name]}.mp3?v=1`)
        .then((r) => { if (!r.ok) throw new Error("missing"); return r.arrayBuffer(); })
        .then((ab) => new Promise((res, rej) => new OAC0(2, 1, SR).decodeAudioData(ab, res, rej)))
        .then(level);
      cache.set(name, p);
      p.catch(() => cache.delete(name));
      return p;
    }
    const def = SOUNDS.find((s) => s[0] === name);
    if (!def) return Promise.reject(new Error("no such sound"));
    const [, dur, stereo, build] = def;
    const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    const c = new OAC(stereo ? 2 : 1, Math.ceil(dur * SR), SR);
    const master = c.createGain();
    master.connect(c.destination);
    build(c, master);
    const p = c.startRendering().then(level);
    cache.set(name, p);
    p.catch(() => cache.delete(name));
    return p;
  }

  window.RCSB = { NAMES, DEFAULT_KEYS, render, level, loudness, has: (n) => NAMES.includes(n) };
})();
