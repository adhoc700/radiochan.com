// radiochan voice. Everything here runs on the speaker's own device:
// mic -> browser echo cancel -> 80 Hz rumble filter -> RNNoise noise removal
// -> polish (auto level, auto tone, de-esser, compressor, limiter) -> out.
// No servers, no accounts, nothing metered.
(() => {
  "use strict";
  const BASE = "/assets/voice/";
  const VER = "?v=4";
  // Seat-placed voices start on where they help: computers. Phones keep plain
  // playback, which is what lets a channel play on with the screen locked.
  const phone = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && /Macintosh/.test(navigator.userAgent));
  const DEFAULTS = { ns: true, level: true, polish: true, echo: true, anon: false, clarity: false, night: false, headphones: false, spatial: !phone, micId: "", outId: "" };
  const settings = Object.assign({}, DEFAULTS);
  try { Object.assign(settings, JSON.parse(localStorage.getItem("rc_voice") || "{}")); } catch {}
  const listeners = new Set();
  // What the channel allows. A host can switch voice changers off.
  const policy = { anon: true };
  const anonOn = () => !!settings.anon && policy.anon;

  // Anonymous voice: a fresh random disguise every visit (never stored, so
  // two visits can't be linked by it). Pitch and vocal-tract size move in the
  // same direction by separate random amounts, which keeps it natural.
  let disguise = null;
  function roll() {
    const r = (a, b) => a + Math.random() * (b - a);
    const deeper = disguise ? !disguise.deeper : Math.random() < 0.5;
    const semis = r(2.6, 4.4);
    disguise = deeper
      ? { deeper, pitch: Math.pow(2, -semis / 12), formant: r(0.84, 0.91) }
      : { deeper, pitch: Math.pow(2, semis / 12), formant: r(1.1, 1.17) };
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
      const hp = ctx.createBiquadFilter();
      hp.type = "highpass"; hp.frequency.value = 80; hp.Q.value = 0.707;
      const polish = new AudioWorkletNode(ctx, "radiochan-polish", { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1], channelCount: 1, channelCountMode: "explicit" });
      const dest = ctx.createMediaStreamDestination();
      dest.channelCount = 1;
      let ns = null;
      const dry = ctx.createDelay(0.1);
      dry.delayTime.value = 992 / 48000; // the denoiser's own delay
      const dryGain = ctx.createGain();
      dryGain.gain.value = 0.063;
      const wire = () => {
        try { hp.disconnect(); dryGain.disconnect(); } catch {}
        if (ns) { try { ns.disconnect(); } catch {} }
        if (settings.ns && hasNs) {
          if (!ns) ns = new AudioWorkletNode(ctx, "@sapphi-red/web-noise-suppressor/rnnoise", { processorOptions: { maxChannels: 1, wasmBinary: wasm }, channelCount: 1, channelCountMode: "explicit", outputChannelCount: [1] });
          hp.connect(ns); ns.connect(polish);
          // A trace of the room (24 dB down, time-aligned with the cleaned
          // voice) stays in: total digital silence between words sounds like
          // the line dropped, and the trace masks the denoiser's artefacts.
          hp.connect(dry); dry.connect(dryGain); dryGain.connect(polish);
        } else hp.connect(polish);
        if (anonOn() && !disguise) roll();
        polish.port.postMessage({ opts: { level: !!settings.level, polish: !!settings.polish }, anon: anonOn() ? { pitch: disguise.pitch, formant: disguise.formant } : null });
      };
      src.connect(hp);
      wire();
      polish.connect(dest);
      polish.port.onmessage = (e) => {
        const d = e.data;
        if (d.vad !== undefined && cap.onVad) cap.onVad(d.vad);
        if (d.meter && cap.onMeter) cap.onMeter(d.meter);
      };
      cap.stream = dest.stream;
      cap.chain = true;
      cap.rewire = wire;
      cap.stop = () => {
        live.delete(cap);
        raw.getTracks().forEach((t) => t.stop());
        dest.stream.getTracks().forEach((t) => t.stop());
        try { src.disconnect(); hp.disconnect(); dry.disconnect(); dryGain.disconnect(); polish.disconnect(); } catch {}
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
    // changing these needs the mic to be reopened
    needsReopen: (key) => key === "echo" || key === "micId" || (key === "ns" && !hasNs),
  };
})();
