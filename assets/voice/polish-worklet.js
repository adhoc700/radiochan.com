// radiochan voice polish. Runs on the speaker's own device, after noise
// removal: speech-gated auto level, auto tone, de-esser, compressor and a
// look-ahead limiter. Everything is per-sample maths, no network, no models.
(function (root) {
  "use strict";

  const dB = (x) => 20 * Math.log10(x > 1e-10 ? x : 1e-10);
  const lin = (d) => Math.pow(10, d / 20);
  const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);

  class Biquad {
    constructor() { this.b0 = 1; this.b1 = 0; this.b2 = 0; this.a1 = 0; this.a2 = 0; this.z1 = 0; this.z2 = 0; }
    run(x) {
      const y = this.b0 * x + this.z1;
      this.z1 = this.b1 * x - this.a1 * y + this.z2;
      this.z2 = this.b2 * x - this.a2 * y;
      return y;
    }
    set(type, fs, f, q, gain) {
      const w = (2 * Math.PI * Math.min(f, fs * 0.45)) / fs, c = Math.cos(w), s = Math.sin(w);
      const al = s / (2 * q), A = Math.pow(10, (gain || 0) / 40);
      let b0, b1, b2, a0, a1, a2;
      if (type === "peak") {
        b0 = 1 + al * A; b1 = -2 * c; b2 = 1 - al * A; a0 = 1 + al / A; a1 = -2 * c; a2 = 1 - al / A;
      } else if (type === "band") {
        b0 = al; b1 = 0; b2 = -al; a0 = 1 + al; a1 = -2 * c; a2 = 1 - al;
      } else if (type === "high") {
        b0 = (1 + c) / 2; b1 = -(1 + c); b2 = (1 + c) / 2; a0 = 1 + al; a1 = -2 * c; a2 = 1 - al;
      } else if (type === "hishelf") {
        const r = 2 * Math.sqrt(A) * al;
        b0 = A * (A + 1 + (A - 1) * c + r); b1 = -2 * A * (A - 1 + (A + 1) * c); b2 = A * (A + 1 + (A - 1) * c - r);
        a0 = A + 1 - (A - 1) * c + r; a1 = 2 * (A - 1 - (A + 1) * c); a2 = A + 1 - (A - 1) * c - r;
      } else { // loshelf
        const r = 2 * Math.sqrt(A) * al;
        b0 = A * (A + 1 - (A - 1) * c + r); b1 = 2 * A * (A - 1 - (A + 1) * c); b2 = A * (A + 1 - (A - 1) * c - r);
        a0 = A + 1 + (A - 1) * c + r; a1 = -2 * (A - 1 + (A + 1) * c); a2 = A + 1 + (A - 1) * c - r;
      }
      this.b0 = b0 / a0; this.b1 = b1 / a0; this.b2 = b2 / a0; this.a1 = a1 / a0; this.a2 = a2 / a0;
      return this;
    }
  }

  // Tone bands: centre, Q, filter type, target level (dB, relative to the
  // voice's own mid bands) and how far the band may be moved (dB down / up).
  // Targets follow the long-term average speech spectrum of a close, clean
  // recording, then lean the way ears like a voice: a little more chest
  // (115 Hz), less boxiness (250-600 Hz), more presence where consonants live
  // (3.5 kHz, kept modest because the ear tires fastest there) and more air.
  const BANDS = [
    { f: 115, q: 0.9, type: "peak", target: 0.0, lo: -3, hi: 3 },
    { f: 250, q: 1.0, type: "peak", target: 2.0, lo: -4, hi: 3 },
    { f: 600, q: 1.0, type: "peak", target: 2.5, lo: -4, hi: 4 },
    { f: 1500, q: 1.0, type: "peak", target: -3.0, lo: -4, hi: 4 },
    { f: 3500, q: 1.0, type: "peak", target: -6.0, lo: -5, hi: 5 },
    { f: 8500, q: 0.7, type: "hishelf", target: -11.0, lo: -5, hi: 4 },
  ];

  const TARGET = -19.5;   // speech-gated level target before the compressor
  const FRAME_MS = 10;
  const LOOKAHEAD_MS = 1.5;
  const CEILING = 0.89;   // -1 dBFS

  class Polish {
    constructor(fs) {
      this.fs = fs;
      this.opts = { level: true, polish: true };
      this.frameLen = Math.round((fs * FRAME_MS) / 1000);
      this.fi = 0; this.fms = 0; this.fk = 0;
      // loudness weighting (BS.1770 K curve)
      this.k1 = new Biquad().set("hishelf", fs, 1681.97, 0.7072, 4.0);
      this.k2 = new Biquad().set("high", fs, 38.135, 0.5003);
      // speech gate
      this.floorDb = -70; this.speech = false; this.hang = 0; this.vad = false; this.vadHang = 0;
      // auto level
      this.msK = 0; this.speechFrames = 0; this.gainDb = 0; this.gain = 1; this.gainTarget = 1;
      // auto tone
      this.an = BANDS.map((b) => new Biquad().set("band", fs, b.f, b.type === "hishelf" ? 1.2 : 1.4));
      this.anAcc = BANDS.map(() => 0); this.anMs = BANDS.map(() => 0);
      this.eq = BANDS.map((b) => new Biquad().set(b.type, fs, b.f, b.q, 0));
      this.eqDb = BANDS.map(() => 0); this.eqSet = BANDS.map(() => 0); this.eqTick = 0;
      // de-esser
      this.sib = new Biquad().set("band", fs, 7200, 1.1);
      this.sibEnv = 0; this.fullEnv = 0; this.sibG = 1;
      this.cSibA = Math.exp(-1 / (0.001 * fs)); this.cSibR = Math.exp(-1 / (0.06 * fs));
      this.cEnv = Math.exp(-1 / (0.008 * fs));
      // compressor
      this.cEnvDb = -90; this.cA = Math.exp(-1 / (0.012 * fs)); this.cR = Math.exp(-1 / (0.14 * fs));
      // limiter
      this.la = Math.max(8, Math.round((fs * LOOKAHEAD_MS) / 1000));
      this.dl = new Float32Array(this.la); this.gr = new Float32Array(this.la).fill(1); this.li = 0;
      this.lg = 1; this.lA = 1 - Math.exp(-5 / this.la); this.lR = 1 - Math.exp(-1 / (0.08 * fs));
      this.report = null; this.peakOut = 0;
    }

    endFrame() {
      const ms = this.fms / this.frameLen, msk = this.fk / this.frameLen;
      const d = 10 * Math.log10(ms + 1e-12);
      // noise floor: drops at once, creeps up slowly
      if (d < this.floorDb) this.floorDb = d; else this.floorDb += 0.03;
      if (this.floorDb < -85) this.floorDb = -85;
      const isSpeech = d > Math.max(this.floorDb + 10, -52);
      if (isSpeech) { this.hang = 12; this.vadHang = 35; } else { if (this.hang > 0) this.hang--; if (this.vadHang > 0) this.vadHang--; }
      this.speech = isSpeech;
      const v = this.vadHang > 0;
      if (v !== this.vad) { this.vad = v; if (this.report) this.report({ vad: v }); }

      if (isSpeech) {
        this.speechFrames++;
        // level: quick to settle in the first second of speech, steady after
        const a = Math.max(1 / this.speechFrames, FRAME_MS / 2500);
        this.msK += a * (msk - this.msK);
        const loud = -0.691 + 10 * Math.log10(this.msK + 1e-12);
        const want = this.opts.level ? clamp(TARGET - loud, -14, 30) : 0;
        const settle = this.speechFrames < 150 ? 4 : 1;
        const up = 0.05 * settle, down = 0.14 * settle; // dB per 10 ms
        this.gainDb += clamp(want - this.gainDb, -down, up);
        // tone: long-term band levels of this voice
        const ta = Math.max(1 / this.speechFrames, FRAME_MS / 5000);
        for (let i = 0; i < BANDS.length; i++) this.anMs[i] += ta * (this.anAcc[i] / this.frameLen - this.anMs[i]);
      } else if (!this.opts.level) {
        this.gainDb += clamp(0 - this.gainDb, -0.2, 0.2);
      }
      this.gainTarget = lin(this.gainDb);

      if (++this.eqTick >= 10) {
        this.eqTick = 0;
        if (this.speechFrames > 80) {
          const ref = (10 * Math.log10(this.anMs[2] + 1e-12) + 10 * Math.log10(this.anMs[3] + 1e-12)) / 2;
          for (let i = 0; i < BANDS.length; i++) {
            const b = BANDS[i];
            const have = 10 * Math.log10(this.anMs[i] + 1e-12) - ref;
            const want = this.opts.polish ? clamp(0.7 * (b.target - have), b.lo, b.hi) : 0;
            this.eqDb[i] += clamp(want - this.eqDb[i], -0.15, 0.15);
          }
        }
        for (let i = 0; i < BANDS.length; i++) {
          const g = this.opts.polish ? this.eqDb[i] : 0;
          if (Math.abs(g - this.eqSet[i]) > 0.05) {
            this.eqSet[i] = g;
            this.eq[i].set(BANDS[i].type, this.fs, BANDS[i].f, BANDS[i].q, g);
          }
        }
      }
      if (this.report) this.report({ meter: { speech: isSpeech, gain: this.gainDb, peak: this.peakOut } });
      this.peakOut = 0;
      this.fi = 0; this.fms = 0; this.fk = 0;
      for (let i = 0; i < BANDS.length; i++) this.anAcc[i] = 0;
    }

    process(buf) {
      const n = buf.length, polish = this.opts.polish, nb = BANDS.length;
      for (let s = 0; s < n; s++) {
        let x = buf[s];
        if (x !== x) x = 0;
        // measure
        this.fms += x * x;
        const k = this.k2.run(this.k1.run(x));
        this.fk += k * k;
        for (let i = 0; i < nb; i++) { const a = this.an[i].run(x); this.anAcc[i] += a * a; }
        if (++this.fi >= this.frameLen) this.endFrame();

        // auto level (gain glides, so no clicks)
        this.gain += (this.gainTarget - this.gain) * 0.002;
        x *= this.gain;

        if (polish) {
          for (let i = 0; i < nb; i++) x = this.eq[i].run(x);
          // de-esser: tame the 5-9 kHz band only while it dominates the voice
          const sb = this.sib.run(x);
          const as = sb < 0 ? -sb : sb, af = x < 0 ? -x : x;
          this.sibEnv = as > this.sibEnv ? as : as + (this.sibEnv - as) * this.cEnv;
          this.fullEnv = af > this.fullEnv ? af : af + (this.fullEnv - af) * this.cEnv;
          let want = 1;
          if (this.sibEnv > 0.02 && this.sibEnv > this.fullEnv * 0.45) {
            want = clamp((this.fullEnv * 0.45) / this.sibEnv, 0.4, 1);
          }
          this.sibG = want < this.sibG ? want + (this.sibG - want) * this.cSibA : want + (this.sibG - want) * this.cSibR;
          x -= (1 - this.sibG) * sb;
          // compressor: 3:1 above -24 dBFS with a soft knee, then make-up
          const lv = dB(x < 0 ? -x : x);
          this.cEnvDb = lv > this.cEnvDb ? lv + (this.cEnvDb - lv) * this.cA : lv + (this.cEnvDb - lv) * this.cR;
          const over = this.cEnvDb + 24;
          let red = 0;
          if (over > 4) red = (over * 2) / 3;
          else if (over > -4) red = (((over + 4) * (over + 4)) / 16) * (2 / 3);
          x *= lin(10 - red);
        }

        // look-ahead limiter
        const ax = x < 0 ? -x : x;
        this.gr[this.li] = ax > CEILING ? CEILING / ax : 1;
        const out = this.dl[this.li];
        this.dl[this.li] = x;
        if (++this.li >= this.la) this.li = 0;
        let m = 1;
        for (let i = 0; i < this.la; i++) if (this.gr[i] < m) m = this.gr[i];
        this.lg += (m - this.lg) * (m < this.lg ? this.lA : this.lR);
        let y = out * this.lg;
        if (y > 0.95) y = 0.95; else if (y < -0.95) y = -0.95;
        const ay = y < 0 ? -y : y;
        if (ay > this.peakOut) this.peakOut = ay;
        buf[s] = y;
      }
    }
  }

  root.RadiochanPolish = Polish;

  if (typeof registerProcessor === "function") {
    registerProcessor("radiochan-polish", class extends AudioWorkletProcessor {
      constructor() {
        super();
        this.p = new Polish(sampleRate);
        let tick = 0, last = null;
        this.p.report = (m) => {
          if (m.meter) { last = m.meter; if (++tick % 5) return; }
          this.port.postMessage(m);
        };
        this.port.onmessage = (e) => { if (e.data && e.data.opts) Object.assign(this.p.opts, e.data.opts); };
      }
      process(inputs, outputs) {
        const i = inputs[0] && inputs[0][0], o = outputs[0] && outputs[0][0];
        if (!o) return true;
        if (i) { o.set(i); this.p.process(o); } else { o.fill(0); this.p.process(o); }
        return true;
      }
    });
  }
})(typeof globalThis !== "undefined" ? globalThis : this);
