// radiochan voice polish. Runs on the speaker's own device, after noise
// removal: speech-gated auto level, auto tone, pop guard, de-esser,
// compressor and a look-ahead limiter. Whisper mode retunes it for soft,
// close voices. Everything is per-sample maths, no network, no models.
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
      } else if (type === "low") {
        b0 = (1 - c) / 2; b1 = 1 - c; b2 = (1 - c) / 2; a0 = 1 + al; a1 = -2 * c; a2 = 1 - al;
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
  const CEILING = 0.8;    // -2 dBFS, leaves room for the codec's overshoot

  class Polish {
    constructor(fs) {
      this.fs = fs;
      this.opts = { level: true, polish: true, whisper: false };
      this.frameLen = Math.round((fs * FRAME_MS) / 1000);
      this.fi = 0; this.fms = 0; this.fk = 0;
      // loudness weighting (BS.1770 K curve)
      this.k1 = new Biquad().set("hishelf", fs, 1681.97, 0.7072, 4.0);
      this.k2 = new Biquad().set("high", fs, 38.135, 0.5003);
      // speech gate
      this.floorDb = -70; this.speech = false; this.hang = 0; this.vad = false; this.vadHang = 0;
      // auto level
      this.msK = 0; this.msFast = 0; this.loudRun = 0; this.quietRun = 0; this.speechFrames = 0; this.gainDb = 0; this.gain = 1; this.gainTarget = 1;
      // auto tone
      this.an = BANDS.map((b) => new Biquad().set("band", fs, b.f, b.type === "hishelf" ? 1.2 : 1.4));
      this.anAcc = BANDS.map(() => 0); this.anMs = BANDS.map(() => 0);
      this.eq = BANDS.map((b) => new Biquad().set(b.type, fs, b.f, b.q, 0));
      this.eqDb = BANDS.map(() => 0); this.eqSet = BANDS.map(() => 0); this.eqTick = 0;
      // pop guard: a breath of air hitting the mic on p and b is a burst
      // below 150 Hz far stronger than this voice's usual low end. Only while
      // that burst lasts is the low end taken out, so the voice keeps its chest.
      this.popLo = new Biquad().set("low", fs, 150, 0.707);
      this.popMid = new Biquad().set("band", fs, 1000, 0.8);
      this.popHp1 = new Biquad().set("high", fs, 160, 0.54);
      this.popHp2 = new Biquad().set("high", fs, 160, 1.31);
      this.popLoP = 0; this.popMidP = 0; this.popLoAvg = 0; this.popN = 0; this.popK = 0; this.popOn = true;
      this.cPopP = Math.exp(-1 / (0.003 * fs)); this.cPopAvg = 1 - Math.exp(-1 / (1.5 * fs));
      this.cPopA = Math.exp(-1 / (0.001 * fs)); this.cPopR = Math.exp(-1 / (0.09 * fs));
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
      // whispers sit far below talking level, so whisper mode listens lower
      const whisper = this.opts.whisper;
      const isSpeech = whisper ? d > Math.max(this.floorDb + 8, -68) : d > Math.max(this.floorDb + 10, -52);
      if (isSpeech) { this.hang = 12; this.vadHang = 35; } else { if (this.hang > 0) this.hang--; if (this.vadHang > 0) this.vadHang--; }
      this.speech = isSpeech;
      const v = this.vadHang > 0;
      if (v !== this.vad) { this.vad = v; if (this.report) this.report({ vad: v }); }

      if (isSpeech) {
        this.speechFrames++;
        // level: quick to settle in the first second of speech, steady after.
        // A short loud moment (a laugh, a shout) is left to the compressor and
        // barely moves the level, so the voice is not left turned down after
        // it. Only loudness that lasts counts. And when the voice has become
        // clearly quieter for a moment, the level follows it down fast so the
        // quiet voice is brought back up within a second or two.
        const first = this.speechFrames < 150;
        let m = msk;
        if (!first && msk > this.msK * 4) {
          if (this.loudRun < 150) { this.loudRun++; m = this.msK * 1.12; }
        } else if (this.loudRun > 0) this.loudRun -= 0.5;
        this.msFast += (FRAME_MS / 400) * (msk - this.msFast);
        if (!first && this.msFast < this.msK * 0.45) this.quietRun++; else this.quietRun = 0;
        const tc = this.quietRun > 30 ? 300 : 2500;
        const a = Math.max(1 / this.speechFrames, FRAME_MS / tc);
        this.msK += a * (m - this.msK);
        const loud = -0.691 + 10 * Math.log10(this.msK + 1e-12);
        const want = this.opts.level ? clamp(TARGET - loud, -14, whisper ? 40 : 30) : 0;
        const settle = first ? 4 : 1;
        const up = (this.quietRun > 30 || this.gainDb < want - 6 ? 0.2 : 0.05) * settle, down = 0.14 * settle; // dB per 10 ms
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
      // whisper mode: a gentler, lower compressor, so soft detail keeps its shape
      const fs8 = this.fs >> 3; // pops are only judged after an eighth of a second of speech
      const cThr = this.opts.whisper ? 30 : 24, cSlope = this.opts.whisper ? 0.5 : 2 / 3, cMake = this.opts.whisper ? 13 : 10;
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
          // pop guard
          const lo = this.popLo.run(x), mid = this.popMid.run(x), hp = this.popHp2.run(this.popHp1.run(x));
          this.popLoP = lo * lo + (this.popLoP - lo * lo) * this.cPopP;
          this.popMidP = mid * mid + (this.popMidP - mid * mid) * this.cPopP;
          if (this.speech) { this.popN++; this.popLoAvg += (this.popLoP - this.popLoAvg) * Math.max(1 / this.popN, this.cPopAvg); }
          let pk = 0;
          if (this.popOn && this.popN > fs8 && this.popLoP > 2.5e-3 && this.popLoP > this.popMidP * 2) {
            pk = clamp((this.popLoP / (this.popLoAvg + 2e-4) - 8) / 12, 0, 1);
          }
          this.popK = pk > this.popK ? pk + (this.popK - pk) * this.cPopA : pk + (this.popK - pk) * this.cPopR;
          if (this.popK > 1e-3) x += this.popK * (hp - x);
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
          // compressor: 3:1 above -24 dBFS (whisper: 2:1 above -30) with a
          // soft knee, then make-up
          const lv = dB(x < 0 ? -x : x);
          this.cEnvDb = lv > this.cEnvDb ? lv + (this.cEnvDb - lv) * this.cA : lv + (this.cEnvDb - lv) * this.cR;
          const over = this.cEnvDb + cThr;
          let red = 0;
          if (over > 4) red = over * cSlope;
          else if (over > -4) red = (((over + 4) * (over + 4)) / 16) * cSlope;
          x *= lin(cMake - red);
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

  // ---------- anonymous voice ----------
  // A phase vocoder that moves the pitch and the vocal-tract shape (formants)
  // by separate amounts, so the result is a different natural-sounding person
  // and not a sped-up or slowed-down copy. The spectral envelope is taken from
  // the cepstrum, the pitch is moved on the flattened spectrum, then a warped
  // envelope is put back. Costs one 2048-sample window of delay (43 ms).
  const N = 2048, HOP = 512, HALF = N / 2, OS = N / HOP, LIFT = 56;
  const COS = new Float64Array(HALF), SIN = new Float64Array(HALF), REV = new Uint16Array(N), WIN = new Float64Array(N);
  for (let i = 0; i < HALF; i++) { COS[i] = Math.cos((2 * Math.PI * i) / N); SIN[i] = Math.sin((2 * Math.PI * i) / N); }
  for (let i = 0; i < N; i++) { let r = 0; for (let b = 0; b < 11; b++) r |= ((i >> b) & 1) << (10 - b); REV[i] = r; WIN[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N); }
  function fft(re, im, inv) {
    for (let i = 0; i < N; i++) { const j = REV[i]; if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
    for (let size = 2; size <= N; size <<= 1) {
      const h = size >> 1, step = N / size;
      for (let i = 0; i < N; i += size) {
        for (let j = 0, k = 0; j < h; j++, k += step) {
          const wr = COS[k], wi = inv ? SIN[k] : -SIN[k];
          const a = i + j, b = a + h;
          const tr = re[b] * wr - im[b] * wi, ti = re[b] * wi + im[b] * wr;
          re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
        }
      }
    }
  }

  class Changer {
    constructor(fs) {
      this.fs = fs; this.pitch = 1; this.formant = 1;
      this.inBuf = new Float32Array(N); this.outAcc = new Float64Array(N + HOP); this.outBuf = new Float32Array(HOP);
      this.pos = 0;
      this.re = new Float64Array(N); this.im = new Float64Array(N);
      this.cr = new Float64Array(N); this.ci = new Float64Array(N);
      this.mag = new Float64Array(HALF + 1); this.frq = new Float64Array(HALF + 1); this.env = new Float64Array(HALF + 1);
      this.sMag = new Float64Array(HALF + 1); this.sFrq = new Float64Array(HALF + 1);
      this.last = new Float64Array(HALF + 1); this.sum = new Float64Array(HALF + 1);
    }
    frame() {
      const { re, im, cr, ci, mag, frq, env, sMag, sFrq, last, sum } = this;
      const bin = this.fs / N, expct = (2 * Math.PI * HOP) / N;
      for (let i = 0; i < N; i++) { re[i] = this.inBuf[i] * WIN[i]; im[i] = 0; }
      fft(re, im, false);
      for (let k = 0; k <= HALF; k++) {
        const m = Math.hypot(re[k], im[k]), ph = Math.atan2(im[k], re[k]);
        let d = ph - last[k] - k * expct;
        last[k] = ph;
        let q = (d / Math.PI) | 0;
        if (q >= 0) q += q & 1; else q -= q & 1;
        d -= Math.PI * q;
        mag[k] = m;
        frq[k] = k * bin + ((OS * d) / (2 * Math.PI)) * bin;
      }
      // spectral envelope: low-quefrency part of the cepstrum
      for (let k = 0; k <= HALF; k++) { cr[k] = Math.log(mag[k] + 1e-7); ci[k] = 0; }
      for (let k = 1; k < HALF; k++) { cr[N - k] = cr[k]; ci[N - k] = 0; }
      fft(cr, ci, true);
      for (let i = 0; i < N; i++) { cr[i] /= N; ci[i] = 0; if (i > LIFT && i < N - LIFT) cr[i] = 0; }
      fft(cr, ci, false);
      for (let k = 0; k <= HALF; k++) env[k] = cr[k];
      // move the pitch on the flattened spectrum
      sMag.fill(0); sFrq.fill(0);
      const p = this.pitch, f = this.formant;
      for (let k = 0; k <= HALF; k++) {
        const j = Math.round(k * p);
        if (j > HALF) break;
        const flat = mag[k] * Math.exp(-env[k]);
        if (flat > sMag[j]) sFrq[j] = frq[k] * p;
        sMag[j] += flat;
      }
      // put a warped envelope back (the new vocal tract)
      for (let k = 0; k <= HALF; k++) {
        const x = k / f, i0 = x | 0;
        const e = i0 >= HALF ? env[HALF] - (x - HALF) * 0.02 : env[i0] + (env[i0 + 1] - env[i0]) * (x - i0);
        const m = sMag[k] * Math.exp(e);
        let d = sFrq[k] - k * bin;
        d = (2 * Math.PI * (d / bin)) / OS + k * expct;
        sum[k] += d;
        if (sum[k] > 1e6) sum[k] %= 2 * Math.PI;
        re[k] = m * Math.cos(sum[k]); im[k] = m * Math.sin(sum[k]);
      }
      for (let k = HALF + 1; k < N; k++) { re[k] = 0; im[k] = 0; }
      fft(re, im, true);
      const acc = this.outAcc, g = 2 / (HALF * OS) * (4 / 3);
      for (let i = 0; i < N; i++) acc[i] += WIN[i] * re[i] * g;
      for (let i = 0; i < HOP; i++) this.outBuf[i] = acc[i];
      acc.copyWithin(0, HOP);
      acc.fill(0, N);
      this.inBuf.copyWithin(0, HOP);
    }
    process(buf) {
      for (let s = 0; s < buf.length; s++) {
        this.inBuf[N - HOP + this.pos] = buf[s];
        buf[s] = this.outBuf[this.pos];
        if (++this.pos >= HOP) { this.pos = 0; this.frame(); }
      }
    }
  }

  root.RadiochanChanger = Changer;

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
        this.ch = null;
        this.port.onmessage = (e) => {
          const d = e.data || {};
          if (d.opts) Object.assign(this.p.opts, d.opts);
          if ("anon" in d) {
            if (!d.anon) this.ch = null;
            else { this.ch = this.ch || new Changer(sampleRate); this.ch.pitch = d.anon.pitch; this.ch.formant = d.anon.formant; }
          }
        };
      }
      process(inputs, outputs) {
        const i = inputs[0] && inputs[0][0], o = outputs[0] && outputs[0][0];
        if (!o) return true;
        if (i) o.set(i); else o.fill(0);
        if (this.ch) this.ch.process(o);
        this.p.process(o);
        return true;
      }
    });
  }
})(typeof globalThis !== "undefined" ? globalThis : this);
