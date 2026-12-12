// radiochan voice polish. Runs on the speaker's own device, after noise
// removal: denoise depth matched to the room, speech-gated auto level, auto
// tone, consonant restore, pop guard, de-esser, compressor, a look-ahead
// silence gate and a look-ahead limiter, plus a regrown top end for mics
// that cut it off.
// Whisper mode retunes it for soft, close voices.
// Everything is per-sample maths, no network, no models.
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
  // Denoise depth: while someone talks, the untouched mic is blended back in
  // for as long as the room noise it brings stays this far down. A voice
  // masks a room that quiet completely, so quiet rooms keep every breath,
  // lip sound and crisp consonant the noise remover would have shaved off.
  const MASKED_NOISE = -68; // dBFS of room noise allowed under a voice
  const RAW_MAX = 0.85;
  // Silence gate: between phrases the output goes to true digital silence,
  // so there is no hiss under the voice and the codec sends almost nothing
  // (Opus only stops sending when what it gets is silent).
  // It opens on the same 10 ms speech test the auto level uses, and hears
  // each 10 ms ahead of time, so it is fully open before a word arrives. A
  // sharp, loud sound (a click of a t) opens it even sooner.
  const GATE_AHEAD_MS = 12;
  const GATE_SURE_MS = 2;
  const GATE_HOLD_MS = 650;  // after the last sound, how long before it closes
  // Consonant restore: noise removal works in 10 ms steps, so in a noisy
  // room the sharp start of a t, k or p and the edges of an s get blurred
  // and partly shaved. Above CRISP_HZ the untouched mic is put back wherever
  // it stands at least CRISP_SNR dB above that band's own room noise (a sound
  // that loud hides the noise riding with it) and the noise remover kept
  // most of it as voice (so a keyboard click it threw away stays out).
  const CRISP_HZ = 3000;
  const CRISP_SNR = 24;
  const CRISP_LIN = Math.pow(10, CRISP_SNR / 10);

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
      this.msK = 0; this.msFast = 0; this.loudRun = 0; this.quietRun = 0; this.speechFrames = 0; this.memFrames = 0; this.gainDb = 0; this.gain = 1; this.gainTarget = 1;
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
      // denoise depth (needs the untouched mic on a second input)
      this.rawMs = 0; this.rawFloorDb = -70; this.rawK = 0; this.rawMix = 0; this.rawTarget = 0;
      this.trace = 0.063; this.hasRaw = false;
      this.bwe = null; // made on first use (the class is defined further down)
      // consonant restore
      this.cxR1 = new Biquad().set("high", fs, CRISP_HZ, 0.54); this.cxR2 = new Biquad().set("high", fs, CRISP_HZ, 1.31);
      this.cxX1 = new Biquad().set("high", fs, CRISP_HZ, 0.54); this.cxX2 = new Biquad().set("high", fs, CRISP_HZ, 1.31);
      this.cxER = 0; this.cxEX = 0; this.cxMs = 0; this.cxFloor = 1e-5; this.cxW = 0;
      this.cxA = 1 - Math.exp(-1 / (0.0005 * fs)); this.cxRl = 1 - Math.exp(-1 / (0.015 * fs));
      this.cxWA = 1 - Math.exp(-1 / (0.001 * fs)); this.cxWR = 1 - Math.exp(-1 / (0.02 * fs));
      // silence gate
      this.ga = Math.round((fs * GATE_AHEAD_MS) / 1000);
      this.gdl = new Float32Array(this.ga); this.gi = 0;
      this.gEnv = 0; this.gHold = 0; this.gRun = 0; this.gSure = Math.round((fs * GATE_SURE_MS) / 1000); this.gG = 0; this.outMs = 0; this.outFloorDb = -80;
      this.gEnvA = 1 - Math.exp(-1 / (0.003 * fs)); this.gEnvR = 1 - Math.exp(-1 / (0.04 * fs)); this.gOpen = 1 - Math.exp(-1 / (0.0015 * fs)); this.gClose = 1 - Math.exp(-1 / (0.05 * fs));
      this.gThr = 1e-6;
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
      if (isSpeech) { this.hang = 12; this.vadHang = 35; this.gHold = Math.round((this.fs * GATE_HOLD_MS * (whisper ? 1.8 : 1)) / 1000); } else { if (this.hang > 0) this.hang--; if (this.vadHang > 0) this.vadHang--; }
      this.speech = isSpeech;
      if (this.bwe) this.bwe.judge(isSpeech);
      const v = this.vadHang > 0;
      if (v !== this.vad) { this.vad = v; if (this.report) this.report({ vad: v }); }

      if (isSpeech) {
        this.speechFrames++;
        if (this.speechFrames % 1000 === 500 && this.report && this.opts.polish && this.opts.level && !whisper) this.report({ profile: this.snapshot() });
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
        const ta = Math.max(1 / (this.speechFrames + this.memFrames), FRAME_MS / 5000);
        for (let i = 0; i < BANDS.length; i++) this.anMs[i] += ta * (this.anAcc[i] / this.frameLen - this.anMs[i]);
      } else if (!this.opts.level) {
        this.gainDb += clamp(0 - this.gainDb, -0.2, 0.2);
      }
      this.gainTarget = lin(this.gainDb);

      if (++this.eqTick >= 10) {
        this.eqTick = 0;
        if (this.speechFrames + this.memFrames > 80) {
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
      // room noise as the mic hears it (only learnt between words), and what
      // it would be after all the gain the voice gets: level, then make-up
      if (this.hasRaw) {
        const rd = 10 * Math.log10(this.rawMs / this.frameLen + 1e-12);
        if (rd < this.rawFloorDb) this.rawFloorDb = Math.max(rd, -100);
        else if (!isSpeech) this.rawFloorDb += rd > this.rawFloorDb + 10 ? 0.1 : 0.01; // fast out of a start-up silence
        const make = this.opts.polish ? (whisper ? 13 : 10) : 0;
        const outNoise = this.rawFloorDb + this.gainDb + make;
        const depth = this.opts.depth !== false && this.vadHang > 0 && this.speechFrames > 50;
        this.rawTarget = depth ? clamp(lin(MASKED_NOISE - outNoise), 0, RAW_MAX) : 0;
      }
      this.rawMs = 0;
      if (this.hasRaw) {
        // the top band's room noise: starts high (restoring nothing), drops at
        // once to the quietest moment heard, creeps back up between words.
        // Digital silence (a mic still opening) doesn't count.
        const cp = this.cxMs / this.frameLen;
        if (cp > 1e-11) {
          if (cp < this.cxFloor) this.cxFloor = cp;
          else if (!isSpeech) this.cxFloor *= cp > this.cxFloor * 10 ? 1.12 : 1.0023;
        }
      }
      this.cxMs = 0;
      // gate: opens a little above what's left between words
      const od = 10 * Math.log10(this.outMs / this.frameLen + 1e-12);
      if (od < this.outFloorDb) this.outFloorDb = od; else this.outFloorDb += 0.02;
      this.outMs = 0;
      // (a power, compared with a short running power of what's coming)
      this.gThr = Math.pow(10, clamp(Math.max(this.outFloorDb + (whisper ? 18 : 24), whisper ? -60 : -50), -72, -30) / 10);
      if (this.report) this.report({ meter: { speech: isSpeech, gain: this.gainDb, peak: this.peakOut } });
      this.peakOut = 0;
      this.fi = 0; this.fms = 0; this.fk = 0;
      for (let i = 0; i < BANDS.length; i++) this.anAcc[i] = 0;
    }

    // Mic memory: what this voice has learnt about a mic (its level, its tone
    // and whether its top end is missing) is kept on the device, so the next
    // time the same mic opens, the voice sounds right from the first word
    // instead of settling over the first few seconds. It keeps adapting from
    // there, so a different room or distance is followed as before.
    snapshot() {
      return {
        v: 1, g: +this.gainDb.toFixed(2), k: this.msK,
        eq: this.eqDb.map((d) => +d.toFixed(2)), an: this.anMs.slice(),
        bwe: this.bwe && this.bwe.mode && this.bwe.mix > 0.5 ? this.bwe.mode : null,
      };
    }
    restore(p) {
      const nb = BANDS.length, ok = (x) => typeof x === "number" && isFinite(x);
      if (!p || p.v !== 1 || !ok(p.g) || !ok(p.k) || !(p.k > 0)) return false;
      if (!Array.isArray(p.eq) || p.eq.length !== nb || !p.eq.every(ok)) return false;
      if (!Array.isArray(p.an) || p.an.length !== nb || !p.an.every((x) => ok(x) && x > 0)) return false;
      this.gainDb = clamp(p.g, -14, 30); this.gain = this.gainTarget = lin(this.gainDb);
      this.msK = this.msFast = p.k;
      // the level still starts its quick first-second check, so a mic that
      // is now further away or louder is matched within a fraction of a second;
      // the tone counts what it remembers as 1.5 s already heard
      this.memFrames = 150;
      for (let i = 0; i < nb; i++) {
        const b = BANDS[i];
        this.anMs[i] = p.an[i];
        this.eqDb[i] = clamp(p.eq[i], b.lo, b.hi);
        const g = this.opts.polish ? this.eqDb[i] : 0;
        this.eqSet[i] = g;
        this.eq[i].set(b.type, this.fs, b.f, b.q, g);
      }
      if (p.bwe && BWE_MODES[p.bwe] && this.opts.bwe !== false) {
        // on from the start; judged again on this session's own sound after
        // 2.5 s of talking, and faded out if the top end is there after all
        if (!this.bwe) this.bwe = new Bwe(this.fs);
        this.bwe.setup(p.bwe); this.bwe.mode = p.bwe; this.bwe.mix = 1; this.bwe.frames = 0;
      }
      return true;
    }

    // raw: the untouched mic, time-aligned. clip: your own soundboard clip,
    // added after the gate and before the limiter, so it is never gated or
    // squashed and a clip over your voice can't clip.
    process(buf, raw, clip) {
      const n = buf.length, polish = this.opts.polish, nb = BANDS.length;
      this.hasRaw = !!raw;
      if (this.opts.bwe !== false && !this.bwe) this.bwe = new Bwe(this.fs);
      const bwe = this.opts.bwe !== false ? this.bwe : null;
      const gate = this.opts.gate !== false;
      const hold = Math.round((this.fs * GATE_HOLD_MS * (this.opts.whisper ? 1.8 : 1)) / 1000);
      // whisper mode: a gentler, lower compressor, so soft detail keeps its shape
      const fs8 = this.fs >> 3; // pops are only judged after an eighth of a second of speech
      const cThr = this.opts.whisper ? 30 : 24, cSlope = this.opts.whisper ? 0.5 : 2 / 3, cMake = this.opts.whisper ? 13 : 10;
      for (let s = 0; s < n; s++) {
        let x = buf[s];
        if (x !== x) x = 0;
        if (raw) {
          // denoised voice blended with the untouched mic: a fixed trace of
          // the room always, more while talking in a quiet room
          let r = raw[s];
          if (r !== r) r = 0;
          this.rawMs += r * r;
          this.rawMix += (this.rawTarget - this.rawMix) * 0.0005;
          const m = this.rawMix;
          x = (1 - m) * x + (m > this.trace ? m : this.trace) * r;
        }
        // consonant restore (see CRISP_HZ)
        if (raw && this.opts.crisp !== false) {
          const r = raw[s] || 0;
          const hr = this.cxR2.run(this.cxR1.run(r)), hx = this.cxX2.run(this.cxX1.run(x));
          const pr = hr * hr, px = hx * hx;
          this.cxMs += pr;
          this.cxER += (pr - this.cxER) * (pr > this.cxER ? this.cxA : this.cxRl);
          this.cxEX += (px - this.cxEX) * (px > this.cxEX ? this.cxA : this.cxRl);
          let t = 0;
          if (this.vadHang > 0 && this.cxER > this.cxFloor * CRISP_LIN) {
            const snr = 10 * Math.log10(this.cxER / this.cxFloor), kept = 10 * Math.log10((this.cxEX + 1e-20) / this.cxER);
            t = clamp((snr - CRISP_SNR) / 10, 0, 1) * clamp((kept + 14) / 8, 0, 1);
          }
          this.cxW += (t - this.cxW) * (t > this.cxW ? this.cxWA : this.cxWR);
          if (this.cxW > 1e-4) x += this.cxW * (hr - hx);
        }
        // a missing top end, regrown (judged on the untouched mic when there is one)
        if (bwe) { bwe.listen(raw ? raw[s] || 0 : x); x = bwe.run(x); }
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

        // silence gate, heard 5 ms ahead
        const xx = x * x;
        this.gEnv += (xx - this.gEnv) * (xx > this.gEnv ? this.gEnvA : this.gEnvR);
        if (!gate) this.gHold = hold;
        else {
          this.gRun = this.gEnv > this.gThr ? this.gRun + 1 : 0;
          if (this.gRun >= this.gSure) this.gHold = hold;
          else if (this.gHold > 0) this.gHold--;
        }
        const gt = this.gHold > 0 ? 1 : 0;
        this.gG += (gt - this.gG) * (gt > this.gG ? this.gOpen : this.gClose);
        const xd = this.gdl[this.gi];
        this.gdl[this.gi] = x;
        if (++this.gi >= this.ga) this.gi = 0;
        this.outMs += xd * xd;
        x = this.gG < 1e-4 ? 0 : xd * this.gG;
        if (clip) x += clip[s];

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

  // ---------- bandwidth extension ----------
  // Bluetooth headsets and some built-in mics send only the voice below about
  // 8 kHz (or 4 kHz on older headsets): the s, t and air above it are simply
  // missing, which is what makes them sound dull and "on the phone". This
  // notices the missing top (a cliff far steeper than any voice) and grows a
  // new one from the octave just below: that octave is shifted up, keeping
  // its exact rhythm, so every s and t gets its sparkle back, then shaped to
  // fall off the way a real voice does. It costs no data: the codec spends
  // the same bits, just across the whole band.
  const HA = [0.6923878, 0.9360654322959, 0.988229522686, 0.9987488452737].map((a) => a * a);
  const HB = [0.4021921162426, 0.856171088242, 0.9722909545651, 0.9952884791278].map((a) => a * a);
  class Allpass {
    constructor(c) { this.c = c; this.s = new Float64Array(c.length * 4); }
    run(x) {
      const c = this.c, s = this.s;
      for (let i = 0, j = 0; i < c.length; i++, j += 4) {
        const y = c[i] * (x + s[j + 3]) - s[j + 1];
        s[j + 1] = s[j]; s[j] = x; s[j + 3] = s[j + 2]; s[j + 2] = y; x = y;
      }
      return x;
    }
  }
  // the cliff, the two bands it's judged between ([from, to] Hz), and the
  // extension's gains
  const BWE_MODES = {
    wb: { fc: 7600, lo: [5400, 7300], hi: [8500, 11000], g: [0.5, 0.22] },
    nb: { fc: 3500, lo: [2300, 3300], hi: [4300, 6000], g: [0.45, 0.2] },
  };
  // steep band: 8th or 16th-order high-pass then 4th-order low-pass (a voice's own
  // slope must not leak into the band above a cliff)
  class Band {
    constructor(fs, lo, hi, n) {
      this.f = [];
      for (let i = 0; i < n; i++) for (const q of [0.51, 0.6, 0.9, 2.56]) this.f.push(new Biquad().set("high", fs, lo, q));
      for (const q of [0.54, 1.31]) this.f.push(new Biquad().set("low", fs, hi, q));
    }
    run(x) { const f = this.f; for (let i = 0; i < f.length; i++) x = f[i].run(x); return x; }
  }
  class Bwe {
    constructor(fs) {
      this.fs = fs;
      this.det = {};
      for (const k of Object.keys(BWE_MODES)) {
        const m = BWE_MODES[k];
        this.det[k] = { lo: new Band(fs, m.lo[0], m.lo[1], 1), hi: new Band(fs, m.hi[0], m.hi[1], 2), eLo: 0, eHi: 0, aLo: 0, aHi: 0 };
      }
      this.mode = null; this.frames = 0; this.mix = 0;
      this.ia = new Allpass(HA); this.ib = new Allpass(HB); this.d1 = 0;
      this.ph = 0;
      this.setup("wb");
    }
    setup(k) {
      const m = BWE_MODES[k], fs = this.fs;
      this.cfg = m;
      this.src1 = new Biquad().set("high", fs, m.fc / 2, 0.54); this.src2 = new Biquad().set("high", fs, m.fc / 2, 1.31);
      this.out1 = new Biquad().set("high", fs, m.fc, 0.54); this.out2 = new Biquad().set("high", fs, m.fc, 1.31);
      this.dph = (2 * Math.PI * (m.fc / 2)) / fs;
    }
    // input level, per sample, for the cliff test (only fed while someone talks)
    listen(x) {
      for (const k in this.det) { const d = this.det[k]; const a = d.lo.run(x), b = d.hi.run(x); d.eLo += a * a; d.eHi += b * b; }
    }
    // once per 10 ms frame of speech
    judge(speech) {
      for (const k in this.det) {
        const d = this.det[k];
        if (speech) { const r = 0.01; d.aLo += r * (d.eLo - d.aLo); d.aHi += r * (d.eHi - d.aHi); }
        d.eLo = 0; d.eHi = 0;
      }
      if (!speech) return;
      if (++this.frames < 250) return; // 2.5 s of talking first
      const ratio = (k) => { const d = this.det[k]; return 10 * Math.log10((d.aHi + 1e-15) / (d.aLo + 1e-15)); };
      let want = null;
      if (ratio("nb") < -26 && this.det.nb.aLo > 1e-9) want = "nb";
      else if (ratio("wb") < -26 && this.det.wb.aLo > 1e-9) want = "wb";
      if (this.mode && !want) {
        // stay on unless the top is clearly back (a different mic)
        if (ratio(this.mode) < -20) want = this.mode;
      }
      if (want !== this.mode) {
        if (want && want !== this.mode) this.setup(want);
        this.mode = want;
      }
    }
    run(x) {
      const tgt = this.mode ? 1 : 0;
      this.mix += (tgt - this.mix) * 2e-5; // about a second to fade in or out
      if (this.mix < 1e-4 && !this.mode) return x;
      const src = this.src2.run(this.src1.run(x));
      const i = this.d1; this.d1 = this.ia.run(src); const q = this.ib.run(src);
      this.ph += this.dph; if (this.ph > 2 * Math.PI) this.ph -= 2 * Math.PI;
      const c1 = Math.cos(this.ph), s1 = Math.sin(this.ph), c2 = c1 * c1 - s1 * s1, s2 = 2 * s1 * c1;
      const g = this.cfg.g;
      const up = g[0] * (i * c1 + q * s1) + g[1] * (i * c2 + q * s2);
      return x + this.mix * this.out2.run(this.out1.run(up));
    }
  }
  root.RadiochanBwe = Bwe;

  // ---------- anonymous voice ----------
  // A phase vocoder that rebuilds the voice as a different person rather than
  // shifting it by a fixed amount (a fixed shift can simply be shifted back).
  //  - Pitch: each frame's pitch is found, then mapped onto a new average
  //    that is half the speaker's own (moved 3 to 8 semitones) and half a
  //    level picked at random for this visit, with the rise and fall squeezed
  //    by a random amount. The speaker's pitch level and range are not kept
  //    as they were, so a fixed shift back doesn't recover them.
  //  - Vocal tract: the spectral envelope is smoothed (fine personal detail
  //    is dropped, not moved), stretched by two different random amounts
  //    below and above about 1.4 kHz, tilted and given two random resonances.
  //  - Phases are locked to the nearest spectral peak, which keeps the voice
  //    clear and present instead of the usual phasey, underwater sound.
  // Costs one 2048-sample window of delay (43 ms).
  const N = 2048, HOP = 512, HALF = N / 2, OS = N / HOP, LIFT = 40;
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
  const TWO_PI = 2 * Math.PI;
  const wrap = (x) => x - TWO_PI * Math.round(x / TWO_PI);

  class Changer {
    constructor(fs) {
      this.fs = fs;
      this.dir = 1; this.semis = 4; this.abs = 180; this.comp = 0.6; this.lo = 0.88; this.hi = 0.9; this.tilt = 0; this.bumps = [];
      this.inBuf = new Float32Array(N); this.outAcc = new Float64Array(N + HOP); this.outBuf = new Float32Array(HOP);
      this.pos = 0;
      this.re = new Float64Array(N); this.im = new Float64Array(N);
      this.cr = new Float64Array(N); this.ci = new Float64Array(N);
      const H = HALF + 1;
      this.mag = new Float64Array(H); this.frq = new Float64Array(H); this.ph = new Float64Array(H); this.env = new Float64Array(H);
      this.sMag = new Float64Array(H); this.sFrq = new Float64Array(H); this.src = new Int32Array(H);
      this.last = new Float64Array(H); this.sum = new Float64Array(H); this.outM = new Float64Array(H);
      this.peak = new Int32Array(H); this.shape = new Float64Array(H); this.map = new Float64Array(H);
      this.spk = 0; this.spkN = 0; this.hist = [0, 0, 0]; this.ratio = 1; this.voiced = false;
      this.build();
    }
    // the new vocal tract: where each output bin reads the old envelope from,
    // and what is added to it
    set(o) {
      this.dir = o.dir < 0 ? -1 : 1;
      if (o.semis >= 2 && o.semis <= 8) this.semis = o.semis;
      if (o.abs > 60 && o.abs < 400) this.abs = o.abs;
      if (o.comp > 0.2 && o.comp <= 1) this.comp = o.comp;
      if (o.lo > 0.6 && o.lo < 1.5) this.lo = o.lo;
      if (o.hi > 0.6 && o.hi < 1.5) this.hi = o.hi;
      this.tilt = +o.tilt || 0;
      this.bumps = Array.isArray(o.bumps) ? o.bumps.slice(0, 4) : [];
      // until a pitch has been heard, move by the visit's plain amount
      if (!this.spkN) this.ratio = Math.pow(2, (this.dir * Math.max(this.semis, 3)) / 12);
      this.build();
    }
    build() {
      const bin = this.fs / N, split = 1400 / bin, lo = this.lo, hi = this.hi;
      for (let k = 0; k <= HALF; k++) {
        // output bin k reads the input envelope at x: one stretch below the
        // split, another above it, joined without a step
        const x = k <= split * lo ? k / lo : split + (k - split * lo) / hi;
        this.map[k] = Math.min(x, HALF);
        const hz = k * bin;
        let add = this.tilt * Math.log2(Math.max(hz, 200) / 1000) * 0.115;
        for (const b of this.bumps) { const d = (hz - b[0]) / b[2]; add += b[1] * 0.115 * Math.exp(-0.5 * d * d); }
        this.shape[k] = add;
      }
    }
    frame() {
      const { re, im, cr, ci, mag, frq, ph, env, sMag, sFrq, src, last, sum, outM, peak } = this;
      const fs = this.fs, bin = fs / N, expct = (TWO_PI * HOP) / N;
      let pow = 0;
      for (let i = 0; i < N; i++) { const v = this.inBuf[i]; pow += v * v; re[i] = v * WIN[i]; im[i] = 0; }
      fft(re, im, false);
      for (let k = 0; k <= HALF; k++) {
        const m = Math.hypot(re[k], im[k]), p = Math.atan2(im[k], re[k]);
        const d = wrap(p - last[k] - k * expct);
        last[k] = p; ph[k] = p;
        mag[k] = m;
        frq[k] = k * bin + ((OS * d) / TWO_PI) * bin;
      }
      // cepstrum: its low part is the spectral envelope, its peak is the pitch
      for (let k = 0; k <= HALF; k++) { cr[k] = Math.log(mag[k] + 1e-7); ci[k] = 0; }
      for (let k = 1; k < HALF; k++) { cr[N - k] = cr[k]; ci[N - k] = 0; }
      fft(cr, ci, true);
      const qLo = Math.floor(fs / 420), qHi = Math.min(HALF - 1, Math.ceil(fs / 65));
      let best = 0, bq = 0;
      for (let i = qLo; i <= qHi; i++) { const v = cr[i] / N; if (v > best) { best = v; bq = i; } }
      const rms = Math.sqrt(pow / N);
      const voiced = rms > 0.003 && best > 0.085;
      for (let i = 0; i < N; i++) { cr[i] /= N; ci[i] = 0; if (i > LIFT && i < N - LIFT) cr[i] = 0; }
      fft(cr, ci, false);
      for (let k = 0; k <= HALF; k++) env[k] = cr[k];
      // the frame's pitch ratio: speaker pitch -> this visit's voice
      if (voiced) {
        const f0 = fs / bq, h = this.hist;
        h[0] = h[1]; h[1] = h[2]; h[2] = f0;
        const med = h[0] && h[1] ? Math.max(Math.min(h[0], h[1]), Math.min(Math.max(h[0], h[1]), h[2])) : f0;
        // the speaker's usual pitch, learned over the first few seconds
        this.spkN = Math.min(this.spkN + 1, 300);
        this.spk = this.spk ? this.spk * Math.exp(Math.log(med / this.spk) / this.spkN) : med;
        // the new average: half relative, half this visit's own level, kept
        // between 3 and 8 semitones away from the speaker in the chosen way
        const base = this.spk * Math.pow(2, (this.dir * this.semis) / 12);
        let st = 12 * Math.log2(Math.sqrt(base * this.abs) / this.spk);
        st = this.dir > 0 ? Math.max(3, Math.min(8, st)) : Math.max(-8, Math.min(-3, st));
        const out = this.spk * Math.pow(2, st / 12) * Math.pow(med / this.spk, this.comp);
        let r = out / med;
        r = Math.max(0.5, Math.min(2, r));
        this.ratio += (r - this.ratio) * 0.4;
      }
      this.voiced = voiced;
      // move the pitch on the flattened spectrum
      sMag.fill(0); sFrq.fill(0); src.fill(-1);
      const p = this.ratio;
      for (let k = 0; k <= HALF; k++) {
        const j = Math.round(k * p);
        if (j > HALF) break;
        const flat = mag[k] * Math.exp(-env[k]);
        if (flat > sMag[j]) { sFrq[j] = frq[k] * p; src[j] = k; }
        sMag[j] += flat;
      }
      // the new vocal tract
      for (let k = 0; k <= HALF; k++) {
        const x = this.map[k], i0 = x | 0;
        const e = i0 >= HALF ? env[HALF] : env[i0] + (env[i0 + 1] - env[i0]) * (x - i0);
        outM[k] = sMag[k] * Math.exp(e + this.shape[k]);
      }
      // phase: peaks run on, the bins around a peak keep their shape to it
      let np = 0;
      for (let k = 1; k < HALF; k++) if (outM[k] > outM[k - 1] && outM[k] >= outM[k + 1] && src[k] >= 0) peak[np++] = k;
      for (let n = 0; n < np; n++) {
        const k = peak[n];
        sum[k] = wrap(sum[k] + (TWO_PI * (sFrq[k] - k * bin) / bin) / OS + k * expct);
      }
      let pi = 0;
      for (let k = 0; k <= HALF; k++) {
        if (np) {
          while (pi < np - 1 && Math.abs(peak[pi + 1] - k) <= Math.abs(peak[pi] - k)) pi++;
          const pk = peak[pi];
          if (k !== pk) {
            if (src[k] >= 0 && src[pk] >= 0) sum[k] = wrap(sum[pk] + ph[src[k]] - ph[src[pk]]);
            else sum[k] = wrap(sum[k] + (TWO_PI * (sFrq[k] - k * bin) / bin) / OS + k * expct);
          }
        } else sum[k] = wrap(sum[k] + k * expct);
        re[k] = outM[k] * Math.cos(sum[k]); im[k] = outM[k] * Math.sin(sum[k]);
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

  // ---------- clipped peaks ----------
  // A mic turned up too far flattens every loud peak against full scale,
  // which sounds like crackle and can't be fixed further down the chain. A
  // short flattened run (up to CLIP_RUN samples, about 1 ms) is redrawn as
  // the smooth curve the wave was following into and out of it, so a mic
  // that only just clips sounds clean. Longer runs are left alone (too much
  // is missing to guess); the page counts them and tells the speaker.
  const CLIP_AT = 0.999, CLIP_RUN = 96, CLIP_K = 3, CLIP_DELAY = 112, CLIP_RING = 256;
  class Declip {
    constructor() {
      this.r = new Float32Array(CLIP_RING); this.n = 0; this.start = -1; this.sign = 0;
      this.pa = 0; this.pb = -1e9; this.ps = 0;
      this.runs = 0; this.long = 0;
      this.A = new Float64Array(16); this.b = new Float64Array(4);
    }
    // a cubic through the CLIP_K good samples on each side (least squares),
    // drawn across the flat run from a + 1 to b - 1
    fix(a, b, sg) {
      const r = this.r, M = CLIP_RING - 1, k = CLIP_K, sc = 1 / (b - a);
      for (let i = a - k + 1; i <= a; i++) if (Math.abs(r[i & M]) >= CLIP_AT) return false;
      for (let i = b; i < b + k; i++) if (Math.abs(r[i & M]) >= CLIP_AT) return false;
      const A = this.A, B = this.b;
      A.fill(0); B.fill(0);
      const add = (i) => {
        const t = (i - a) * sc, y = r[i & M];
        let tp = 1;
        const pw = [1, t, t * t, t * t * t];
        for (let p = 0; p < 4; p++) { B[p] += y * pw[p]; for (let q = 0; q < 4; q++) A[p * 4 + q] += pw[p] * pw[q]; }
        return tp;
      };
      for (let i = a - k + 1; i <= a; i++) add(i);
      for (let i = b; i < b + k; i++) add(i);
      // solve A c = B (Gaussian elimination, partial pivoting)
      for (let c = 0; c < 4; c++) {
        let piv = c;
        for (let rr = c + 1; rr < 4; rr++) if (Math.abs(A[rr * 4 + c]) > Math.abs(A[piv * 4 + c])) piv = rr;
        if (Math.abs(A[piv * 4 + c]) < 1e-12) return false;
        if (piv !== c) { for (let q = 0; q < 4; q++) { const t = A[c * 4 + q]; A[c * 4 + q] = A[piv * 4 + q]; A[piv * 4 + q] = t; } const t = B[c]; B[c] = B[piv]; B[piv] = t; }
        for (let rr = c + 1; rr < 4; rr++) {
          const f = A[rr * 4 + c] / A[c * 4 + c];
          for (let q = c; q < 4; q++) A[rr * 4 + q] -= f * A[c * 4 + q];
          B[rr] -= f * B[c];
        }
      }
      const co = [0, 0, 0, 0];
      for (let c = 3; c >= 0; c--) { let v = B[c]; for (let q = c + 1; q < 4; q++) v -= A[c * 4 + q] * co[q]; co[c] = v / A[c * 4 + c]; }
      for (let i = a + 1; i < b; i++) {
        const t = (i - a) * sc;
        let y = co[0] + t * (co[1] + t * (co[2] + t * co[3]));
        // never inside the flat part, never more than twice full scale
        if (sg > 0) y = y < CLIP_AT ? CLIP_AT : y > 2 ? 2 : y; else y = y > -CLIP_AT ? -CLIP_AT : y < -2 ? -2 : y;
        r[i & M] = y;
      }
      return true;
    }
    process(buf) {
      const r = this.r, M = CLIP_RING - 1;
      for (let s = 0; s < buf.length; s++) {
        let x = buf[s];
        if (x !== x) x = 0;
        const n = this.n;
        r[n & M] = x;
        // a run that ended earlier: the good samples after it are now known
        if (n === this.pb + CLIP_K - 1) {
          const L = this.pb - this.pa - 1;
          if (L >= 2 && L <= CLIP_RUN) { if (this.fix(this.pa, this.pb, this.ps)) this.runs++; } else if (L > CLIP_RUN) this.long++;
          this.pb = -1e9;
        }
        const c = x >= CLIP_AT ? 1 : x <= -CLIP_AT ? -1 : 0;
        if (this.start < 0) {
          if (c) { this.start = n; this.sign = c; }
        } else if (c !== this.sign) {
          if (!c) { if (this.pb < 0) { this.pa = this.start - 1; this.pb = n; this.ps = this.sign; } this.start = -1; }
          else { this.start = n; this.sign = c; } // flipped straight to the other rail: nothing to draw from
        }
        buf[s] = r[(n - CLIP_DELAY) & M];
        this.n = n + 1;
      }
    }
  }
  root.RadiochanDeclip = Declip;

  if (typeof registerProcessor === "function") {
    // first in the chain, before anything else smooths the flattened peaks
    registerProcessor("radiochan-declip", class extends AudioWorkletProcessor {
      constructor() {
        super();
        this.d = new Declip(); this.t = 0;
      }
      process(inputs, outputs) {
        const i = inputs[0] && inputs[0][0], o = outputs[0] && outputs[0][0];
        if (!o) return true;
        if (i) o.set(i); else o.fill(0);
        this.d.process(o); // bit for bit the same when nothing clips, 2.3 ms later
        // once a second: how many runs were redrawn, and how many too long to
        this.t += o.length;
        if (this.t >= sampleRate) {
          this.t = 0;
          if (this.d.runs || this.d.long) this.port.postMessage({ clip: { fixed: this.d.runs, long: this.d.long } });
          this.d.runs = 0; this.d.long = 0;
        }
        return true;
      }
    });
    registerProcessor("radiochan-polish", class extends AudioWorkletProcessor {
      constructor() {
        super();
        this.p = new Polish(sampleRate);
        let tick = 0, last = null;
        this.p.report = (m) => {
          if (m.meter) { last = m.meter; if (++tick % 5) return; }
          if (m.profile && this.ch) return; // never remember a disguised voice
          this.port.postMessage(m);
        };
        this.ch = null;
        this.port.onmessage = (e) => {
          const d = e.data || {};
          if (d.opts) Object.assign(this.p.opts, d.opts);
          if (typeof d.trace === "number") this.p.trace = d.trace;
          if (d.profile && !this.ch) this.p.restore(d.profile);
          if ("anon" in d) {
            if (!d.anon) this.ch = null;
            else { this.ch = this.ch || new Changer(sampleRate); this.ch.set(d.anon); }
          }
        };
      }
      process(inputs, outputs) {
        const i = inputs[0] && inputs[0][0], o = outputs[0] && outputs[0][0];
        if (!o) return true;
        const r = inputs[1] && inputs[1][0];
        if (i) o.set(i); else o.fill(0);
        // the voice changer needs the room trace mixed in before it, as before
        if (this.ch && r) { const t = this.p.trace; for (let k = 0; k < o.length; k++) o[k] += t * r[k]; }
        if (this.ch) this.ch.process(o);
        const c = inputs[2] && inputs[2][0];
        this.p.process(o, this.ch ? null : r, c || null);
        return true;
      }
    });
  }
})(typeof globalThis !== "undefined" ? globalThis : this);
