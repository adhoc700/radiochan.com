// radiochan voice. Everything here runs on the speaker's own device:
// mic -> browser echo cancel -> 80 Hz rumble filter -> RNNoise noise removal
// -> polish (denoise depth matched to the room, auto level, auto tone, pop
// guard, de-esser, compressor, silence gate, limiter) -> out. Whisper mode
// retunes the chain for soft, close voices.
// No servers, no accounts, nothing metered.
(() => {
  "use strict";
  const BASE = "/assets/voice/";
  const VER = "?v=12";
  const DEFAULTS = { ns: true, level: true, polish: true, echo: true, anon: false, clarity: false, night: false, headphones: false, whisper: false, ptt: false, micId: "", outId: "" };
  const settings = Object.assign({}, DEFAULTS);
  try { Object.assign(settings, JSON.parse(localStorage.getItem("rc_voice") || "{}")); } catch {}
  const listeners = new Set();
  // What the channel allows. A host can switch voice changers off.
  const policy = { anon: true };
  const anonOn = () => !!settings.anon && policy.anon;

  // Anonymous voice: a fresh random disguise every visit (never stored, so
  // two visits can't be linked by it). Each one is a whole new voice: a pitch
  // level partly of its own, a squeezed pitch range, a vocal tract stretched
  // by different amounts low and high, a tilt and two resonances of its own.
  // Pitch and vocal-tract size still move the same way, which keeps it human.
  let disguise = null;
  function roll() {
    const r = (a, b) => a + Math.random() * (b - a);
    const deeper = disguise ? !disguise.deeper : Math.random() < 0.5;
    const lo = deeper ? r(0.83, 0.9) : r(1.1, 1.19);
    const bump = () => [r(450, 3600), (Math.random() < 0.5 ? -1 : 1) * r(1.5, 3.5), r(250, 650)];
    disguise = {
      deeper,
      dir: deeper ? -1 : 1,
      semis: r(3, 5.5),
      abs: deeper ? r(92, 130) : r(170, 235),
      comp: r(0.5, 0.72),
      lo,
      hi: Math.min(1.25, Math.max(0.78, lo * r(0.94, 1.06))),
      tilt: r(-1.5, 1.5),
      bumps: [bump(), bump()],
    };
    for (const cap of live) if (cap.rewire) cap.rewire();
  }

  let ctx = null;
  let ready = null;      // promise: worklets loaded
  let wasm = null;
  let hasNs = false;
  const live = new Set(); // active captures

  const simd = () => {
    try { return WebAssembly.validate(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11])); } catch { return false; }
  };

  function load() {
    if (ready) return ready;
    ready = (async () => {
      const AC = window.AudioContext || window.webkitAudioContext;
      ctx = new AC({ sampleRate: 48000, latencyHint: "interactive" });
      if (!ctx.audioWorklet) throw new Error("no worklet support");
      await ctx.audioWorklet.addModule(BASE + "polish-worklet.js" + VER);
      // Noise removal is optional: if it can't load, the rest still runs.
      try {
        if (ctx.sampleRate !== 48000) throw new Error("needs 48 kHz");
        const [buf] = await Promise.all([
          fetch(BASE + (simd() ? "rnnoise_simd.wasm" : "rnnoise.wasm") + VER).then((r) => { if (!r.ok) throw new Error("wasm " + r.status); return r.arrayBuffer(); }),
          ctx.audioWorklet.addModule(BASE + "rnnoise-worklet.js" + VER),
        ]);
        wasm = buf;
        hasNs = true;
      } catch (e) { console.warn("noise removal unavailable", e); }
    })();
    ready.catch(() => { ready = null; });
    return ready;
  }

  function constraints(chain) {
    return {
      audio: {
        ...(settings.micId ? { deviceId: { ideal: settings.micId } } : {}),
        channelCount: 1, sampleRate: 48000, sampleSize: 16,
        echoCancellation: !!settings.echo,
        // With our own chain running, the browser's cruder versions stay off.
        noiseSuppression: chain ? !hasNs && settings.ns : !!settings.ns,
        autoGainControl: chain ? false : !!settings.level,
      },
    };
  }

  // Mic memory: the level and tone the chain learnt for each mic, kept on
  // this device only (never sent), so a known mic sounds right from the first
  // word. Not kept for whisper or anonymous voice, or with polish or auto
  // level off.
  const MICS = "rc_mics";
  const memOk = () => settings.level && settings.polish && !settings.whisper && !anonOn();
  const micKey = (raw) => {
    const t = raw.getAudioTracks()[0];
    if (!t) return null;
    const id = t.label || (t.getSettings ? t.getSettings().deviceId : "") || "";
    return id ? id + "|" + (settings.ns && hasNs ? 1 : 0) : null;
  };
  const micMem = () => { try { return JSON.parse(localStorage.getItem(MICS)) || {}; } catch { return {}; } };
  const micSave = (key, p) => {
    const all = micMem();
    all[key] = { p, t: Date.now() };
    const keys = Object.keys(all).sort((a, b) => all[b].t - all[a].t);
    for (const k of keys.slice(6)) delete all[k];
    try { localStorage.setItem(MICS, JSON.stringify(all)); } catch {}
  };

  // Opens the mic and returns { stream, raw, stop(), onVad, onMeter, chain }.
  // `stream` is what gets sent; `raw` is the untouched mic.
  async function capture() {
    let chain = true;
    try { await load(); } catch (e) { console.warn("voice chain unavailable", e); chain = false; }
    const raw = await navigator.mediaDevices.getUserMedia(constraints(chain));
    if (anonOn() && !chain) { raw.getTracks().forEach((t) => t.stop()); throw new Error("anonymous voice can't run in this browser, so the mic stayed off"); }
    const cap = { raw, stream: raw, chain: false, onVad: null, onMeter: null, stop() { raw.getTracks().forEach((t) => t.stop()); } };
    if (!chain) return cap;
    try {
      await ctx.resume();
      const src = ctx.createMediaStreamSource(raw);
      // mic peaks flattened by too much input level are redrawn first
      let declip = null;
      try { declip = new AudioWorkletNode(ctx, "radiochan-declip", { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1], channelCount: 1, channelCountMode: "explicit" }); } catch (e) { console.warn("declip unavailable", e); }
      const hp = ctx.createBiquadFilter();
      hp.type = "highpass"; hp.frequency.value = 80; hp.Q.value = 0.707;
      const polish = new AudioWorkletNode(ctx, "radiochan-polish", { numberOfInputs: 3, numberOfOutputs: 1, outputChannelCount: [1], channelCount: 1, channelCountMode: "explicit" });
      const dest = ctx.createMediaStreamDestination();
      dest.channelCount = 1;
      let ns = null;
      // the untouched mic, time-aligned with the denoised voice: polish keeps
      // a trace of it and blends more back in while you talk in a quiet room
      const dry = ctx.createDelay(0.1);
      dry.delayTime.value = 992 / 48000; // the denoiser's own delay
      const wire = () => {
        try { hp.disconnect(); dry.disconnect(); } catch {}
        if (ns) { try { ns.disconnect(); } catch {} }
        if (settings.ns && hasNs) {
          if (!ns) ns = new AudioWorkletNode(ctx, "@sapphi-red/web-noise-suppressor/rnnoise", { processorOptions: { maxChannels: 1, wasmBinary: wasm }, channelCount: 1, channelCountMode: "explicit", outputChannelCount: [1] });
          hp.connect(ns); ns.connect(polish);
          // A trace of the room (24 dB down, time-aligned with the cleaned
          // voice) stays in: total digital silence between words sounds like
          // the line dropped, and the trace masks the denoiser's artefacts.
          hp.connect(dry); dry.connect(polish, 0, 1);
        } else hp.connect(polish);
        if (anonOn() && !disguise) roll();
        // whispers get lifted a long way, so the room trace goes down to match
        polish.port.postMessage({ opts: { level: !!settings.level, polish: !!settings.polish, whisper: !!settings.whisper }, trace: settings.whisper ? 0.02 : 0.063, anon: anonOn() ? disguise : null });
      };
      if (declip) { src.connect(declip); declip.connect(hp); declip.port.onmessage = (e) => { if (e.data.clip && cap.onClip) cap.onClip(e.data.clip); }; } else src.connect(hp);
      wire();
      polish.connect(dest);
      const key = micKey(raw);
      if (key && memOk()) { const m = micMem()[key]; if (m && m.p) polish.port.postMessage({ profile: m.p }); }
      polish.port.onmessage = (e) => {
        const d = e.data;
        if (d.profile && key && memOk()) micSave(key, d.profile);
        if (d.vad !== undefined && cap.onVad) cap.onVad(d.vad);
        if (d.meter && cap.onMeter) cap.onMeter(d.meter);
      };
      cap.stream = dest.stream;
      cap.dest = dest;
      // soundboard clips go in through the chain's last stage (see mix)
      const clipIn = ctx.createGain();
      clipIn.connect(polish, 0, 2);
      cap.clipIn = clipIn;
      cap.chain = true;
      cap.rewire = wire;
      cap.stop = () => {
        live.delete(cap);
        raw.getTracks().forEach((t) => t.stop());
        dest.stream.getTracks().forEach((t) => t.stop());
        try { src.disconnect(); if (declip) { declip.disconnect(); declip.port.onmessage = null; } hp.disconnect(); dry.disconnect(); clipIn.disconnect(); polish.disconnect(); } catch {}
        if (ns) { try { ns.port.postMessage("destroy"); ns.disconnect(); } catch {} }
        polish.port.onmessage = null;
        if (!live.size && ctx) ctx.suspend().catch(() => {});
      };
      live.add(cap);
    } catch (e) {
      console.warn("voice chain failed, sending the plain mic", e);
      // never fall back to the real voice while anonymous voice is on
      if (anonOn()) { cap.stop(); throw new Error("anonymous voice couldn't start, so the mic stayed off"); }
    }
    return cap;
  }

  function set(key, value) {
    settings[key] = value;
    try { localStorage.setItem("rc_voice", JSON.stringify(settings)); } catch {}
    for (const cap of live) if (cap.rewire) cap.rewire();
    for (const fn of listeners) fn(key, value);
  }

  window.RCVoice = {
    settings, set, capture, roll, policy,
    setPolicy(k, v) { if (policy[k] === v) return; policy[k] = v; for (const cap of live) if (cap.rewire) cap.rewire(); },
    onChange(fn) { listeners.add(fn); },
    // Plays a sound into what this speaker sends (their own soundboard clips),
    // past the voice processing so it isn't gated or squashed, but through
    // the final limiter, so a clip over your voice never clips. Returns a stop
    // function, or null when no mic is open.
    mix(buffer, vol = 1) {
      const caps = [...live].filter((c) => c.clipIn);
      if (!caps.length || !ctx) return null;
      const srcs = caps.map((c) => {
        const s = ctx.createBufferSource(), g = ctx.createGain();
        s.buffer = buffer; g.gain.value = vol;
        s.connect(g); g.connect(c.clipIn);
        s.start();
        return s;
      });
      return () => srcs.forEach((s) => { try { s.stop(); } catch {} });
    },
    // changing these needs the mic to be reopened
    needsReopen: (key) => key === "echo" || key === "micId" || (key === "ns" && !hasNs),
  };
})();
