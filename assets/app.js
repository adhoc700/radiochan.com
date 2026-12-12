// radiochan room page. Plain JS, no build step.
// Voice goes browser -> Cloudflare Realtime SFU -> browsers. The room server
// (a Cloudflare Worker) only handles room state, chat, moderation and signalling.
(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const { icon, avatar, nameLine, flagEl, countryName, FLAGS } = RC;
  // not a channel address: show the lost-signal page and run nothing else
  if (window.RC_LOST) {
    document.title = "nothing on this frequency · radiochan";
    $("lost-art").appendChild(RC.staticRadio());
    $("lost-view").hidden = false;
    return;
  }
  const ICE = [{ urls: "stun:stun.cloudflare.com:3478" }];
  const STAGE_MAX = 6;
  // ---------- arrival ----------
  // The room stays behind a quiet "tuning in" screen until it has everything
  // it needs, then appears in one piece: no half-built page, no picture
  // jumping from the audience to the stage.
  let booting = true;
  document.documentElement.classList.add("booting");
  function reveal() {
    if (!booting) return;
    booting = false;
    everDrawn = false; // the first full draw places everyone without a show
    if (typeof render === "function") render();
    document.documentElement.classList.remove("booting");
    document.body.classList.add("arriving");
    const b = $("boot"); if (b) { b.classList.add("out"); setTimeout(() => b.remove(), 700); }
    setTimeout(() => document.body.classList.remove("arriving"), 1600);
    if (!$("join-view").hidden && !me) setTimeout(() => ($("name-field").hidden ? $("join-btn") : $("name")).focus(), 30);
  }
  setTimeout(reveal, 9000); // never stay on the loading screen
  // Audio: mono Opus at 64 kbps with in-band FEC, DTX for silence, full 48 kHz band.
  // The room server can lower the rate (it says so in "welcome" and
  // "audioRate") as the month's free audio allowance gets used up.
  let AUDIO_KBPS = 64;
  function setAudioRate(kbps) {
    kbps = Math.max(12, Math.min(64, Number(kbps) || 64));
    if (kbps === AUDIO_KBPS) return;
    AUDIO_KBPS = kbps;
    if (pubSender && pubSender.getParameters) {
      try {
        const p = pubSender.getParameters();
        if (p.encodings && p.encodings[0]) { p.encodings[0].maxBitrate = kbps * 1000; pubSender.setParameters(p).catch(() => {}); }
      } catch {}
    }
  }
  // What you send goes out in 40 ms packets: half the packets of the usual
  // 20 ms, so about 14% less data per voice (each packet carries ~60 bytes of
  // addressing) with the same sound, for 20 ms more delay.
  const SEND_PTIME = 40;

  // a private invite carries its code after the #, like its key: /channel/#c=ab12cd&k=...
  const HASH_CODE = location.pathname === "/channel/" ? ((location.hash.match(/[#&]c=([a-z0-9]{3,12})(?![a-z0-9])/i) || [])[1] || "") : "";
  const CODE = (HASH_CODE || (location.pathname.match(/^\/(?:room|channel)\/([a-z0-9]{3,12}(?![a-z0-9.])|\d{2,3}\.\d)/) || [])[1] || "main").toLowerCase();
  // Private channels: the key is the #k=... part of the invite link.
  const KEY_B64 = (location.hash.match(/[#&]k=([A-Za-z0-9_-]{43})/) || [])[1] || "";
  // Links are addresses that exist as pages (one per fm, and /channel/ for
  // private invites), so every app that previews links shows the card. A
  // private channel's code rides after the #, with its key, and never leaves
  // the browser.
  const linkPath = () => (KEY_B64 ? "/channel/" : `/channel/${CODE}/`);
  const linkHash = () => (KEY_B64 ? `#c=${CODE}&k=${KEY_B64}` : "");
  const shareLink = () => `https://www.radiochan.com${linkPath()}${linkHash()}`;
  // the address bar shows the same tidy link
  function tidyAddress() {
    // exactly the share link
    const path = linkPath(), hash = linkHash();
    if (location.pathname !== path || location.search || location.hash !== hash) { try { history.replaceState(history.state, "", path + hash); } catch {} }
  }
  $("join-code").textContent = `radiochan.com/channel/${CODE}`;
  $("room-code").textContent = CODE;

  const deviceId = (() => {
    let d = localStorage.getItem("rc_device");
    if (!d) {
      d = crypto.getRandomValues(new Uint32Array(4)).join("-");
      localStorage.setItem("rc_device", d);
    }
    return d;
  })();
  const hostToken = localStorage.getItem("rc_host_" + CODE) || undefined;
  if (hostToken) $("host-note").hidden = false;

  // ---------- state ----------
  let ws = null;
  let me = null;
  let amHost = false;
  let amOwner = false;
  let amMod = false;
  let curFm = "";
  let closeReason = "";
  // Blocking: the server keeps the list for this channel and tells us which
  // of the people here we block (ids), the short device tags on their chat
  // messages (devs), and who here blocks us (by).
  const blockedIds = new Set(), blockedDevs = new Set(), blockedBy = new Set();
  const blockShown = new Set(); // runs of blocked messages you chose to see
  function isBlockedMsg(c) { return !!c && !c.sys && c.from !== me && (blockedIds.has(c.from) || (!!c.dev && blockedDevs.has(c.dev))); }
  function setBlock(u, on) {
    if (!u || !u.id) return;
    send({ t: "block", target: u.id, on });
    if (on) { blockedIds.add(u.id); typing.delete(u.id); paintTyping(); } else blockedIds.delete(u.id);
    toast(on ? `blocked ${u.name}. their messages fold away and they can't message you` : `unblocked ${u.name}`);
    queueChatRender();
    if (dmCur) { dmPaintHead(); dmPaintInput(); }
  }
  let settings = { title: "", category: "", oneVoice: false, allowChangers: true, allowRecording: false };
  let users = [];
  let hostOnline = false;
  let liveSince = 0;
  let category = "";
  const chat = []; // chat history incl. system lines, oldest first
  let replyTo = null;
  let reports = [];
  let rtcSeq = 0;
  const pending = new Map();
  let leaving = false;
  let wantJoin = false;
  let detected = "";
  let reconnectDelay = 1000;
  // A dropped connection (your network, or a server update) comes straight
  // back to the same seat: "dropped" remembers that you were in, and whether
  // your mic was live, until the channel welcomes you again.
  let dropped = null;
  let lostTimer = 0;
  let lostShown = false;

  let pubPC = null;
  let pubSender = null;
  let micCap = null;      // open mic + voice chain (RCVoice.capture)
  let oneVoice = false;   // channel setting: one voice at a time
  let floor = { uid: "", host: false };
  let talking = false;
  let talkTimer = 0;
  let unread = 0;
  let selfMuted = true; // the mic starts off whenever you take a seat
  let publishing = false;

  let subPC = null;
  let subReady = null;
  const pulled = new Map(); // trackName -> { mid, speaker, audio, stream }
  const midToTrack = new Map();
  let subChain = Promise.resolve();
  let audioCtx = null;
  const meters = new Map();

  // ---------- end-to-end encryption (private channels) ----------
  let isPrivate = false;
  let e2ee = null; // { worker, chatKey }
  const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const unb64u = (str) => Uint8Array.from(atob(str.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
  const canE2ee = () => !!(window.RTCRtpScriptTransform || (window.RTCRtpSender && RTCRtpSender.prototype.createEncodedStreams));
  async function setupE2ee() {
    if (e2ee || !KEY_B64) return;
    const master = await crypto.subtle.importKey("raw", unb64u(KEY_B64), "HKDF", false, ["deriveBits", "deriveKey"]);
    const info = (t) => ({ name: "HKDF", hash: "SHA-256", salt: new TextEncoder().encode("radiochan " + CODE), info: new TextEncoder().encode(t) });
    const audio = await crypto.subtle.deriveBits(info("audio"), master, 256);
    const chatKey = await crypto.subtle.deriveKey(info("chat"), master, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
    const worker = new Worker("/assets/e2ee-worker.js?v=2");
    worker.postMessage({ t: "key", raw: audio });
    // reactions travel as 12-character tags made with this key, so the
    // server counts them without knowing which emoji they are
    const reactKey = await crypto.subtle.importKey("raw", await crypto.subtle.deriveBits(info("react"), master, 256), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    e2ee = { worker, chatKey, keys: null, reactKey };
    buildReactTags();
    // keys that change as people come and go, sealed with post-quantum X-Wing
    // (e2ee-v2.js). Until they're ready, or if they fail, the link key is used.
    const mine = e2ee;
    import("/assets/e2ee-v2.js?v=3")
      .then((mod) => mod.createKeys({ code: CODE, master: unb64u(KEY_B64), worker, send: (o) => send({ t: "e2e", ...o }), onChange: showE2e, onChatKeys: reopenLocked, stateTags }))
      .then((k) => {
        if (e2ee !== mine) return;
        mine.keys = k;
        worker.onmessage = (ev) => k.onWorker(ev.data);
        if (me) { k.start(me); syncE2e(); }
      })
      .catch((err) => console.warn("changing keys unavailable, using the link key", err));
  }
  function syncE2e() {
    const k = e2ee && e2ee.keys;
    if (!k || !me) return;
    k.members(users.filter((u) => u.id !== me).map((u) => u.id));
    const mu = users.find((u) => u.id === me);
    k.speaking(!!(mu && mu.stage));
  }
  // the lock line under the stage, and a safety code everyone can compare
  function showE2e(info) {
    if (!isPrivate) return;
    $("enc-voice").lastChild.textContent = info.v2
      ? " voice end-to-end encrypted with post-quantum keys that change as people come and go"
      : " voice aes-256-gcm end-to-end encrypted";
    $("enc-chat").lastChild.textContent = info.v2
      ? " chat, reactions and polls end-to-end encrypted with post-quantum keys"
      : " chat aes-256-gcm end-to-end encrypted";
    let line = $("enc-code");
    if (!line) {
      line = document.createElement("div");
      line.id = "enc-code";
      line.className = "enc-line e2e";
      line.title = "everyone here should see the same code. if someone's is different, the server may be showing you different people";
      $("enc-voice").after(line);
    }
    line.hidden = !info.code;
    line.textContent = info.code ? `safety code ${info.code}` : "";
  }
  function pcConfig() {
    const cfg = { iceServers: ICE, bundlePolicy: "max-bundle" };
    if (isPrivate && !window.RTCRtpScriptTransform) cfg.encodedInsertableStreams = true;
    return cfg;
  }
  // Attach the cipher to a sender ("enc") or receiver ("dec").
  function protect(rtp, op) {
    if (!isPrivate) return;
    if (!e2ee) throw new Error("encryption isn't ready");
    if (window.RTCRtpScriptTransform) rtp.transform = new RTCRtpScriptTransform(e2ee.worker, { op });
    else {
      const { readable, writable } = rtp.createEncodedStreams();
      e2ee.worker.postMessage({ t: "stream", op, readable, writable }, [readable, writable]);
    }
  }
  // ---------- reactions as tags (private channels) ----------
  const reactTag = new Map(), reactFrom = new Map(); // emoji -> tag, tag -> emoji
  const isReactTag = (s) => /^[A-Za-z0-9_-]{12}$/.test(s);
  async function tagOf(em) {
    if (!reactTag.has(em)) {
      const d = new Uint8Array(await crypto.subtle.sign("HMAC", e2ee.reactKey, new TextEncoder().encode(em)));
      const t = b64u(d.subarray(0, 9));
      reactTag.set(em, t); reactFrom.set(t, em);
    }
    return reactTag.get(em);
  }
  // every emoji the picker offers, worked out a few hundred at a time
  async function buildReactTags() {
    const base = ((window.RC_EMOJI && RC_EMOJI.list) || []).map((x) => x[0]);
    const list = base.concat(base.filter((em) => RC.animOk(em)).map((em) => em + RC.ANIM_MARK)).map((em) => [em]);
    for (let i = 0; i < list.length; i += 300) {
      await Promise.all(list.slice(i, i + 300).map((x) => tagOf(x[0])));
      await new Promise((r) => setTimeout(r, 0));
    }
    queueChatRender();
  }
  // what to show for a reaction key: the emoji, or null while it's unknown
  const reactShown = (k) => (isReactTag(k) ? reactFrom.get(k) || null : k);
  let serverSeals = false; // the server said it takes sealed polls and reaction tags
  async function sendReact(id, em) {
    if (isPrivate && e2ee && serverSeals && !isReactTag(em)) em = await tagOf(em);
    send({ t: "react", id, emoji: em });
  }

  // Chat goes out under your own chat key when everyone here can take it
  // (e2ee-v2.js), otherwise under the link key as before.
  async function sealText(text) {
    if (e2ee.keys) { const v2 = await e2ee.keys.sealChat(text); if (v2) return v2; }
    return sealLink(text);
  }
  // sealed with the link key: for what everyone who joins should read, like a poll
  async function sealLink(text) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, e2ee.chatKey, new TextEncoder().encode(text)));
    const out = new Uint8Array(12 + ct.length);
    out.set(iv); out.set(ct, 12);
    return b64u(out);
  }
  // Decrypt a chat entry in place, then fill in what the server couldn't see.
  // { text } or { missing: tag } for one sealed message
  async function openEnc(enc, from) {
    const v2 = e2ee.keys ? await e2ee.keys.openChat(enc, from) : null;
    if (v2) return v2;
    try {
      const d = unb64u(enc);
      return { text: new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: d.slice(0, 12) }, e2ee.chatKey, d.slice(12))) };
    } catch {
      // sealed with a chat key while ours were still loading
      if (!e2ee.keys && /^Us[M-P]/.test(enc)) return { missing: "" };
      return { text: "(couldn't decrypt this message)" };
    }
  }
  // the chat key a sealed message names, as hex ("" for the link key)
  function encTag(enc) {
    if (!/^Us[M-P]/.test(enc || "")) return "";
    try { return [...unb64u(enc).subarray(2, 6)].map((x) => x.toString(16).padStart(2, "0")).join(""); } catch { return ""; }
  }
  // keys a newcomer may ask for: the pinned message's, and an older sealed poll's
  function stateTags() {
    const t = [];
    if (pin && pin.enc) t.push(encTag(pin.enc));
    if (poll && poll.sealed) for (const x of [poll.sealed.qe, poll.sealed.ae, poll.sealed.be]) t.push(encTag(x));
    return t.filter(Boolean);
  }
  // chat keys arrived: try the messages that were waiting on one
  function reopenLocked() {
    for (const c of chat) if (c.locked) { c.opened = false; openChat(c, false); }
    if (pin && pin.locked) setPin(pin);
    if (poll && poll.locked) setPoll(poll);
  }
  // the result of a sealed poll: the server only knew the counts
  async function openPollRes(c) {
    if (c.opened) return;
    c.opened = true;
    const s = c.poll;
    const [q, a, b] = await Promise.all([s.qe, s.ae, s.be].map((x) => openEnc(String(x || ""), s.from)));
    if ([q, a, b].some((r) => r.missing != null)) { c.opened = false; c.locked = true; return; }
    const n = Array.isArray(s.n) ? s.n : [0, 0];
    c.locked = false;
    c.text = `poll closed: ${q.text} ${a.text} ${n[0] | 0}, ${b.text} ${n[1] | 0}`;
    queueChatRender();
  }
  async function openChat(c, fresh) {
    if (c.sys && c.poll) return openPollRes(c);
    if (!c.enc || c.opened) return;
    c.opened = true;
    const enc = c.enc;
    const r = await openEnc(enc, c.from);
    if (c.enc !== enc) return; // edited while this was opening
    if (r.missing != null) {
      c.locked = true; c.text = "";
      if (r.missing && e2ee.keys) {
        // a message just sent whose key didn't reach us: ask its sender again
        if (fresh) setTimeout(() => { if (c.locked && c.enc === enc) e2ee.keys.needChat(r.missing); }, 2500);
        // still no key: it was sealed for the people there before you, so it isn't yours to see
        setTimeout(() => { if (c.locked && c.enc === enc) { c.early = true; queueChatRender(); } }, fresh ? 8000 : 3000);
      }
      queueChatRender();
      return;
    }
    c.locked = false; c.early = false;
    c.text = r.text;
    const mine = myUser();
    if (mine && c.from !== me && c.text.toLowerCase().includes("@" + mine.name.toLowerCase())) {
      c.mentions = [...(c.mentions || []), me];
      if (fresh) playPing();
    }
    if (fresh) floatFrom(c.text, c.from);
    for (const o of chat) if (o.replyTo === c.id) o.replySnippet = c.text.slice(0, 80);
    if (c.replyTo && !c.replySnippet) { const par = chat.find((o) => o.id === c.replyTo); if (par && par.text) c.replySnippet = par.text.slice(0, 80); }
    queueChatRender();
  }
  function onPrivate(m) {
    isPrivate = !!m.private;
    tidyAddress();
    $("enc-voice").lastChild.textContent = isPrivate ? " voice aes-256-gcm end-to-end encrypted" : " voice dtls-srtp aes-gcm encrypted in transit";
    $("enc-chat").lastChild.textContent = isPrivate ? " chat aes-256-gcm end-to-end encrypted" : " chat tls 1.3 encrypted in transit";
    $("enc-voice").classList.toggle("e2e", isPrivate);
    $("enc-chat").classList.toggle("e2e", isPrivate);
    if (!isPrivate) return true;
    let why = "";
    if (!KEY_B64) why = "this channel is private. open it with the full invite link from someone inside";
    else if (!canE2ee()) why = "this browser can't do end-to-end encryption, so it can't join a private channel";
    if (why) { showJoinError(why); $("join-btn").disabled = true; return false; }
    setupE2ee().then(() => { for (const c of chat) openChat(c, false); if (poll && poll.sealed) setPoll(poll); if (pin && pin.enc && !pin.text) setPin(pin); });
    return true;
  }

  // ---------- background listening and the system media widget ----------
  // A silent looping track keeps the page counted as "playing media", so the
  // channel keeps going when the tab is hidden or the phone is locked, and the
  // system's media widget (lock screen, Chrome's media hub, headset buttons)
  // shows the channel name and radiochan.com. Live WebRTC audio on its own
  // doesn't get a widget.
  let nowTitle = "", nowFm = "", listenPaused = false, keepAlive = null;
  function paintMediaSession() {
    if (!("mediaSession" in navigator) || !keepAlive) return;
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: nowTitle || "radiochan",
        artist: "radiochan.com",
        album: nowFm ? `${nowFm} fm` : "live channel",
        artwork: [{ src: "/assets/icon3-192.png", sizes: "192x192", type: "image/png" }, { src: "/assets/icon3-512.png", sizes: "512x512", type: "image/png" }],
      });
      navigator.mediaSession.playbackState = listenPaused ? "paused" : "playing";
    } catch {}
  }
  function setListenPaused(p) {
    listenPaused = p;
    if (p && selfMuted && micCap) { hideMutedHint(); releaseMic(); }
    if (keepAlive) { if (p) keepAlive.pause(); else keepAlive.play().catch(() => {}); }
    rerouteAll();
    syncSubscriptions();
    paintMediaSession();
    if (p) toast("listening paused. press play to hear the channel again");
  }
  function startBackground() {
    if (keepAlive) return;
    keepAlive = new Audio("/assets/silence.mp3");
    keepAlive.loop = true;
    keepAlive.play().catch(() => {});
    if ("mediaSession" in navigator) {
      const on = (a, fn) => { try { navigator.mediaSession.setActionHandler(a, fn); } catch {} };
      on("play", () => setListenPaused(false));
      on("pause", () => setListenPaused(true));
      on("stop", () => $("leave-room").click());
    }
    paintMediaSession();
  }
  function stopBackground() {
    if (keepAlive) { keepAlive.pause(); keepAlive = null; }
    listenPaused = false;
    if ("mediaSession" in navigator) { try { navigator.mediaSession.metadata = null; navigator.mediaSession.playbackState = "none"; } catch {} }
  }

  // ---------- join form ----------
  $("name").value = localStorage.getItem("rc_name") || "";
  // Once a name is saved, the popup is just one tap (the browser needs a tap
  // before it will play sound) and the name is only asked for again on request.
  function paintNameField(forceOpen) {
    const saved = localStorage.getItem("rc_name") || "";
    const known = !!saved && !forceOpen;
    const agreed = RC.tosAccepted();
    $("tos-field").hidden = agreed;
    $("tos-check").required = !agreed;
    $("name-field").hidden = known;
    $("name-change").hidden = !known;
    $("join-label").textContent = known ? `Tune in as ${saved}` : "Tune in";
  }
  paintNameField();
  $("name-change").addEventListener("click", () => { paintNameField(true); $("name").focus(); $("name").select(); });
  // Flag comes from the connection's country and can't be changed.
  function previewFlag() {
    const p = $("flag-preview");
    p.textContent = "";
    const f = flagEl(detected);
    if (f) { p.appendChild(f); p.title = countryName(detected); }
  }

  function openTuneIn() {
    if (me) return;
    $("join-view").hidden = false;
    $("tunein-btn").hidden = true;
    paintNameField();
    setTimeout(() => ($("name-field").hidden ? $("join-btn") : $("name")).focus(), 30);
  }
  function closeTuneIn() {
    $("join-view").hidden = true;
    $("tunein-btn").hidden = !!me;
  }
  $("tunein-close").addEventListener("click", closeTuneIn);
  $("join-view").addEventListener("click", (e) => { if (e.target === $("join-view") && !$("join-btn").disabled) closeTuneIn(); });
  $("tunein-btn").addEventListener("click", openTuneIn);

  function joinNow(fromTap) {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    audioCtx.resume().catch(() => {});
    applySink();
    if (fromTap) startBackground(); // must start inside a tap
    wantJoin = true;
    $("join-error").hidden = true;
    if (ws && ws.readyState === 1) sendJoin();
    else if (!ws || ws.readyState > 1) connect(); // while it's still connecting, onopen sends the join
  }
  $("join-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const name = $("name").value.trim();
    if (!name) return;
    if (!RC.tosAccepted()) {
      if (!$("tos-check").checked) return;
      localStorage.setItem("rc_tos", "1");
    }
    localStorage.setItem("rc_name", name);
    joinNow(true);
  });

  // After the first visit there is no popup: with a saved name the channel is
  // joined as soon as the page opens. Browsers only start sound after a tap or
  // click on the site, so if this page was opened cold the first tap anywhere
  // turns the sound on (and a button says so).
  function autoJoin() {
    if (me || leaving) return;
    closeTuneIn();
    $("tunein-btn").hidden = true;
    joinNow(false);
    const unlock = () => {
      document.removeEventListener("pointerdown", unlock, true);
      document.removeEventListener("keydown", unlock, true);
      if (audioCtx) audioCtx.resume().catch(() => {});
      for (const p of pulled.values()) p.audio.play().catch(() => {});
      if (me) startBackground();
      $("sound-btn").hidden = true;
    };
    document.addEventListener("pointerdown", unlock, true);
    document.addEventListener("keydown", unlock, true);
    setTimeout(() => { if (me && audioCtx && audioCtx.state !== "running") $("sound-btn").hidden = false; }, 1200);
  }
  if (localStorage.getItem("rc_name") && RC.tosAccepted()) autoJoin();
  else openTuneIn();

  function sendJoin() {
    send({ t: "join", name: localStorage.getItem("rc_name"), guest: RC.signedInAs() ? undefined : RC.guestHandle(), pic: localStorage.getItem("rc_pic") || "", ring: myRing(), deviceId, hostToken, dm: dmAllowed() ? RCDM.pub() : "", back: dropped || undefined });
  }

  function showJoinError(text) {
    setTimeout(reveal, 0);
    paintNameField(true); // the saved name may be what was refused
    $("join-error").textContent = text;
    $("join-error").hidden = false;
  }

  // ---------- websocket ----------
  function connect() {
    if (!RC.WS) return showJoinError("The room server isn't connected yet. Check back soon.");
    // never two connections at once: a second one would join twice and every
    // message would show up double
    if (ws && ws.readyState <= 1) return;
    leaving = false;
    let opened = false;
    // the device id lets the channel turn away someone it banned before they
    // see anything; the server only ever keeps a scrambled form of it
    const url = RC.WS + "/ws?room=" + encodeURIComponent(CODE) + "&d=" + encodeURIComponent(deviceId);
    // the page may already have opened this very connection while it loaded
    // (route.js); if so it's used as is, with whatever it already heard
    const early = window.RC_EARLY;
    window.RC_EARLY = null;
    let heard = [];
    if (early && early.url === url && early.ws.readyState <= 1) { ws = early.ws; heard = early.heard; }
    else {
      if (early) try { early.ws.close(); } catch {}
      ws = new WebSocket(url);
    }
    const sock = ws;
    ws.onopen = () => { opened = true; reconnectDelay = 1000; if (wantJoin) sendJoin(); setTimeout(sendPing, 400); setTimeout(sendPing, 1500); };
    ws.onmessage = (ev) => {
      if (ws !== sock) return;
      let m;
      try { m = JSON.parse(ev.data); } catch { return; }
      handle(m);
    };
    // played back once the rest of this page's code has set itself up, and
    // before anything new can arrive
    if (sock.readyState === 1 || heard.length) Promise.resolve().then(() => {
      if (ws !== sock) return;
      if (sock.readyState === 1) sock.onopen();
      for (const ev of heard) sock.onmessage(ev);
    });
    ws.onclose = (ev) => {
      if (ws !== sock) return;
      const u0 = me && myUser(), live0 = !!(u0 && u0.stage && !selfMuted);
      for (const [, p] of pending) p.reject(new Error("disconnected"));
      pending.clear();
      teardownMedia();
      if (e2ee && e2ee.keys) e2ee.keys.stop();
      if (leaving || ev.code === 4001 || ev.code === 4003) return;
      if (ev.code === 4004 || (!opened && !me)) {
        me = null;
        showGone("channel closed", closeReason || "this channel doesn't exist anymore. channels close once everyone leaves, so start a new one from the channels page");
        return;
      }
      if (me && !dropped) dropped = { live: live0 };
      // Say so only if coming back takes more than a moment; a quick
      // reconnect (like a server update) passes without a word.
      if (me && !lostTimer) lostTimer = setTimeout(() => { lostTimer = 0; if (dropped) { lostShown = true; sysMsg("connection lost, reconnecting…"); } }, 4000);
      // the first try is quick, spread a little so a whole channel doesn't
      // knock at the same instant
      const wait = dropped && reconnectDelay === 1000 ? 250 + Math.random() * 600 : reconnectDelay;
      setTimeout(connect, wait);
      reconnectDelay = Math.min(reconnectDelay * 2, 15000);
    };
  }
  connect();

  // The "nothing here for you" card: a closed channel, or one that banned you.
  function showGone(head, text, banned) {
    reveal();
    document.body.classList.remove("tuned");
    openTuneIn();
    $("join-name").textContent = head;
    $("join-name").classList.remove("quoted");
    $("join-fm").hidden = true;
    showJoinError(text);
    $("join-btn").disabled = true;
    // nothing to tune in to: no name field, just the way back
    $("join-view").classList.add("closed");
    $("join-view").classList.toggle("banned", !!banned);
    $("closed-go").hidden = false;
    if (!$("closed-art").firstChild) $("closed-art").appendChild(RC.staticRadio());
    $("closed-art").hidden = false;
    if (browsing) showBrowse(false);
  }

  // Your own delay to the channel server, from a ping every few seconds
  // (best of the last five, so one hiccup doesn't make it jump).
  let pingAt = 0;
  const pings = [];
  function sendPing() {
    if (!ws || ws.readyState !== 1) return;
    pingAt = performance.now();
    ws.send('{"t":"ping"}');
  }
  function onPong() {
    if (!pingAt) return;
    pings.push(performance.now() - pingAt);
    pingAt = 0;
    if (pings.length > 5) pings.shift();
    const ms = Math.max(1, Math.round(Math.min(...pings)));
    const el = $("info-ping");
    el.hidden = false;
    RC.roll($("ping-ms"), ms);
    const bars = ms < 90 ? 3 : ms < 220 ? 2 : 1;
    el.dataset.bars = bars;
    el.title = `your connection to the channel: ${ms} ms`;
  }
  setInterval(sendPing, 8000);

  function send(obj) {
    if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
  }

  function rtc(op, data) {
    const id = ++rtcSeq;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      send({ t: "rtc", id, op, ...data });
      setTimeout(() => {
        if (pending.has(id)) { pending.delete(id); reject(new Error("timeout")); }
      }, 15000);
    });
  }

  function setTitle(t, fm) {
    if (!t) return;
    nowTitle = t; nowFm = fm || nowFm; tidyAddress();
    paintMediaSession();
    // emoji in a title, typed on any phone or keyboard, show as the site's own
    $("join-name").textContent = ""; RC.emojify($("join-name"), t);
    $("join-name").classList.add("quoted");
    $("room-title").textContent = ""; RC.emojify($("room-title"), t);
    $("room-title").title = t;
    const f = fm ? `${fm} FM` : "";
    $("join-fm").textContent = f;
    $("room-fm").textContent = f;
    $("join-fm").hidden = $("room-fm").hidden = !f;
    document.title = `${f ? f + " · " : ""}${t} · radiochan`;
  }

  // Hosts rename the channel where its name is: click it, type, Enter saves,
  // Escape or a click anywhere else leaves it as it was. The server still
  // checks the words and turns away links.
  let titleEdit = null, titleTry = "";
  function editTitle(start) {
    if (!amHost || titleEdit) return;
    const h = $("room-title");
    const inp = document.createElement("input");
    inp.className = "title-edit"; inp.maxLength = 60; inp.spellcheck = false; inp.autocomplete = "off";
    inp.setAttribute("aria-label", "Channel name");
    inp.value = start || settings.title || nowTitle;
    h.hidden = true; h.after(inp);
    titleEdit = inp;
    inp.focus(); inp.select();
    const done = () => {
      if (titleEdit !== inp) return;
      titleEdit = null; inp.remove(); h.hidden = false;
    };
    inp.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Escape") { e.preventDefault(); done(); }
      else if (e.key === "Enter") {
        e.preventDefault();
        const v = inp.value.replace(/\s+/g, " ").trim();
        if (v && v !== (settings.title || nowTitle)) { titleTry = v; send({ t: "host", action: "settings", title: v }); setTimeout(() => { if (titleTry === v) titleTry = ""; }, 4000); }
        done();
      }
    });
    inp.addEventListener("blur", done);
    if (start) { inp.classList.add("bad"); setTimeout(() => inp.classList.remove("bad"), 450); }
  }
  {
    const h = $("room-title");
    h.addEventListener("click", () => editTitle());
    h.addEventListener("keydown", (e) => { if ((e.key === "Enter" || e.key === " ") && amHost) { e.preventDefault(); editTitle(); } });
  }

  function applySettings(st) {
    if (!st) return;
    settings = st;
    givePendingRole();
    if (st.title) setTitle(st.title, curFm);
    category = st.category || "";
    const was = oneVoice;
    oneVoice = !!st.oneVoice;
    if (oneVoice && !was && talking) send({ t: "vad", on: true });
    RCVoice.setPolicy("anon", st.allowChangers !== false);
    rerouteAll();
    renderSound();
    renderChannel();
    renderBoard();
    renderDesc();
    render();
  }

  function handle(m) {
    switch (m.t) {
      case "bioReq": if (m.from) send({ t: "bioRes", to: m.from, bio: myBio(), banner: myBanner() }); break;
      case "bio": bioIn(m); break;
      case "pong":
        onPong();
        break;
      case "poll":
        setPoll(m.poll);
        break;
      case "timer":
        setTimer(m.timer);
        break;
      case "msgReport":
        onMsgReport(m.report);
        break;
      case "settings":
        applySettings(m.settings);
        break;
      case "sb":
        onSb(m);
        break;
      case "reacts": {
        const c = chat.find((x) => x.id === m.id);
        if (c) { c.reactions = m.reactions; queueChatRender(); }
        if (m.added && reactShown(m.emoji)) floatEmoji(reactShown(m.emoji), m.by);
        break;
      }
      case "edit": {
        const c = chat.find((x) => x.id === m.id);
        if (c) {
          c.text = m.text || ""; c.edited = m.edited;
          if ("yt" in m) { if (m.yt) c.yt = m.yt; else delete c.yt; }
          if ("xp" in m) { if (m.xp) c.xp = m.xp; else delete c.xp; }
          for (const o of chat) if (o.replyTo === c.id && m.text) o.replySnippet = m.text.slice(0, 80);
          if (m.enc) { c.enc = m.enc; c.opened = false; c.locked = false; c.text = ""; if (e2ee) openChat(c, false); }
          queueChatRender();
        }
        break;
      }
      case "del": {
        // a deleted message leaves no trace: its row folds shut, then it's
        // gone; replies to it keep their words and say what they answered was deleted
        const c = chat.find((x) => x.id === m.id);
        for (const o of chat) if (o.replyTo === m.id) { o.replySnippet = null; o.replyDel = true; }
        if (c) {
          c.text = ""; delete c.enc; delete c.reactions; delete c.yt; delete c.xp; c.mentions = [];
          if (editing && editing.id === c.id) cancelEdit();
          if (replyTo && replyTo.id === c.id) cancelReply();
          const row = $("chat-log").querySelector(`.msg[data-id="${CSS.escape(c.id)}"]`);
          const gone = () => { const i = chat.indexOf(c); if (i >= 0) chat.splice(i, 1); queueChatRender(); };
          c.deleted = true;
          if (row && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
            row.style.height = row.offsetHeight + "px";
            row.getBoundingClientRect();
            row.classList.add("vanish");
            setTimeout(gone, 260);
          } else gone();
        } else queueChatRender();
        break;
      }
      case "typing":
        onTyping(m.id);
        break;
      case "blocks":
        blockedIds.clear(); for (const id of m.ids || []) blockedIds.add(id);
        blockedDevs.clear(); for (const d of m.devs || []) blockedDevs.add(d);
        blockedBy.clear(); for (const id of m.by || []) blockedBy.add(id);
        for (const id of blockedIds) typing.delete(id);
        paintTyping(); queueChatRender();
        if (dmCur) { dmPaintHead(); dmPaintInput(); }
        break;
      case "pin":
        setPin(m.pin);
        if ("poll" in m) setPoll(m.poll);
        if ("timer" in m) setTimer(m.timer);
        break;
      case "closed":
        closeReason = m.reason || "";
        break;
      case "hello":
        curFm = m.fm || curFm;
        setTitle(m.title, m.fm);
        category = m.category || "";
        oneVoice = !!m.oneVoice;
        onPrivate(m);
        if (m.settings) settings = m.settings;
        if (!me) setPin(m.pin || null);
        if (m.country !== undefined && m.country !== detected) { detected = m.country; previewFlag(); }
        if (!me) {
          // Not tuned in yet: show the channel, but play nothing.
          chat.length = 0;
          for (const c of m.chat || []) chat.push(c);
          if (e2ee) for (const c of chat) openChat(c, false);
          queueChatRender();
          setState(m);
          if (!wantJoin) reveal();
        }
        break;
      case "audioRate":
        setAudioRate(m.kbps);
        break;
      case "welcome":
        serverSeals = !!m.sealed;
        clearTimeout(lostTimer); lostTimer = 0;
        if (lostShown) { lostShown = false; setTimeout(() => sysMsg("back on air"), 0); }
        const cameBack = !!dropped;
        dropped = null;
        if (m.audioKbps) setAudioRate(m.audioKbps);
        me = m.you;
        if (e2ee && e2ee.keys) e2ee.keys.start(me);
        amHost = m.host;
        amOwner = m.owner;
        amMod = !!m.mod;
        devKey = m.devKey || "";
        if (!cameBack && audioCtx && audioCtx.state === "running") uiSound("tunein");
        setPin(m.pin || null);
        setPoll(m.poll || null); setTimer(m.timer || null);
        setTimeout(renderDesc, 0);
        curFm = m.fm || curFm;
        setTitle(m.title, m.fm);
        category = m.category || "";
        oneVoice = !!m.oneVoice;
        floor = { uid: "", host: false };
        if (m.settings) { settings = m.settings; RCVoice.setPolicy("anon", settings.allowChangers !== false); }
        $("join-view").hidden = true;
        $("tunein-btn").hidden = true;
        document.body.classList.add("tuned");
        $("reports-btn").hidden = !amHost || !reports.length;
        chat.length = 0;
        for (const c of m.chat || []) chat.push(c);
        if (e2ee) for (const c of chat) openChat(c, false);
        // the owner goes straight onto the stage; show them there already
        // rather than in the audience for a moment first
        if (m.owner && Array.isArray(m.users)) {
          const mine0 = m.users.find((u) => u.id === m.you);
          if (mine0 && !mine0.stage && m.users.filter((u) => u.stage).length < STAGE_MAX) mine0.stage = true;
        }
        setState(m);
        reveal();
        startListening();
        setTimeout(rolePrompt, 1200);
        // keys are made as the page opens; if that was still going on at
        // join, share the public half now
        RCDM.ready.then((k) => { const u = myUser(); if (k && u && !u.dm && dmAllowed()) send({ t: "dmKey", k }); });
        dmSync();
        break;
      case "state":
        setState(m);
        dmSync();
        break;
      case "dm": dmIn(m); break;
      case "dmx": dmX(m); break;
      case "dmSent": dmAck(m, ""); break;
      case "dmFail": dmAck(m, m.why || "gone"); break;
      case "e2e":
        if (e2ee && e2ee.keys) e2ee.keys.onMessage(m);
        break;
      case "category":
        category = m.category || "";
        render();
        break;
      case "chat":
        chatMsg(m.msg);
        typing.delete(m.msg.from); paintTyping();
        if (m.msg.from === me) typingSent = 0; // the next message's first key tells everyone at once
        if ((m.msg.enc || m.msg.poll) && e2ee) openChat(m.msg, true);
        if ((m.msg.mentions || []).includes(me) && !isBlockedMsg(m.msg)) playPing();
        break;
      case "rtc": {
        const p = pending.get(m.id);
        if (!p) return;
        pending.delete(m.id);
        m.ok ? p.resolve(m.data) : p.reject(new Error(m.error));
        break;
      }
      case "oneVoice":
        oneVoice = !!m.on;
        if (oneVoice && talking) send({ t: "vad", on: true });
        rerouteAll();
        renderSound();
        render();
        break;
      case "floor":
        floor = { uid: m.uid || "", host: !!m.host };
        rerouteAll();
        renderGap();
        break;
      case "onStage":
        // you arrive muted and the mic opens only when you unmute, except
        // coming back from a dropped connection, where it stays as it was
        selfMuted = !(m.back && m.muted === false);
        startPublishing().then(rerouteAll);
        break;
      case "offStage":
        stopPublishing();
        rerouteAll();
        break;
      case "hostMuted":
        if (m.muted) { stopPublishing(); toast("A host muted you."); }
        else { toast("A host unmuted you."); if (myUser() && myUser().stage) startPublishing(); }
        break;
      case "role":
        {
          const before = amOwner ? "host" : amHost ? "co-host" : amMod ? "mod" : "";
          amHost = !!m.host; amOwner = !!m.owner; amMod = !!m.mod;
          const now = amOwner ? "host" : amHost ? "co-host" : amMod ? "mod" : "";
          $("reports-btn").hidden = !amHost || !reports.length;
          toast(now ? `you're now ${now === "mod" ? "a mod" : now === "host" ? "the host" : "a co-host"}` : `you're no longer a ${before || "mod"}`);
          if (!amHost) openChannel(false);
          render();
        }
        break;
      case "notice":
        toast(m.text);
        // a name the server turned away comes back to edit, as it was typed
        if (m.titleBad && titleTry) { const t = titleTry; titleTry = ""; editTitle(t); }
        if ($("profile-dialog").open) { $("profile-error").textContent = m.text; $("profile-error").hidden = false; }
        break;
      case "renamed":
        localStorage.setItem("rc_name", m.name);
        $("name").value = m.name;
        if ($("profile-dialog").open) $("profile-dialog").close("saved");
        break;
      case "error":
        reveal();
        showJoinError(m.text);
        break;
      case "kicked":
        if (m.banned) { leaving = true; wantJoin = false; teardownMedia(); me = null; stopBackground(); showGone("banned", m.reason || "you're banned from this channel", true); break; }
        stopBackground();
        leaving = true;
        wantJoin = false;
        teardownMedia();
        me = null;
        document.body.classList.remove("tuned");
        render();
        openTuneIn();
        $("join-btn").disabled = true;
        showJoinError(m.reason);
        break;
      case "reports":
        reports = m.reports || [];
        renderReports();
        break;
      case "report":
        reports.push(m.report);
        renderReports();
        toast(`New report about ${m.report.targetName}`);
        break;
    }
  }

  function myUser() { return users.find((u) => u.id === me); }

  // ---------- rendering ----------
  // Everyone hears when someone steps on stage, and a smaller note when
  // someone tunes in (left out once a channel passes 50 people).
  let seenIds = null, seenStage = null, arriveAt = 0, stageAt = 0;
  function joinSounds(list) {
    const ids = new Set(list.map((u) => u.id)), stage = new Set(list.filter((u) => u.stage).map((u) => u.id));
    const before = seenIds, beforeStage = seenStage;
    seenIds = ids; seenStage = stage;
    if (!before || !me || listenPaused || document.hidden && !audioCtx) return;
    const now = Date.now();
    if ([...stage].some((id) => id !== me && !beforeStage.has(id)) && now - stageAt > 1200) { stageAt = now; uiSound("join"); return; }
    if (list.length <= 50 && [...ids].some((id) => id !== me && !before.has(id)) && now - arriveAt > 1500) { arriveAt = now; uiSound("arrive"); }
  }
  function setState(m) {
    users = m.users || [];
    joinSounds(users);
    const pk = users.map((u) => u.id + (u.pic || "")).join();
    if (pk !== picsKey) { picsKey = pk; queueChatRender(); }
    hostOnline = !!m.hostOnline;
    liveSince = m.liveSince || 0;
    render();
    if (me && (subReady || users.some((u) => u.stage && u.track && u.id !== me))) syncSubscriptions();
    syncE2e();
  }

  let picsKey = "";
  const roleDef = (id) => (id && (settings.roles || []).find((r) => r.id === id)) || null;
  // dark words on light colours, white on dark ones
  function inkFor(hex) {
    const n = parseInt(String(hex).slice(1), 16);
    const ch = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
    const L = 0.2126 * ch(n >> 16) + 0.7152 * ch((n >> 8) & 255) + 0.0722 * ch(n & 255);
    return L > 0.33 ? "#0b0a0b" : "#fff";
  }
  function rolePill(name, color, cls) {
    const s = document.createElement("span");
    s.className = "role-tag" + (cls ? " " + cls : "");
    s.textContent = name;
    if (color) { s.style.setProperty("--role", color); s.style.setProperty("--role-ink", inkFor(color)); }
    return s;
  }
  function roleTag(u) {
    const def = roleDef(u.tag);
    if (def) return rolePill(def.name, def.color, "custom");
    if (u.owner) return rolePill("host", "", "r-host");
    if (u.host) return rolePill("co-host", "", "r-cohost");
    if (u.mod) return rolePill("mod", "", "r-mod");
    return null;
  }
  // marks animate in only the first time they appear, not on every redraw
  let marksNow = new Set(), marksSeen = new Set();
  function freshMark(el, key) {
    marksNow.add(key);
    if (!marksSeen.has(key)) el.classList.add("fresh");
    return el;
  }
  // how long each raised hand has been up: the server says how long when it
  // tells us, and the count carries on here. Lowering it starts over.
  const handStart = new Map();
  function syncHands() {
    const now = Date.now();
    for (const u of users) {
      if (!u.stage && u.hand) { if (!handStart.has(u.id)) handStart.set(u.id, now - Math.max(0, Math.min(u.handFor || 0, 864e5))); }
      else handStart.delete(u.id);
    }
    for (const id of [...handStart.keys()]) if (!users.some((u) => u.id === id)) handStart.delete(id);
  }
  function handWaitText(id) {
    const s = Math.max(0, Math.floor((Date.now() - (handStart.get(id) || Date.now())) / 1000));
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
    return "waiting " + (h ? `${h}h ${m}m` : m ? `${m}m ${String(r).padStart(2, "0")}s` : `${r}s`);
  }
  setInterval(() => { for (const el of document.querySelectorAll(".hand-wait[data-uid]")) { const t = handWaitText(el.dataset.uid); if (el.textContent !== t) el.textContent = t; } }, 1000);
  function person(u) {
    const d = document.createElement("div");
    d.className = "person" + (u.id === me ? " me" : "") + (u.owner ? " is-owner" : "");
    const p = avatar(u.name, u.owner ? "owner" : "", u.pic);
    p.dataset.uid = u.id;
    if (u.stage && (u.muted || u.hostMuted || !u.track)) {
      const b = document.createElement("span");
      b.className = "badge muted";
      freshMark(b, u.id + ":muted");
      b.title = u.hostMuted ? "Muted by host" : u.track ? "Muted" : "Connecting mic";
      b.appendChild(icon("micOff", 15));
      p.appendChild(b);
    }
    // their role sits on the bottom edge of the picture: a role the channel
    // made, in its colour, or else host, co-host or mod
    const tag = roleTag(u);
    if (tag) p.appendChild(freshMark(tag, u.id + ":tag:" + tag.textContent + tag.className));
    if (u.stage && u.weak && !u.muted && !u.hostMuted) {
      const b = document.createElement("span");
      b.className = "badge weak";
      freshMark(b, u.id + ":weak");
      b.title = "weak connection, their voice may break up";
      b.appendChild(icon("bars", 13));
      p.appendChild(b);
    }
    if (!u.stage && u.hand) {
      const b = document.createElement("span");
      b.className = "badge hand";
      freshMark(b, u.id + ":hand");
      b.title = "Hand raised";
      b.appendChild(icon("hand", 15));
      p.appendChild(b);
    }
    const wrap = document.createElement("div");
    wrap.className = "pfp-wrap";
    const cv = document.createElement("canvas");
    cv.className = "viz";
    cv.dataset.uid = u.id;
    const dot = document.createElement("span");
    dot.className = "talk-dot";
    wrap.append(cv, p, dot);
    d.append(wrap, nameLine(u));
    if (!u.stage && u.hand) {
      const w = document.createElement("div");
      w.className = "hand-wait";
      w.dataset.uid = u.id;
      w.textContent = handWaitText(u.id);
      d.appendChild(w);
    }
    if (u.chatMuted) d.classList.add("chat-muted");
    d.addEventListener("click", (e) => openMenu(u, e));
    return d;
  }

  // ---------- themes: a darkened picture behind the stage ----------
  let themePick = false;
  function paintTheme() {
    const wrap = document.querySelector(".stage-wrap");
    if (!wrap) return;
    const th = RC.themeUrl(settings.theme) ? settings.theme : "";
    if (wrap.dataset.theme === th) return;
    wrap.dataset.theme = th;
    wrap.classList.toggle("themed", !!th);
    wrap.style.setProperty("--theme-img", th ? `url("${RC.themeUrl(th)}")` : "none");
    let src = wrap.querySelector(".theme-src");
    if (RC.isOv(th)) {
      if (!src) { src = document.createElement("a"); src.className = "theme-src"; src.target = "_blank"; src.rel = "noopener noreferrer"; src.textContent = "picture source"; wrap.appendChild(src); }
      src.href = "https://openverse.org/image/" + th.slice(3);
    } else if (src) src.remove();
  }

  // ---------- motion ----------
  // Pictures glide when the layout shifts. Moving between the stage and the
  // audience is a small show, and a different one each time: the picture
  // turns to liquid, warps through, flies like a comet, spirals in, or melts
  // into ink and blooms again. All of it is skipped with reduced motion.
  const calm = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
  let fxLayer = null, lastFx = -1, everDrawn = false;
  const flights = new Map(); // uid -> { ghost, area, done: Promise }
  const fxl = () => {
    if (!fxLayer || !fxLayer.isConnected) { fxLayer = document.createElement("div"); fxLayer.className = "fx-layer"; document.body.appendChild(fxLayer); }
    return fxLayer;
  };
  function snapPeople() {
    const m = new Map();
    for (const el of document.querySelectorAll("#stage .person, #hands .person, #audience .person")) {
      const p = el.querySelector(".pfp[data-uid]");
      if (!p) continue;
      const fl = flights.get(p.dataset.uid);
      const pr = (fl ? fl.ghost : p).getBoundingClientRect();
      if (!pr.width) continue;
      m.set(p.dataset.uid, { r: el.getBoundingClientRect(), pr, p, area: el.closest("#stage") ? "stage" : "audience", sec: el.closest("#hands") ? "hands" : "", font: getComputedStyle(p).fontSize });
    }
    return m;
  }
  function ghostOf(node, rect, font) {
    const g = node.cloneNode(true);
    g.removeAttribute("data-uid");
    g.classList.add("fx-ghost");
    for (const b of g.querySelectorAll(".badge, .role-tag")) b.remove();
    Object.assign(g.style, { left: rect.left + "px", top: rect.top + "px", width: rect.width + "px", height: rect.height + "px", fontSize: font || "" });
    fxl().appendChild(g);
    return g;
  }
  function ripple(x, y, size, delay = 0, tint = "rgba(255,255,255,.55)") {
    const r = document.createElement("div");
    r.className = "fx-ripple";
    Object.assign(r.style, { left: x - size / 2 + "px", top: y - size / 2 + "px", width: size + "px", height: size + "px", borderColor: tint });
    fxl().appendChild(r);
    r.animate([{ transform: "scale(.7)", opacity: 0.9 }, { transform: "scale(1.9)", opacity: 0 }], { duration: 700, delay, easing: "cubic-bezier(.2,.7,.3,1)", fill: "both" }).finished.then(() => r.remove(), () => r.remove());
  }
  const centre = (r) => ({ x: r.left + r.width / 2, y: r.top + r.height / 2 });
  // points along a curve from (dx,dy) back to (0,0)
  function curve(dx, dy, bend, spin = 0, steps = 18) {
    const len = Math.hypot(dx, dy) || 1, px = -dy / len, py = dx / len;
    const cx = dx / 2 + px * len * bend, cy = dy / 2 + py * len * bend;
    const out = [];
    for (let i = 0; i <= steps; i++) {
      const t = i / steps, u = 1 - t;
      let x = u * u * dx + 2 * u * t * cx, y = u * u * dy + 2 * u * t * cy;
      if (spin) { const a = t * Math.PI * 2 * spin, rad = u * Math.min(90, len * 0.35); x += Math.cos(a) * rad - rad; y += Math.sin(a) * rad; }
      out.push([x, y, t]);
    }
    return out;
  }
  const SHOWS = ["liquid", "warp", "comet", "spiral", "ink"];
  function crossMove(el, wrap, p, old) {
    const nr = p.getBoundingClientRect();
    const a = centre(old.pr), b = centre(nr);
    const dx = a.x - b.x, dy = a.y - b.y, s = old.pr.width / (nr.width || 1);
    let k;
    do k = Math.floor(Math.random() * SHOWS.length); while (k === lastFx && SHOWS.length > 1);
    lastFx = k;
    const show = SHOWS[k];
    const name = el.querySelector(".nameline");
    wrap.style.visibility = "hidden";
    const g = ghostOf(p, nr, getComputedStyle(p).fontSize);
    const anims = [];
    const go = (node, frames, opt) => { const an = node.animate(frames, { fill: "both", ...opt }); anims.push(an); return an; };
    const along = (pts, scaleAt, extra) => pts.map(([x, y, t]) => ({ offset: t, transform: `translate(${x}px,${y}px) ${scaleAt(t)}`, ...(extra ? extra(t) : {}) }));
    const sc = (t) => s + (1 - s) * t;
    if (show === "liquid") {
      // it stretches, wobbles like a drop of water, and splashes down
      const blob = ["50%", "58% 42% 46% 54% / 44% 58% 42% 56%", "40% 60% 62% 38% / 60% 40% 60% 40%", "55% 45% 40% 60% / 45% 55% 45% 55%", "48% 52% 52% 48% / 52% 48% 52% 48%", "50%"];
      const pts = curve(dx, dy, 0.18, 0, 5);
      const sx = [1, 1.22, 0.84, 1.12, 0.96, 1], sy = [1, 0.8, 1.18, 0.9, 1.04, 1];
      go(g, pts.map(([x, y, t], i) => ({ offset: t, borderRadius: blob[i], transform: `translate(${x}px,${y}px) scale(${sc(t) * sx[i]},${sc(t) * sy[i]})` })), { duration: 980, easing: "cubic-bezier(.45,0,.2,1)" });
      const clip = g.querySelector(".pfp-clip");
      if (clip) go(clip, blob.map((br) => ({ borderRadius: br })), { duration: 980, easing: "cubic-bezier(.45,0,.2,1)" });
      ripple(b.x, b.y, nr.width, 780, "rgba(255,255,255,.45)");
    } else if (show === "warp") {
      // folds into a point where it was, and unfolds where it lands
      const was = ghostOf(old.p, old.pr, old.font);
      go(was, [{ transform: "scale(1) rotate(0)", filter: "blur(0)", opacity: 1 }, { transform: "scale(0) rotate(160deg)", filter: "blur(6px)", opacity: 0 }], { duration: 380, easing: "cubic-bezier(.6,0,.8,.4)" });
      ripple(a.x, a.y, old.pr.width, 200);
      go(g, [{ transform: "scale(0) rotate(-160deg)", filter: "blur(8px)", opacity: 0 }, { offset: 0.7, transform: "scale(1.08) rotate(6deg)", filter: "blur(0)", opacity: 1 }, { transform: "scale(1) rotate(0)", filter: "blur(0)", opacity: 1 }], { duration: 560, delay: 300, easing: "cubic-bezier(.2,.8,.3,1)" });
      ripple(b.x, b.y, nr.width, 420);
    } else if (show === "comet") {
      // flies on a curve with a fading tail behind it
      const pts = curve(dx, dy, 0.32);
      const frames = along(pts, (t) => `scale(${sc(t)})`);
      go(g, frames, { duration: 820, easing: "cubic-bezier(.55,0,.25,1)" });
      [0.42, 0.24, 0.12].forEach((op, i) => {
        const tail = ghostOf(p, nr, getComputedStyle(p).fontSize);
        tail.style.opacity = op;
        tail.style.filter = `blur(${2 + i * 2}px)`;
        go(tail, frames, { duration: 820, delay: 45 * (i + 1), easing: "cubic-bezier(.55,0,.25,1)" }).finished.then(() => tail.remove(), () => tail.remove());
      });
      ripple(b.x, b.y, nr.width, 760, "rgba(255,255,255,.4)");
    } else if (show === "spiral") {
      // spins in on a shrinking orbit
      const pts = curve(dx, dy, 0, Math.random() < 0.5 ? 1.25 : -1.25, 28);
      go(g, along(pts, (t) => `scale(${sc(t)}) rotate(${(1 - t) * -300}deg)`), { duration: 1050, easing: "cubic-bezier(.4,0,.2,1)" });
    } else {
      // melts into drops that run across, then blooms back as ink
      const was = ghostOf(old.p, old.pr, old.font);
      go(was, [{ transform: "scale(1)", filter: "blur(0)", opacity: 1 }, { transform: "scale(.7) translateY(6px)", filter: "blur(10px)", opacity: 0 }], { duration: 420, easing: "ease-in" });
      for (let i = 0; i < 7; i++) {
        const d = document.createElement("div");
        d.className = "fx-drop";
        const sz = 6 + Math.random() * 8;
        Object.assign(d.style, { left: a.x - sz / 2 + "px", top: a.y - sz / 2 + "px", width: sz + "px", height: sz + "px" });
        fxl().appendChild(d);
        const jx = (Math.random() - 0.5) * old.pr.width * 0.8, jy = (Math.random() - 0.5) * old.pr.width * 0.8;
        const mx = (b.x - a.x) / 2 + (Math.random() - 0.5) * 80, my = (b.y - a.y) / 2 - 30 - Math.random() * 40;
        go(d, [{ transform: `translate(${jx}px,${jy}px) scale(.3)`, opacity: 0 }, { offset: 0.2, transform: `translate(${jx}px,${jy}px) scale(1)`, opacity: 1 }, { offset: 0.6, transform: `translate(${mx}px,${my}px) scale(1.1,.8)`, opacity: 1 }, { transform: `translate(${b.x - a.x}px,${b.y - a.y}px) scale(.4)`, opacity: 0 }], { duration: 760, delay: 120 + i * 35, easing: "cubic-bezier(.5,0,.3,1)" }).finished.then(() => d.remove(), () => d.remove());
      }
      go(g, [{ clipPath: "circle(0% at 50% 50%)", filter: "blur(8px) saturate(1.6)", transform: "scale(.9)" }, { offset: 0.6, clipPath: "circle(60% at 50% 50%)", filter: "blur(2px) saturate(1.2)", transform: "scale(1.04)" }, { clipPath: "circle(75% at 50% 50%)", filter: "blur(0) saturate(1)", transform: "scale(1)" }], { duration: 620, delay: 640, easing: "cubic-bezier(.2,.8,.3,1)" });
    }
    if (name) go(name, [{ opacity: 0, transform: "translateY(4px)" }, { opacity: 1, transform: "none" }], { duration: 360, delay: show === "ink" ? 1000 : show === "warp" ? 700 : 760, easing: "ease-out" });
    const done = Promise.all(anims.filter((an) => an.effect && an.effect.target !== name).map((an) => an.finished)).catch(() => {});
    const fl = { ghost: g, area: el.closest("#stage") ? "stage" : "audience", done };
    flights.set(p.dataset.uid, fl);
    done.then(() => {
      for (const x of fxl().querySelectorAll(".fx-ghost")) if (x === g || !x.getAnimations().some((an) => an.playState === "running")) x.remove();
      if (flights.get(p.dataset.uid) === fl) flights.delete(p.dataset.uid);
      wrap.style.visibility = "";
    });
  }
  function playMoves(before) {
    const first = !everDrawn;
    everDrawn = true;
    if (first || calm()) return;
    const now = new Set();
    for (const el of document.querySelectorAll("#stage .person, #hands .person, #audience .person")) {
      const p = el.querySelector(".pfp[data-uid]");
      const wrap = el.querySelector(".pfp-wrap");
      if (!p || !wrap) continue;
      const uid = p.dataset.uid, area = el.closest("#stage") ? "stage" : "audience";
      now.add(uid);
      const old = before.get(uid), fl = flights.get(uid);
      if (fl && fl.area === area) {
        // already on its way here: stay hidden until the flight lands
        wrap.style.visibility = "hidden";
        fl.done.then(() => { wrap.style.visibility = ""; });
        continue;
      }
      if (fl) { fl.ghost.remove(); flights.delete(uid); }
      if (!old) {
        if (before.size || document.querySelector("#stage .person, #hands .person, #audience .person")) el.animate([{ opacity: 0, transform: "scale(.6)", filter: "blur(6px)" }, { opacity: 1, transform: "none", filter: "blur(0)" }], { duration: 520, easing: "cubic-bezier(.3,1.35,.5,1)" });
        continue;
      }
      if (old.area !== area) { crossMove(el, wrap, p, old); continue; }
      const r = el.getBoundingClientRect();
      const dx = old.r.left - r.left, dy = old.r.top - r.top;
      // raising or lowering a hand: a little hop up into the "hand raised" row, or back down
      const sec = el.closest("#hands") ? "hands" : "";
      if (old.sec !== sec && Math.abs(dx) + Math.abs(dy) > 1) {
        const up = sec === "hands";
        el.animate([
          { transform: `translate(${dx}px,${dy}px) scale(1)` },
          { transform: `translate(${dx * .45}px,${dy * .45 - (up ? 26 : 10)}px) scale(${up ? 1.1 : .94})`, offset: .45 },
          { transform: "none" },
        ], { duration: 680, easing: "cubic-bezier(.2,.9,.25,1.08)" });
        continue;
      }
      if (Math.abs(dx) + Math.abs(dy) > 1) el.animate([{ transform: `translate(${dx}px,${dy}px)` }, { transform: "none" }], { duration: 560, easing: "cubic-bezier(.2,.9,.25,1.05)" });
    }
    // someone who left fades away where they stood
    for (const [uid, old] of before) {
      if (now.has(uid)) continue;
      const g = ghostOf(old.p, old.pr, old.font);
      g.animate([{ transform: "scale(1)", filter: "blur(0)", opacity: 1 }, { transform: "scale(.55) translateY(-8px)", filter: "blur(8px)", opacity: 0 }], { duration: 480, easing: "cubic-bezier(.5,0,.75,0)", fill: "both" }).finished.then(() => g.remove(), () => g.remove());
    }
  }

  function render() {
    syncJitter();
    const before = browsing ? new Map() : snapPeople();
    const stage = users.filter((u) => u.stage).sort((a, b) => (b.host - a.host) || (a.since - b.since));
    syncHands();
    const audienceAll = users.filter((u) => !u.stage);
    // raised hands get their own row on top, longest wait first
    const hands = audienceAll.filter((u) => u.hand).sort((a, b) => (handStart.get(a.id) - handStart.get(b.id)) || (a.since - b.since));
    const audience = audienceAll.filter((u) => !u.hand).sort((a, b) => (b.host - a.host) || (a.since - b.since));

    marksNow = new Set();
    const st = $("stage");
    // an empty stage keeps its little radio, so it doesn't restart on every update
    const keepSt = !stage.length && st.children.length === 1 && st.firstElementChild.classList.contains("empty-stage");
    if (!keepSt) st.textContent = "";
    paintTheme();
    if (keepSt) {} else if (!stage.length) {
      const e = document.createElement("div");
      e.className = "empty-stage";
      e.append(RC.mascot({ size: "lg" }), document.createTextNode("no one on stage"));
      st.appendChild(e);
    } else stage.forEach((u) => st.appendChild(person(u)));

    const hd = $("hands");
    hd.textContent = "";
    $("hands-wrap").hidden = !hands.length;
    hands.forEach((u) => hd.appendChild(person(u)));
    $("listen-wrap").hidden = !audience.length && !!hands.length;
    const au = $("audience");
    const keepAu = !audience.length && au.children.length === 1 && au.firstElementChild.classList.contains("aud-empty");
    if (!keepAu) au.textContent = "";
    if (keepAu) {} else if (!audience.length) {
      const e = document.createElement("div");
      e.className = "aud-empty";
      e.append(RC.mascot({ size: "sm" }), document.createTextNode("everyone here is on stage"));
      au.appendChild(e);
    } else audience.forEach((u) => au.appendChild(person(u)));
    marksSeen = marksNow;
    if (!browsing) playMoves(before);
    paintSpeaking();

    // channel info: speakers' flags, uptime, headcount
    const fl = $("info-flags");
    fl.textContent = "";
    const flags = [...new Set(stage.map((u) => u.flag).filter(Boolean))];
    flags.forEach((c) => { const f = flagEl(c); if (f) fl.appendChild(f); });
    $("info-flags-wrap").hidden = !flags.length;
    const up = $("info-uptime");
    if (liveSince) { up.dataset.since = liveSince; up.textContent = RC.uptime(liveSince); }
    RC.roll($("info-count"), users.filter((u) => !u.host).length);
    const chip = $("cat-chip");
    chip.textContent = "";
    if (category) chip.appendChild(RC.catChip(category));
    $("cat-wrap").hidden = !category;
    $("channel-btn").hidden = !me || !amHost;
    {
      const h = $("room-title"), can = !!me && amHost;
      h.classList.toggle("editable", can);
      if (can) { h.tabIndex = 0; h.setAttribute("role", "button"); }
      else { h.removeAttribute("tabindex"); h.removeAttribute("role"); if (titleEdit) titleEdit.blur(); }
    }
    $("board-btn").hidden = !me;

    const mine = myUser();
    const onStage = !!(mine && mine.stage);
    $("hand-btn").hidden = !me || onStage || amHost || amMod;
    $("hand-btn").querySelector(".dock-label").textContent = mine && mine.hand ? "lower hand" : "raise hand";
    $("hand-btn").classList.toggle("raised", !!(mine && mine.hand));
    $("code-btn").hidden = !me;
    $("stage-btn").hidden = !me || onStage || !(amHost || amMod) || stage.length >= STAGE_MAX;
    $("mute-btn").hidden = !onStage;
    if (!onStage) closeMicMenu();
    $("leave-stage-btn").hidden = !onStage;
    const hm = mine && mine.hostMuted;
    const mb = $("mute-btn");
    mb.textContent = "";
    const ml = document.createElement("span");
    ml.className = "dock-label";
    ml.textContent = hm ? "muted by host" : selfMuted ? "unmute" : "mute";
    const more = document.createElement("span");
    more.className = "mic-more";
    more.title = "mic and speakers";
    more.appendChild(icon("chevron", 12).firstChild); // a bare svg: anything called .ico here becomes a disc
    mb.append(icon(selfMuted || hm ? "micOff" : "mic", 22), ml, more);
    // muted: the quiet grey disc, like share. live: white
    mb.classList.toggle("live", !selfMuted && !hm);
    mb.classList.toggle("muted", selfMuted || !!hm);
    mb.disabled = !!hm;
    mb.title = hm ? "muted by host" : selfMuted ? "unmute (m)" : "mute (m)";
    $("one-voice-tag").hidden = !oneVoice;
    renderGap();
    if (browsing && !me) exitBrowse();
    $("browse-btn").hidden = !me;
    $("report-ch-btn").hidden = !me || amOwner;
    paintMini();
    if (soundOpen && onStage !== lastOnStage) renderSound();
    lastOnStage = onStage;
  }
  let lastOnStage = false;

  // ---------- user menu ----------
  function openMenu(u, ev) {
    ev.stopPropagation();
    if (!me) return openTuneIn();
    const menu = $("menu");
    menu.textContent = "";
    menu.classList.add("pcard-menu");
    profTint(menu, u.id === me ? myRing() : u.ring);
    // the card: banner on top, picture beside the name with the bio in quotes
    // under it, your volume for them on the far right, then the actions
    const card = document.createElement("div");
    card.className = "pcard";
    const ban = document.createElement("div");
    ban.className = "pcard-banner banner-fill";
    RC.bannerFill(ban, u.id === me ? myBanner() : (bios.get(u.id) || {}).banner || "", u.name);
    const main = document.createElement("div");
    main.className = "pcard-main";
    const title = document.createElement("div");
    title.className = "title prof-head";
    const pp = avatar(u.name, "menu-pfp", u.pic);
    if (u.id) pp.dataset.uid = u.id;
    const col = document.createElement("div");
    col.className = "prof-col";
    col.appendChild(nameLine(u));
    // their @username if they have an account, or the temporary guest handle
    if (u.user || u.guest) {
      const h = document.createElement("div");
      h.className = "pcard-handle";
      h.style.cssText = "font-size:.76rem;color:var(--muted);text-transform:none;margin-top:.1rem";
      h.textContent = u.user ? "@" + u.user : "@" + u.guest + " · guest";
      col.appendChild(h);
    }
    title.append(pp, col);
    main.appendChild(title);
    card.append(ban, main);
    menu.appendChild(card);
    bioSlot(u, col, ban);
    if (u.id !== me) main.appendChild(volSlider(u));
    const acts = document.createElement("div");
    acts.className = "pcard-acts";
    menu.appendChild(acts);
    if (u.id !== me) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "menu-msg";
      const why = blockedBy.has(u.id) ? "they've blocked you" : blockedIds.has(u.id) ? "you blocked them" : !u.dm ? "they can't get messages right now" : "";
      b.append(icon(why ? "lock" : "chat", 15), document.createTextNode(why || "Message"));
      if (why) { b.disabled = true; b.classList.add("off"); }
      else b.addEventListener("click", (e) => { e.stopPropagation(); closeMenu(); dmOpen(u, true); });
      acts.appendChild(b);
    } else {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "menu-msg";
      b.append(icon("pencil", 15), document.createTextNode("Edit profile"));
      b.addEventListener("click", (e) => { e.stopPropagation(); closeMenu(); openProfile(); });
      acts.appendChild(b);
    }
    const list = document.createElement("div");
    list.className = "pcard-list";
    menu.appendChild(list);
    const add = (ic, label, fn, bad) => {
      const b = document.createElement("button");
      b.append(icon(ic, 16), document.createTextNode(label));
      if (bad) b.className = "bad";
      b.addEventListener("click", (e) => { e.stopPropagation(); closeMenu(); fn(e); });
      list.appendChild(b);
    };
    const host = (action) => () => send({ t: "host", action, target: u.id });

    if (u.id === me) {
      roleChips(u, menu);
      if (u.stage) add("down", "Leave stage", () => send({ t: "leaveStage" }));
      else if (amHost || amMod) add("up", "Join stage", () => send({ t: "joinStage" }));
      else add("hand", u.hand ? "Lower hand" : "Raise hand", () => send({ t: "hand", up: !u.hand }));
    } else {
      // hosts and co-hosts moderate everyone below them; mods moderate listeners and speakers
      const canMod = !u.owner && ((amHost && (!u.host || amOwner)) || (amMod && !u.host && !u.mod));
      if (canMod) {
        if (!u.stage && u.hand) add("up", "Bring to stage", host("invite"));
        if (!u.stage && u.hand) add("hand", "Lower their hand", host("lowerHand"));
        if (u.stage && !u.hostMuted) add("micOff", "Mute voice", host("mute"));
        if (u.stage && u.hostMuted) add("mic", "Unmute voice", host("unmute"));
        if (u.stage) add("down", "Take off stage", host("remove"));
        add(u.chatMuted ? "chat" : "chatOff", u.chatMuted ? "Unmute in chat" : "Mute in chat", host(u.chatMuted ? "chatUnmute" : "chatMute"));
        if (amHost && !u.host) add("shield", u.mod ? "Remove mod" : "Make mod", host(u.mod ? "unmod" : "mod"));
        roleChips(u, menu);
        if (amOwner && u.mod) add("star", "Make co-host", host("cohost"));
        if (amOwner && u.host) add("star", "Remove co-host", host("uncohost"));
        if (amOwner) add("key", "Make host", () => { if (confirmInline(`Hand the channel to ${u.name}?`, "Make host")) host("transfer")(); });
        add("kick", "Kick", host("kick"), true);
        if (amHost) add("ban", "Ban", () => { if (confirmInline(`Ban ${u.name} from this channel?`, "Ban")) host("ban")(); }, true);
      }
      const bl = blockedIds.has(u.id);
      add("block", bl ? "Unblock" : "Block", () => setBlock(u, !bl), !bl);
      add("flag", "Report", () => openReport(u), true);
    }
    if (!list.children.length) list.remove();
    menu.hidden = false;
    document.body.classList.add("menu-open");
    const r = menu.getBoundingClientRect();
    menu.style.left = Math.max(8, Math.min(ev.clientX, innerWidth - r.width - 8)) + "px";
    menu.style.top = Math.max(8, Math.min(ev.clientY, innerHeight - r.height - 8)) + "px";
  }

  // A profile card wears its person's colour: their colour or gradient is
  // the whole card's background, with dark or light words to suit it.
  function profTint(el, ring) {
    el.classList.remove("tinted", "light");
    el.style.removeProperty("--pc1"); el.style.removeProperty("--pc2");
    if (!RC.ringOk(ring)) return;
    const [a, b = a] = ring.toLowerCase().split("-");
    const lum = (h) => { const n = parseInt(h.slice(1), 16); const f = (v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }; return 0.2126 * f(n >> 16 & 255) + 0.7152 * f(n >> 8 & 255) + 0.0722 * f(n & 255); };
    el.style.setProperty("--pc1", a); el.style.setProperty("--pc2", b);
    el.classList.add("tinted");
    if ((lum(a) + lum(b)) / 2 > 0.33) el.classList.add("light");
  }

  // Roles from a person's menu. Anyone can pick a role for themselves unless
  // it's mod assign only; hosts, co-hosts and mods give roles to others.
  function roleChips(u, menu) {
    const self = u.id === me, staff = amHost || amMod;
    const defs = (settings.roles || []).filter((r) => staff || (self && (!r.modOnly || u.tag === r.id)));
    if (!defs.length && !amHost) return;
    const box = document.createElement("div");
    box.className = "menu-roles";
    const h = document.createElement("div");
    h.className = "menu-roles-h";
    h.textContent = "role";
    box.appendChild(h);
    const row = document.createElement("div");
    row.className = "menu-roles-row";
    for (const r of defs) {
      const b = rolePill(r.name, r.color, "custom pick" + (u.tag === r.id ? " on" : ""));
      if (u.tag === r.id) b.prepend(icon("check", 11));
      b.setAttribute("role", "button");
      b.tabIndex = 0;
      const role = u.tag === r.id ? "" : r.id;
      b.title = self ? (role ? "take this role" : "drop this role") : role ? "give " + u.name + " this role" : "take this role away";
      const go = (e) => { e.stopPropagation(); closeMenu(); send(self ? { t: "myRole", role } : { t: "host", action: "tag", target: u.id, role }); };
      b.addEventListener("click", go);
      b.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") go(e); });
      row.appendChild(b);
    }
    if (amHost) {
    const mk = document.createElement("button");
    mk.type = "button";
    mk.className = "role-new-chip";
    mk.append(icon("plus", 12), document.createTextNode(defs.length ? "new role" : "make a role"));
    mk.disabled = (settings.roles || []).length >= ROLES_MAX;
    mk.addEventListener("click", (e) => { e.stopPropagation(); closeMenu(); roleEdit = { id: "", name: "", color: ROLE_SWATCHES[0], forUser: u.id }; openSound(false); setChat(false); openChannel(true); });
    row.appendChild(mk);
    }
    box.appendChild(row);
    box.addEventListener("click", (e) => e.stopPropagation());
    const list = menu.querySelector(".pcard-list");
    if (list) menu.insertBefore(box, list); else menu.appendChild(box);
  }

  let armed = null;
  function confirmInline(text, again = "Ban") {
    if (armed === text) { armed = null; return true; }
    armed = text;
    toast(`${text} choose ${again.toLowerCase()} again to confirm`);
    setTimeout(() => { if (armed === text) armed = null; }, 4000);
    return false;
  }

  // ---------- bios: kept in each browser, passed person to person, never stored ----------
  const BIO_MAX = 160;
  const bios = new Map(); // id -> { bio, at }
  let bioOpen = null; // { id, el }
  const myBio = () => (localStorage.getItem("rc_bio") || "").slice(0, BIO_MAX);
  function cleanBio(t) {
    const lines = String(t || "").replace(/\r/g, "").split("\n").map((l) => l.replace(/\s+/g, " ").trim());
    const out = [];
    for (const l of lines) { if (l || (out.length && out[out.length - 1])) out.push(l); }
    return out.slice(0, 4).join("\n").trim().slice(0, BIO_MAX);
  }
  function fillBio(el, bio) {
    el.classList.remove("loading");
    el.textContent = "";
    if (!bio) { el.classList.add("empty"); return; }
    el.classList.remove("empty");
    const q = document.createElement("p");
    q.className = "bio-text";
    RC.emojify(q, bio);
    el.appendChild(q);
    el.classList.remove("bio-in"); void el.offsetWidth; el.classList.add("bio-in");
  }
  function bioSlot(u, menu, ban) {
    const el = document.createElement("div");
    el.className = "menu-bio";
    menu.appendChild(el);
    if (u.id === me) { fillBio(el, myBio()); if (!myBio()) { el.classList.remove("empty"); el.classList.add("own-empty"); const b = document.createElement("button"); b.type = "button"; b.className = "bio-add"; b.textContent = "add a bio"; b.addEventListener("click", (e) => { e.stopPropagation(); closeMenu(); openProfile(true); }); el.appendChild(b); } return; }
    bioOpen = { id: u.id, el, ban, name: u.name };
    const c = bios.get(u.id);
    if (c && Date.now() - c.at < 120000) return fillBio(el, c.bio);
    if (c) fillBio(el, c.bio); else el.classList.add("loading");
    send({ t: "bioReq", id: u.id });
    setTimeout(() => { if (el.classList.contains("loading")) fillBio(el, ""); }, 2500);
  }
  function bioIn(m) {
    const bio = cleanBio(m.bio);
    const banner = RC.bannerOk(m.banner) ? m.banner : "";
    const before = (bios.get(m.id) || {}).banner || "";
    bios.set(m.id, { bio, banner, at: Date.now() });
    if (bioOpen && bioOpen.id === m.id && bioOpen.el.isConnected && !$("menu").hidden) {
      fillBio(bioOpen.el, bio);
      if (bioOpen.ban && banner !== before) { RC.bannerFill(bioOpen.ban, banner, bioOpen.name); bioOpen.ban.classList.remove("ban-in"); void bioOpen.ban.offsetWidth; bioOpen.ban.classList.add("ban-in"); }
    }
  }

  // your volume for one person: a tall thin green bar on the card's right edge
  function volSlider(u) {
    const wrap = document.createElement("div");
    wrap.className = "vvol";
    wrap.title = "their volume, only for you";
    const val = document.createElement("span");
    val.className = "vvol-val";
    const track = document.createElement("div");
    track.className = "vvol-track";
    track.setAttribute("role", "slider");
    track.setAttribute("aria-label", `Volume for ${u.name}`);
    track.setAttribute("aria-valuemin", "0");
    track.setAttribute("aria-valuemax", "200");
    track.tabIndex = 0;
    const fill = document.createElement("span"); fill.className = "vvol-fill";
    const mark = document.createElement("span"); mark.className = "vvol-mark"; // where 100% sits
    const knob = document.createElement("span"); knob.className = "vvol-knob";
    track.append(mark, fill, knob);
    const ic = icon("volume", 13);
    wrap.append(val, track, ic);
    let v = Math.round((vols.has(u.id) ? vols.get(u.id) : 1) * 100);
    const paint = () => {
      const f = v / 200 * 100;
      fill.style.height = f + "%";
      knob.style.bottom = f + "%";
      val.textContent = v + "%";
      track.setAttribute("aria-valuenow", String(v));
      track.setAttribute("aria-valuetext", v + "%");
      wrap.classList.toggle("muted", v === 0);
      wrap.classList.toggle("boost", v > 100);
    };
    const set = (n) => { n = Math.max(0, Math.min(200, Math.round(n))); if (Math.abs(n - 100) < 4) n = 100; if (n === v) return; v = n; paint(); setVolume(u.id, v / 100); };
    const at = (e) => { const r = track.getBoundingClientRect(); set((r.bottom - e.clientY) / r.height * 200); };
    track.addEventListener("pointerdown", (e) => { e.stopPropagation(); e.preventDefault(); track.setPointerCapture(e.pointerId); wrap.classList.add("drag"); at(e); });
    track.addEventListener("pointermove", (e) => { if (track.hasPointerCapture(e.pointerId)) at(e); });
    for (const ev of ["pointerup", "pointercancel"]) track.addEventListener(ev, () => wrap.classList.remove("drag"));
    track.addEventListener("keydown", (e) => {
      const d = { ArrowUp: 5, ArrowRight: 5, ArrowDown: -5, ArrowLeft: -5, PageUp: 25, PageDown: -25 }[e.key];
      if (d) { e.preventDefault(); e.stopPropagation(); set(v + d); }
      else if (e.key === "Home") set(0); else if (e.key === "End") set(200);
    });
    track.addEventListener("dblclick", () => set(100));
    wrap.addEventListener("wheel", (e) => { e.preventDefault(); set(v + (e.deltaY < 0 ? 5 : -5)); }, { passive: false });
    wrap.addEventListener("click", (e) => e.stopPropagation());
    paint();
    return wrap;
  }

  function closeMenu() { $("menu").hidden = true; document.body.classList.remove("menu-open"); }
  document.addEventListener("click", closeMenu);
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeMenu(); });

  let reportTarget = null;
  function openReport(u) {
    reportTarget = u;
    $("report-name").textContent = u.name;
    $("report-reason").value = "";
    $("report-dialog").showModal();
  }
  let reportChannel = false;
  $("report-ch-btn").addEventListener("click", () => {
    reportTarget = null;
    reportChannel = true;
    $("report-name").textContent = "this channel";
    $("report-reason").value = "";
    $("report-dialog").showModal();
  });
  $("report-dialog").addEventListener("close", () => {
    if ($("report-dialog").returnValue === "send") {
      if (reportTarget) send({ t: "report", target: reportTarget.id, reason: $("report-reason").value });
      else if (reportChannel) send({ t: "report", channel: true, reason: $("report-reason").value });
    }
    reportTarget = null;
    reportChannel = false;
  });

  function renderReports() {
    $("report-count").textContent = reports.length;
    $("reports-btn").hidden = !amHost || !reports.length;
    const list = $("reports-list");
    list.textContent = "";
    if (!reports.length) { list.textContent = "No reports."; return; }
    for (const r of [...reports].reverse()) {
      const d = document.createElement("div");
      d.className = "report-item";
      const head = document.createElement("div");
      head.textContent = `${r.targetName}: ${r.reason || "(no reason given)"}`;
      const meta = document.createElement("div");
      meta.className = "meta";
      meta.textContent = `reported by ${r.by}   ${new Date(r.at).toLocaleString()}`;
      d.append(head, meta);
      for (const t of r.recentChat || []) {
        const q = document.createElement("q");
        q.textContent = t;
        d.appendChild(q);
      }
      const live = users.find((u) => u.id === r.target);
      if (live) {
        const b = document.createElement("button");
        b.className = "btn ghost";
        b.textContent = "Actions";
        b.addEventListener("click", (e) => { $("reports-dialog").close(); openMenu(live, e); });
        d.appendChild(b);
      }
      list.appendChild(d);
    }
  }
  $("reports-btn").addEventListener("click", () => { renderReports(); $("reports-dialog").showModal(); });


  $("code-btn").addEventListener("click", async () => {
    uiSound("copy");
    const link = shareLink();
    // phones get their own share sheet; everywhere else the link is copied
    if (navigator.share && matchMedia("(pointer: coarse)").matches) {
      try { await navigator.share({ title: document.title, url: link }); return; }
      catch (e) { if (e && e.name === "AbortError") return; }
    }
    try { await navigator.clipboard.writeText(link); toast("channel link copied"); }
    catch { toast(link); }
  });

  // ---------- chat ----------
  // Messages run in time order. A reply carries a small quote of what it
  // answers (tap it to jump there), so a reply to an old message still lands
  // at the bottom where people are reading.
  const CHAT_KEEP = 30;
  const CHAT_MAX = 500;
  let renderQueued = false;
  let pin = null;
  let devKey = "";
  // The emoji names (emoji.js) and the picture library's names (pics.js) are
  // big and only needed for chat extras, so they load next to the channel
  // instead of holding up the page. Chat waits for them (a moment at most).
  let EMO = { cats: [], list: [] };
  const EMO_BY_NAME = new Map();
  let PIC_NAMES = new Set();
  let extrasReady = false;
  const extrasWait = [];
  const whenExtras = (fn) => { if (extrasReady) fn(); else extrasWait.push(fn); };
  (() => {
    let left = 2;
    const fill = () => {
      if (window.RC_EMOJI && EMO !== window.RC_EMOJI) { EMO = window.RC_EMOJI; for (const e of EMO.list) for (const n of e[1].split(" ")) EMO_BY_NAME.set(n, e[0]); }
      if (window.RC_PICS && !PIC_NAMES.size) PIC_NAMES = new Set(window.RC_PICS.list.map((p) => p[0]));
    };
    const done = () => {
      fill();
      // one that turns up after the wait still gets used
      if (extrasReady) { if (typeof queueChatRender === "function") queueChatRender(); return; }
      if (--left > 0) return;
      extrasReady = true;
      for (const fn of extrasWait.splice(0)) fn();
    };
    for (const src of ["/assets/emoji.js?v=2", "/assets/pics.js?v=2"]) {
      const sc = document.createElement("script");
      sc.src = src; sc.async = true;
      sc.onload = sc.onerror = done;
      document.head.appendChild(sc);
    }
    // a slow network never keeps the chat away for long
    setTimeout(() => { if (!extrasReady) { left = 1; done(); } }, 5000);
  })();
  const EMOJI_RE = RC.EMOJI_RE;
  const withEmoji = (text) => text.replace(/:([a-z0-9_+-]{1,40}):/gi, (m, n) => EMO_BY_NAME.get(n.toLowerCase()) || m);

  function trimChat() {
    let n = 0;
    for (let i = chat.length - 1; i >= 0; i--) {
      if (!chat[i].sys && ++n > CHAT_KEEP) { chat.splice(0, i + 1); break; }
    }
    while (chat.length > 80) chat.shift();
  }
  function chatMsg(c) {
    chat.push(c);
    if (!c.sys && !isMine(c) && farFromNow()) { unseen++; paintJump(); }
    if (!document.body.classList.contains("chat-open") && !c.sys) { unread++; renderUnread(); }
    trimChat();
    if (!c.sys && !c.enc) floatFrom(c.text, c.from);
    queueChatRender();
  }
  function sysMsg(text) {
    chat.push({ id: "sys" + Math.random(), sys: true, only: true, text, at: Date.now() });
    queueChatRender();
  }
  function queueChatRender() {
    if (renderQueued) return;
    renderQueued = true;
    whenExtras(() => requestAnimationFrame(() => { renderQueued = false; renderChat(); }));
  }
  const isMine = (c) => !!c && (c.from === me || (devKey && c.dev === devKey));

  // The log keeps each message's row and only draws a row again when
  // something it shows has changed, so a new message adds one row instead of
  // redrawing the whole log (pictures, stickers and cards stay put).
  var rowCache = new Map(); // id -> { sig, el }; var: the log can be drawn before this line runs
  var mentionMemo = { key: null, re: null };
  function mentionRe() {
    const names = [...new Set([...users.map((u) => u.name), ...chat.filter((c) => !c.sys).map((c) => c.name), "host", "hosts"])]
      .sort((a, b) => b.length - a.length);
    const key = names.join("\u0000");
    if (!mentionMemo || mentionMemo.key !== key) mentionMemo = { key, re: new RegExp(`@(${names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`, "gi") };
    return mentionMemo;
  }
  function rowSig(c, byId, base) {
    const parent = c.replyTo ? byId.get(c.replyTo) : null;
    const liveU = users.find((u) => u.id === c.from);
    const emb = embLive && embLive.key.startsWith(c.id + ":") ? embLive.key : "";
    const at = (c.text || "").includes("@") ? mentionMemo.key : "";
    return base + JSON.stringify([c, parent && [parent.text, parent.name, parent.deleted, parent.from, parent.dev], liveU ? liveU.pic || "" : null, emb, at]);
  }
  function cachedRow(c, byId, base) {
    if (editing && editing.id === c.id) return chatRow(c, byId);
    if (!rowCache) rowCache = new Map();
    let sig;
    try { sig = rowSig(c, byId, base); } catch { return chatRow(c, byId); }
    const hit = rowCache.get(c.id);
    if (hit && hit.sig === sig) return hit.el;
    const el = chatRow(c, byId);
    rowCache.set(c.id, { sig, el });
    return el;
  }
  function renderChat() {
    const log = $("chat-log");
    const stick = log.scrollHeight - log.scrollTop - log.clientHeight < 60;
    const byId = new Map(chat.map((c) => [c.id, c]));
    mentionRe();
    // what every row depends on besides its own message
    const base = JSON.stringify([me, devKey, amHost, amMod, pin && pin.id, !!e2ee, isPrivate, extrasReady, EMO.list.length, PIC_NAMES.size, reactFrom.size]);
    const nodes = [];
    // Messages from the same person within a few minutes read as one block:
    // the picture and name show once, the rest line up under the first.
    let prev = null;
    for (let i = 0; i < chat.length; i++) {
      const c = chat[i];
      if (c.early || c.deleted) continue;
      // someone you blocked: their messages in a row fold into one line you
      // can open, like discord
      if (isBlockedMsg(c) && !c.deleted) {
        let j = i;
        while (j + 1 < chat.length && isBlockedMsg(chat[j + 1])) j++;
        const run = chat.slice(i, j + 1).filter((x) => !x.deleted);
        const open = blockShown.has(c.id);
        nodes.push(blockedLine(c.id, run.length, open));
        if (open) for (const x of run) { const r = cachedRow(x, byId, base); r.classList.add("blocked-shown"); r.classList.remove("cont"); nodes.push(r); }
        prev = null;
        i = j;
        continue;
      }
      const row = c.sys ? chatRow(c, byId) : cachedRow(c, byId, base);
      if (!c.sys) {
        row.classList.remove("blocked-shown");
        row.classList.toggle("cont", !!(prev && !prev.sys && prev.from === c.from && prev.name === c.name && !c.replyTo && !c.deleted && !prev.deleted && c.at - prev.at < 300000));
      }
      nodes.push(row);
      prev = c;
    }
    // put the log in that order, moving only what has to move
    const want = new Set(nodes);
    for (const ch of [...log.children]) if (!ch.classList.contains("emb-float") && !want.has(ch)) ch.remove();
    let at = log.firstElementChild;
    for (const n of nodes) {
      while (at && at.classList.contains("emb-float")) at = at.nextElementSibling;
      if (at === n) { at = at.nextElementSibling; continue; }
      log.insertBefore(n, at);
    }
    if (rowCache) for (const id of rowCache.keys()) if (!byId.has(id)) rowCache.delete(id);
    placeEmbed();
    if (stick) log.scrollTop = log.scrollHeight;
    renderPin();
    paintJump();
    if (editing && editing.focused) { const ta = editing.ta; ta.focus({ preventScroll: true }); ta.setSelectionRange(editing.s0, editing.s1); }
  }
  function blockedLine(id, n, open) {
    const d = document.createElement("div");
    d.className = "msg blocked-line" + (open ? " open" : "");
    const b = document.createElement("button");
    b.type = "button";
    b.append(icon("block", 13), document.createTextNode(` ${n} blocked message${n === 1 ? "" : "s"}`));
    const t = document.createElement("span");
    t.className = "blocked-act";
    t.textContent = open ? "hide" : "show";
    b.appendChild(t);
    b.addEventListener("click", (e) => { e.stopPropagation(); if (open) blockShown.delete(id); else blockShown.add(id); queueChatRender(); });
    d.appendChild(b);
    return d;
  }
  // a tap anywhere outside a message puts its buttons away again
  document.addEventListener("click", (e) => {
    if (e.target.closest && e.target.closest(".msg")) return;
    for (const o of document.querySelectorAll(".msg.show-acts")) o.classList.remove("show-acts");
  });

  // ---------- editing your own messages, in place ----------
  let editing = null; // { id, box, ta, focused, s0, s1 }
  function startEdit(c) {
    if (editing) cancelEdit();
    const box = document.createElement("div");
    box.className = "edit-box";
    const ta = document.createElement("textarea");
    ta.rows = 1;
    ta.maxLength = CHAT_MAX;
    ta.value = c.text;
    ta.setAttribute("aria-label", "edit message");
    const hint = document.createElement("div");
    hint.className = "edit-hint";
    const mk = (label, fn) => { const a = document.createElement("button"); a.type = "button"; a.textContent = label; a.addEventListener("click", (e) => { e.stopPropagation(); fn(); }); return a; };
    hint.append(document.createTextNode("escape to "), mk("cancel", cancelEdit), document.createTextNode(" · enter to "), mk("save", saveEdit));
    box.append(ta, hint);
    box.addEventListener("click", (e) => e.stopPropagation());
    const grow = () => { ta.style.height = "auto"; ta.style.height = Math.min(ta.scrollHeight, 180) + "px"; };
    const keep = () => { editing.s0 = ta.selectionStart; editing.s1 = ta.selectionEnd; };
    ta.addEventListener("input", () => { grow(); keep(); });
    ta.addEventListener("keyup", keep);
    ta.addEventListener("click", keep);
    ta.addEventListener("focus", () => { if (editing) editing.focused = true; });
    ta.addEventListener("blur", () => setTimeout(() => { if (editing && document.activeElement !== ta && ta.isConnected) editing.focused = false; }, 0));
    ta.addEventListener("keydown", (e) => {
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); cancelEdit(); }
      else if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); saveEdit(); }
    });
    editing = { id: c.id, box, ta, focused: true, s0: c.text.length, s1: c.text.length };
    queueChatRender();
    requestAnimationFrame(() => requestAnimationFrame(grow));
  }
  function cancelEdit() {
    if (!editing) return;
    editing = null;
    queueChatRender();
    $("chat-input").focus({ preventScroll: true });
  }
  function saveEdit() {
    if (!editing) return;
    const c = chat.find((x) => x.id === editing.id);
    const v = editing.ta.value.trim();
    if (!c) return cancelEdit();
    // an emptied message is deleted, like discord
    if (!v) { send({ t: "del", id: c.id }); return cancelEdit(); }
    if (v !== c.text) {
      if (RC.hasLink(v)) return toast(LINK_NOTE);
      if (isPrivate) { if (e2ee) sealText(v).then((enc) => send({ t: "edit", id: c.id, enc })); }
      else send({ t: "edit", id: c.id, text: v });
    }
    cancelEdit();
  }

  // ---------- jump to present: shown once you've scrolled up into older messages ----------
  let unseen = 0;
  const farFromNow = () => { const log = $("chat-log"); return log.scrollHeight - log.scrollTop - log.clientHeight > 240; };
  function paintJump() {
    const far = farFromNow();
    if (!far) unseen = 0;
    const b = $("jump-now");
    if (b.hidden === !far && b.dataset.n === String(unseen)) return;
    b.hidden = !far;
    b.dataset.n = String(unseen);
    b.classList.toggle("has-new", unseen > 0);
    $("jump-label").textContent = unseen ? `${unseen > 99 ? "99+" : unseen} new message${unseen === 1 ? "" : "s"}` : "you're looking at older messages";
  }
  $("chat-log").addEventListener("scroll", () => requestAnimationFrame(paintJump), { passive: true });
  $("jump-now").addEventListener("click", (e) => {
    e.stopPropagation();
    const log = $("chat-log");
    unseen = 0;
    log.scrollTo({ top: log.scrollHeight, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  });

  function jumpTo(id) {
    const el = document.querySelector(`#chat-log [data-id="${id}"]`);
    if (!el) return toast("that message is gone");
    el.scrollIntoView({ block: "center", behavior: "smooth" });
    el.classList.remove("flash");
    void el.offsetWidth;
    el.classList.add("flash");
  }

  function chatRow(c, byId) {
    const parent = c.replyTo ? byId.get(c.replyTo) : null;
    const pinged = (c.mentions || []).includes(me) || (parent && isMine(parent) && !isMine(c));
    if (c.sys) {
      let d;
      if (c.report) d = reportCard(c);
      else if (c.cmds) d = cmdsCard();
      else {
        d = document.createElement("div");
        d.className = "msg sys" + (pinged ? " pinged" : "");
        const line = document.createElement("div");
        renderMentions(line, c.text);
        d.appendChild(line);
      }
      if (c.only) { d.classList.add("only"); d.appendChild(onlyTag(c.hostsOnly)); }
      return d;
    }
    const row = document.createElement("div");
    row.className = "msg" + (pinged ? " pinged" : "") + (c.deleted ? " gone" : "");
    row.dataset.id = c.id;
    const liveU = users.find((u) => u.id === c.from);
    const pf = avatar(c.name, "chat-pfp", liveU ? liveU.pic : c.pic);
    pf.dataset.uid = c.from;
    pf.addEventListener("click", (e) => openUserFromChat(c, e));
    const body = document.createElement("div");
    body.className = "msg-body";
    const head = document.createElement("div");
    head.className = "msg-head";
    const who = document.createElement("span");
    who.className = "who";
    who.textContent = c.name;
    who.addEventListener("click", (e) => openUserFromChat(c, e));
    head.appendChild(who);
    const f = flagEl(c.flag);
    if (f) head.appendChild(f);
    const time = document.createElement("span");
    time.className = "time";
    time.textContent = new Date(c.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    head.appendChild(time);
    body.appendChild(head);

    if (c.deleted) {
      const t = document.createElement("div");
      t.className = "text deleted";
      t.textContent = "message deleted";
      body.appendChild(t);
      row.append(pf, body);
      return row;
    }

    // actions: react, reply, pin (hosts and mods), delete (yours, or any for hosts and mods)
    const acts = document.createElement("div");
    acts.className = "msg-acts";
    const act = (ic, title, fn, bad) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "icon-btn" + (bad ? " bad" : "");
      b.title = title;
      b.appendChild(icon(ic, 15));
      b.addEventListener("click", (e) => { e.stopPropagation(); row.classList.remove("show-acts"); fn(e); b.blur(); });
      acts.appendChild(b);
    };
    act("smile", "React", (e) => { if (!me) return openTuneIn(); openPicker(e.currentTarget, (em) => sendReact(c.id, em)); });
    act("reply", "Reply", () => startReply(c));
    if (!isMine(c)) act("flag", "Report", () => { if (!me) return openTuneIn(); if (confirmInline("report this message to the hosts?", "report")) send({ t: "reportMsg", id: c.id }); });
    if (amHost || amMod) act("pin", pin && pin.id === c.id ? "Unpin" : "Pin", () => send({ t: "pin", id: pin && pin.id === c.id ? null : c.id }));
    if (isMine(c) && !stickerOf(c.text) && !(c.enc && c.text === "")) act("pencil", "Edit", () => startEdit(c));
    if (isMine(c) || amHost || amMod) act("trash", "Delete", () => send({ t: "del", id: c.id }), true);
    head.appendChild(acts);

    if (c.replyTo) {
      const q = document.createElement("button");
      q.type = "button";
      q.className = "quote";
      const dead = c.replyDel || (parent ? parent.deleted : false);
      q.append(icon("reply", 12));
      if (dead) {
        q.classList.add("dead"); q.disabled = true; q.tabIndex = -1;
        const em = document.createElement("i"); em.textContent = " message deleted"; q.appendChild(em);
      } else {
        let src = parent ? withEmoji(parent.text || "") : c.replySnippet || "";
        if (stickerOf(src)) src = "sticker";
        RC.emojify(q, ` ${parent ? parent.name : c.replyName || "someone"}${src ? ": " + [...src].slice(0, 90).join("") : ""}`);
        q.addEventListener("click", (e) => { e.stopPropagation(); jumpTo(c.replyTo); });
      }
      body.appendChild(q);
    }
    const t = document.createElement("div");
    t.className = "text";
    const stick = !c.deleted && stickerOf(c.text);
    if (c.enc && c.text === "") t.textContent = c.locked ? "sealed. its key hasn't reached you" : e2ee ? "…" : "encrypted message";
    else if (stick) { t.classList.add("sticker-line"); t.appendChild(chatPic(stick)); }
    else {
      const shown = withEmoji(c.text);
      const bare = shown.replace(/\u2063/g, "").trim();
      const one = bare.match(RC.EMOJI_RE);
      if (one && one.length === 1 && one[0] === bare) t.classList.add("jumbo");
      renderRich(t, shown);
      if (c.edited) {
        const ed = document.createElement("span");
        ed.className = "edited";
        ed.textContent = "(edited)";
        ed.title = "edited " + new Date(c.edited).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
        t.appendChild(ed);
      }
    }
    if (editing && editing.id === c.id) { body.appendChild(editing.box); row.classList.add("editing"); }
    else { body.appendChild(t); if (!c.deleted && !stick && c.text) embedCards(c, body); }

    const rx = c.reactions ? Object.entries(c.reactions) : [];
    if (rx.length) {
      const bar = document.createElement("div");
      bar.className = "reacts";
      for (const [em, who2] of rx) {
        const shown = reactShown(em);
        if (!shown) continue;
        const b = document.createElement("button");
        b.type = "button";
        b.className = "react" + (who2.includes(devKey) ? " mine" : "");
        const e1 = document.createElement("span"); e1.className = "emo"; e1.appendChild(RC.emojiImg(shown));
        const n1 = document.createElement("span"); n1.textContent = who2.length;
        b.append(e1, n1);
        b.addEventListener("click", (e) => { e.stopPropagation(); if (!me) return openTuneIn(); sendReact(c.id, em); });
        bar.appendChild(b);
      }
      body.appendChild(bar);
    }
    row.append(pf, body);
    // on touch screens a tap shows a message's buttons; with a mouse, hovering does
    row.addEventListener("click", () => {
      if (!matchMedia("(hover: none)").matches || row.classList.contains("editing")) return;
      for (const o of document.querySelectorAll(".msg.show-acts")) if (o !== row) o.classList.remove("show-acts");
      row.classList.toggle("show-acts");
    });
    return row;
  }

  // ---------- youtube videos and x posts, shown as cards in chat ----------
  // The card is drawn from what the server read when the message was sent, and
  // the thumbnail comes through radiochan, so nobody's page talks to youtube or
  // x until they press play or open the post. The player itself floats over
  // the card, so new messages arriving don't stop it.
  const LINK_NOTE = "links aren't allowed in chat. youtube videos and x posts are fine and show right in chat";
  let embLive = null; // { key, kind, wrap, slot }
  function embedCards(c, body) {
    const found = RC.embedsIn(c.text);
    const yid = c.yt ? c.yt.id : found.yt[0];
    if (yid && (c.yt || isPrivate)) body.appendChild(ytCard(c, c.yt || { id: yid, title: "", author: "" }));
    const xid = c.xp ? c.xp.id : found.xp[0] && found.xp[0].id;
    if (xid && (c.xp || isPrivate)) body.appendChild(xCard(c, c.xp || { id: xid, user: found.xp[0].user, author: "", text: "", date: "" }));
  }
  function cardHead(kind, top, href, titleText) {
    const h = document.createElement("div");
    h.className = "emb-head";
    const src = document.createElement("span");
    src.className = "emb-src";
    if (kind === "yt") src.appendChild(icon("play", 11));
    src.appendChild(document.createTextNode(top));
    h.appendChild(src);
    if (titleText) {
      const a = document.createElement("a");
      a.className = "emb-title"; a.href = href; a.target = "_blank"; a.rel = "noopener noreferrer nofollow";
      a.textContent = titleText;
      a.addEventListener("click", (e) => e.stopPropagation());
      h.appendChild(a);
    }
    return h;
  }
  function ytCard(c, yt) {
    const card = document.createElement("div");
    card.className = "emb emb-yt";
    const href = `https://www.youtube.com/watch?v=${yt.id}`;
    card.appendChild(cardHead("yt", yt.author ? `youtube · ${yt.author}` : "youtube", href, yt.title || (c.yt ? "" : "youtube video")));
    const key = c.id + ":yt";
    const slot = document.createElement("button");
    slot.type = "button";
    slot.className = "emb-slot emb-16x9" + (yt.short ? " emb-tall" : "");
    slot.dataset.key = key;
    slot.setAttribute("aria-label", `play ${yt.title || "video"}`);
    const img = document.createElement("img");
    img.alt = ""; img.loading = "lazy"; img.decoding = "async"; img.draggable = false;
    img.src = `${RC.HTTP}/yt/${yt.id}.jpg`;
    img.addEventListener("load", () => img.classList.add("in"));
    img.addEventListener("error", () => slot.classList.add("no-thumb"));
    const play = document.createElement("span");
    play.className = "emb-play";
    play.innerHTML = '<svg viewBox="0 0 24 24" width="22" height="22"><path d="M8 5.5v13l10.5-6.5z" fill="currentColor"/></svg>';
    slot.append(img, play);
    slot.addEventListener("click", (e) => {
      e.stopPropagation();
      openEmbed(key, "yt", `https://www.youtube-nocookie.com/embed/${yt.id}?autoplay=1&rel=0&playsinline=1&modestbranding=1`, slot);
    });
    card.appendChild(slot);
    const note = document.createElement("div");
    note.className = "emb-note";
    note.textContent = "plays from youtube";
    card.appendChild(note);
    return card;
  }
  function xCard(c, xp) {
    const card = document.createElement("div");
    card.className = "emb emb-x";
    const href = `https://x.com/${xp.user}/status/${xp.id}`;
    card.appendChild(cardHead("x", xp.author ? `${xp.author} · @${xp.user}` : `@${xp.user} on x`, href, ""));
    const key = c.id + ":x";
    if (xp.text) {
      const t = document.createElement("p");
      t.className = "emb-text";
      RC.emojify(t, xp.text);
      card.appendChild(t);
    }
    const foot = document.createElement("div");
    foot.className = "emb-foot";
    if (xp.date) { const d = document.createElement("span"); d.textContent = xp.date; foot.appendChild(d); }
    if (xp.media) { const d = document.createElement("span"); d.textContent = "has media"; foot.appendChild(d); }
    const open = document.createElement("button");
    open.type = "button"; open.className = "emb-open";
    open.textContent = "show post";
    foot.appendChild(open);
    card.appendChild(foot);
    const slot = document.createElement("div");
    slot.className = "emb-slot emb-xslot";
    slot.dataset.key = key;
    slot.hidden = true;
    card.appendChild(slot);
    open.addEventListener("click", (e) => {
      e.stopPropagation();
      if (embLive && embLive.key === key) return closeEmbed();
      slot.hidden = false;
      openEmbed(key, "x", `https://platform.twitter.com/embed/Tweet.html?id=${xp.id}&theme=dark&dnt=true&lang=en`, slot);
    });
    if (embLive && embLive.key === key) { slot.hidden = false; open.textContent = "hide post"; }
    const note = document.createElement("div");
    note.className = "emb-note";
    note.textContent = "opening it loads it from x";
    card.appendChild(note);
    return card;
  }
  function openEmbed(key, kind, src, slot) {
    closeEmbed();
    const wrap = document.createElement("div");
    wrap.className = "emb-float emb-float-" + kind;
    const f = document.createElement("iframe");
    f.src = src;
    f.title = kind === "yt" ? "youtube video" : "x post";
    f.allow = "autoplay; encrypted-media; picture-in-picture; fullscreen";
    f.allowFullscreen = true;
    f.referrerPolicy = "strict-origin-when-cross-origin";
    f.setAttribute("sandbox", "allow-scripts allow-same-origin allow-presentation allow-popups allow-popups-to-escape-sandbox");
    const x = document.createElement("button");
    x.type = "button"; x.className = "emb-close"; x.setAttribute("aria-label", "close");
    x.appendChild(icon("x", 13));
    x.addEventListener("click", (e) => { e.stopPropagation(); closeEmbed(); });
    wrap.append(f, x);
    $("chat-log").appendChild(wrap);
    embLive = { key, kind, wrap, h: kind === "x" ? 260 : 0 };
    queueChatRender();
  }
  function closeEmbed() {
    if (!embLive) return;
    embLive.wrap.remove();
    embLive = null;
    queueChatRender();
  }
  function placeEmbed() {
    if (!embLive) return;
    const log = $("chat-log");
    const slot = log.querySelector(`.emb-slot[data-key="${CSS.escape(embLive.key)}"]`);
    if (!slot) { embLive.wrap.remove(); embLive = null; return; }
    slot.classList.add("live");
    if (embLive.kind === "x") { slot.hidden = false; slot.style.height = embLive.h + "px"; const b = slot.parentElement.querySelector(".emb-open"); if (b) b.textContent = "hide post"; }
    const lr = log.getBoundingClientRect(), sr = slot.getBoundingClientRect();
    const st = embLive.wrap.style;
    st.top = (sr.top - lr.top + log.scrollTop) + "px";
    st.left = (sr.left - lr.left + log.scrollLeft) + "px";
    st.width = sr.width + "px";
    st.height = sr.height + "px";
  }
  setInterval(() => { if (embLive) placeEmbed(); }, 400);
  addEventListener("resize", () => { if (embLive) placeEmbed(); });
  // x tells the page how tall the post is
  addEventListener("message", (e) => {
    if (e.origin !== "https://platform.twitter.com" || !embLive || embLive.kind !== "x") return;
    let d = e.data;
    try { if (typeof d === "string") d = JSON.parse(d); } catch { return; }
    const p = d && d["twttr.embed"];
    if (!p || p.method !== "twttr.private.resize" || !Array.isArray(p.params) || !p.params[0]) return;
    const h = Math.round(Number(p.params[0].height));
    if (h > 50 && h < 2000 && h !== embLive.h) { embLive.h = h; placeEmbed(); }
  });

  // **bold**, *italic* or _italic_, __underline__, ~~strike~~, plus @mentions.
  const MD = [
    [/\*\*([^\n]+?)\*\*/, "b"], [/__([^\n]+?)__/, "u"], [/~~([^\n]+?)~~/, "s"],
    [/\*([^\s*][^\n*]*?)\*/, "i"], [/(?<![A-Za-z0-9])_([^\s_][^\n_]*?)_(?![A-Za-z0-9])/, "i"],
  ];
  function renderRich(el, text, depth = 0) {
    if (depth === 0 && RC.LINK_RE.test(text)) {
      RC.LINK_RE.lastIndex = 0;
      let last = 0;
      for (const m of text.matchAll(RC.LINK_RE)) {
        if (m.index > last) renderRich(el, text.slice(last, m.index), 1);
        const a = document.createElement("a");
        a.className = "chat-link";
        a.href = m[1] ? `https://www.youtube.com/watch?v=${m[1]}` : `https://x.com/${m[2]}/status/${m[3]}`;
        a.target = "_blank"; a.rel = "noopener noreferrer nofollow";
        a.textContent = m[0];
        a.addEventListener("click", (e) => e.stopPropagation());
        el.appendChild(a);
        last = m.index + m[0].length;
      }
      if (last < text.length) renderRich(el, text.slice(last), 1);
      return;
    }
    RC.LINK_RE.lastIndex = 0;
    let best = null, tag = "";
    if (depth < 4) for (const [re, tg] of MD) {
      const m = re.exec(text);
      if (m && (!best || m.index < best.index)) { best = m; tag = tg; }
    }
    if (!best) return renderMentions(el, text);
    if (best.index) renderMentions(el, text.slice(0, best.index));
    const n = document.createElement(tag);
    renderRich(n, best[1], depth + 1);
    el.appendChild(n);
    const rest = text.slice(best.index + best[0].length);
    if (rest) renderRich(el, rest, depth);
  }

  // Highlight "@Name" (anyone in the room or in chat) and "@host".
  function renderMentions(el, text) {
    const re = mentionRe().re;
    re.lastIndex = 0;
    let last = 0;
    for (const m of text.matchAll(re)) {
      if (m.index > last) RC.emojify(el, text.slice(last, m.index));
      const s = document.createElement("span");
      s.className = "mention";
      s.textContent = m[0];
      el.appendChild(s);
      last = m.index + m[0].length;
    }
    if (last < text.length) RC.emojify(el, text.slice(last));
  }

  // ---------- pictures: one library for profile pictures and stickers ----------
  const stickerOf = (text) => { const m = /^\[sticker:([a-z0-9-]{1,60})\]$/.exec(text || ""); return m && (PIC_NAMES.has(m[1]) || RC.isOv(m[1])) ? m[1] : ""; };
  // Pictures in chat keep their own shape, inside a box. The shape is
  // remembered, so a picture drawn again (the log redraws) is sized at once.
  var stickerAR = new Map(); // var: the log can be drawn before this line runs
  function sizeSticker(im, ar) {
    const w = Math.round(Math.min(240, 220 * ar));
    im.style.width = w + "px"; im.style.aspectRatio = String(ar);
  }
  function stickerImg(name) {
    const im = document.createElement("img");
    im.className = "sticker"; im.alt = RC.isOv(name) ? "sticker" : name.replace(/-\d+$/, "").replace(/-/g, " "); im.title = im.alt; im.draggable = false; im.loading = "lazy";
    im.dataset.n = name;
    const ar = stickerAR && stickerAR.get(name);
    if (ar) { sizeSticker(im, ar); im.classList.add("sized"); }
    im.addEventListener("load", () => {
      if (!im.naturalWidth || !im.naturalHeight || im.classList.contains("sized")) return;
      const a = Math.min(3, Math.max(1 / 3, im.naturalWidth / im.naturalHeight));
      if (stickerAR) stickerAR.set(name, a);
      const log = im.closest(".chat-log");
      const near = log && log.scrollHeight - log.scrollTop - log.clientHeight < 260;
      sizeSticker(im, a); im.classList.add("sized");
      if (near) log.scrollTop = log.scrollHeight;
    });
    im.src = RC.picUrl(name);
    return im;
  }
  // ---------- a picture in chat, opened large: zoom with the wheel, a pinch or
  // a double tap, drag to look around; a tap outside or escape closes it ----------
  function openLightbox(name, alt) {
    const lb = document.createElement("div");
    lb.className = "lightbox"; lb.setAttribute("role", "dialog"); lb.setAttribute("aria-label", "picture");
    const im = document.createElement("img");
    im.className = "lb-img"; im.alt = alt || "picture"; im.draggable = false;
    let triedSmall = false;
    im.addEventListener("error", () => { if (!triedSmall) { triedSmall = true; im.src = RC.picUrl(name); } });
    im.src = RC.picUrl(name, true);
    const x = document.createElement("button");
    x.type = "button"; x.className = "icon-btn lb-x"; x.setAttribute("aria-label", "Close"); x.appendChild(icon("x", 18).firstChild);
    const hint = document.createElement("div"); hint.className = "lb-hint";
    hint.textContent = matchMedia("(hover: hover)").matches ? "scroll to zoom, drag to move" : "pinch to zoom, drag to move";
    lb.append(im, x, hint);
    document.body.appendChild(lb);
    requestAnimationFrame(() => lb.classList.add("show"));
    let s = 1, tx = 0, ty = 0, moved = false;
    const pts = new Map();
    let pinch = null, drag = null;
    const clampPan = () => {
      const w = im.offsetWidth * s, h = im.offsetHeight * s;
      const mx = Math.max(0, (w - innerWidth) / 2 + 40), my = Math.max(0, (h - innerHeight) / 2 + 40);
      tx = Math.max(-mx, Math.min(mx, tx)); ty = Math.max(-my, Math.min(my, ty));
      if (s <= 1.001) { tx = 0; ty = 0; }
    };
    const paint = (smooth) => { clampPan(); im.classList.toggle("live", !smooth); im.style.transform = `translate(${tx}px, ${ty}px) scale(${s})`; lb.classList.toggle("zoomed", s > 1.01); };
    // zoom by k around a point on screen, keeping that point under the pointer
    const zoomAt = (k, cx, cy, smooth) => {
      const ns = Math.max(1, Math.min(8, s * k));
      const px = cx - innerWidth / 2, py = cy - innerHeight / 2;
      tx = px - (px - tx) * (ns / s); ty = py - (py - ty) * (ns / s); s = ns;
      paint(smooth);
    };
    lb.addEventListener("wheel", (e) => { e.preventDefault(); zoomAt(Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0018)), e.clientX, e.clientY); }, { passive: false });
    lb.addEventListener("dblclick", (e) => { if (e.target !== im) return; if (s > 1.01) { s = 1; paint(true); } else zoomAt(2.5, e.clientX, e.clientY, true); });
    lb.addEventListener("pointerdown", (e) => {
      if (e.target === x) return;
      pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
      lb.setPointerCapture(e.pointerId);
      moved = false;
      if (pts.size === 2) {
        const [a, b] = [...pts.values()];
        pinch = { d: Math.hypot(a.x - b.x, a.y - b.y) || 1, s, mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2, tx, ty };
        drag = null;
      } else if (pts.size === 1) drag = { x: e.clientX, y: e.clientY, tx, ty };
    });
    lb.addEventListener("pointermove", (e) => {
      if (!pts.has(e.pointerId)) return;
      pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pinch && pts.size >= 2) {
        const [a, b] = [...pts.values()];
        const d = Math.hypot(a.x - b.x, a.y - b.y) || 1;
        const ns = Math.max(1, Math.min(8, pinch.s * (d / pinch.d)));
        const px = pinch.mx - innerWidth / 2, py = pinch.my - innerHeight / 2;
        const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
        tx = px - (px - pinch.tx) * (ns / pinch.s) + (mx - pinch.mx);
        ty = py - (py - pinch.ty) * (ns / pinch.s) + (my - pinch.my);
        s = ns; moved = true; paint();
      } else if (drag) {
        const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
        if (Math.abs(dx) + Math.abs(dy) > 4) moved = true;
        if (s > 1.01) { tx = drag.tx + dx; ty = drag.ty + dy; paint(); }
      }
    });
    const up = (e) => {
      pts.delete(e.pointerId);
      if (pts.size < 2) pinch = null;
      if (pts.size === 1) { const [p] = [...pts.values()]; drag = { x: p.x, y: p.y, tx, ty }; } else drag = null;
    };
    lb.addEventListener("pointerup", up); lb.addEventListener("pointercancel", up);
    // a tap anywhere but the picture closes it (a drag doesn't)
    lb.addEventListener("click", (e) => { if (moved) return; if (e.target === im && s <= 1.01) return; if (e.target !== im) close(); });
    x.addEventListener("click", (e) => { e.stopPropagation(); close(); });
    const key = (e) => { if (e.key === "Escape") { e.stopPropagation(); close(); } };
    document.addEventListener("keydown", key, true);
    function close() {
      document.removeEventListener("keydown", key, true);
      lb.classList.remove("show"); lb.classList.add("out");
      setTimeout(() => lb.remove(), 220);
    }
    x.focus({ preventScroll: true });
  }
  function chatPic(name) {
    const im = stickerImg(name);
    im.classList.add("zoomable");
    im.addEventListener("click", (e) => { e.stopPropagation(); openLightbox(name, im.alt); });
    return im;
  }
  // a searchable grid of the library; it only draws what you scroll to
  // Online search (Openverse: openly licensed pictures, mature results left
  // out). The search goes straight from this browser; pictures other people
  // see are relayed by the room server.
  const OV_BLOCK = /\b(porn\w*|nud(e|es|ity)|naked|sex\w*|xxx|hentai|nsfw|boob\w*|tits?|penis|vagina|genital\w*|erotic\w*|fetish\w*|gore|corpse|beheading|lingerie|topless|bikini|nazi|swastika|hitler)\b/i;
  const ovCache = new Map();
  async function ovSearch(q, page = 1) {
    q = q.trim().toLowerCase().slice(0, 60);
    if (q.length < 2 || OV_BLOCK.test(q)) return { list: [], more: false };
    const key = q + "|" + page;
    if (ovCache.has(key)) return ovCache.get(key);
    try { const kept = JSON.parse(sessionStorage.getItem("rc_ov2|" + key) || "null"); if (kept && Array.isArray(kept.list)) { ovCache.set(key, kept); return kept; } } catch {}
    const r = await fetch(`https://api.openverse.org/v1/images/?q=${encodeURIComponent(q)}&page_size=20&page=${page}&mature=false`, { headers: { Accept: "application/json" }, referrerPolicy: "no-referrer", credentials: "omit" });
    if (r.status === 429) throw new Error("busy");
    if (!r.ok) throw new Error("failed");
    const j = await r.json();
    const list = (j.results || []).filter((x) => x && !x.mature && x.provider !== "wikimedia" && /^[0-9a-f-]{36}$/.test(x.id) && !OV_BLOCK.test(`${x.title || ""} ${(x.tags || []).map((t) => t.name).join(" ")}`))
      .map((x) => ({ n: "ov-" + x.id, title: `${x.title || "picture"}${x.creator ? " by " + x.creator : ""}`, a: x.width > 0 && x.height > 0 ? Math.round((x.width / x.height) * 100) / 100 : 1 }));
    const out = { list, more: page < Math.min(j.page_count || 1, 10) };
    ovCache.set(key, out);
    try { sessionStorage.setItem("rc_ov2|" + key, JSON.stringify(out)); } catch {}
    return out;
  }
  // The picture picker: a search of the web's openly licensed pictures, with a
  // few starter subjects. Used for profile pictures, stickers and custom themes.
  // each starter subject wears a small picture from the site's own library
  const IDEA_PIC = {
    cats: "photos/cat-5", dogs: "photos/dog-3", birds: "photos/owl-3", flowers: "photos/flower-3", food: "photos/pizza-5",
    cars: "photos/car-1", ocean: "photos/whale-3", music: "photos/guitar-1", art: "photos/sculpture-1", coffee: "photos/coffee-2",
    "city night": "themes/nyc-s", "red curtain": "themes/curtain-s", ruins: "themes/rome-s", forest: "photos/tree-4", sea: "photos/dolphin-2",
    desert: "photos/camel-3", lighthouse: "photos/lighthouse-1", skyline: "photos/skyscraper-3", castle: "photos/castle-3",
  };
  const PIC_IDEAS = ["cats", "dogs", "birds", "flowers", "food", "cars", "ocean", "music", "art", "coffee"];
  const THEME_IDEAS = ["city night", "red curtain", "ruins", "forest", "sea", "desert", "lighthouse", "skyline", "castle"];
  // searches you typed come back first, so the row of subjects is yours
  const picRecent = (kind) => { try { return JSON.parse(localStorage.getItem("rc_pic_recent_" + kind) || "[]").filter((x) => typeof x === "string").slice(0, 4); } catch { return []; } };
  function picRemember(kind, q) {
    q = q.trim().toLowerCase().slice(0, 40);
    if (q.length < 2 || OV_BLOCK.test(q)) return;
    try { localStorage.setItem("rc_pic_recent_" + kind, JSON.stringify([q, ...picRecent(kind).filter((x) => x !== q)].slice(0, 4))); } catch {}
  }
  // one tile: a soft shimmer until the picture has arrived, then it fades in.
  // Pictures are resized on first request, so a slow or failed one gets one
  // more try before its tile quietly folds away.
  function picTile(x, i) {
    const b = document.createElement("button");
    b.type = "button"; b.className = "pic web loading"; b.dataset.n = x.n; b.title = x.title;
    b.style.setProperty("--ar", String(Math.min(1.8, Math.max(0.62, x.a || 1))));
    b.style.animationDelay = (i % 8) * 34 + "ms";
    const im = document.createElement("img");
    im.alt = x.title; im.draggable = false; im.decoding = "async";
    if (i < 10) im.fetchPriority = "high"; else im.loading = "lazy";
    let tries = 0;
    im.addEventListener("load", () => { b.classList.remove("loading"); b.classList.add("ready"); });
    im.addEventListener("error", () => {
      if (++tries < 2) return void setTimeout(() => { im.src = RC.picUrl(x.n) + "?r=" + tries; }, 1200);
      b.classList.add("gone");
      setTimeout(() => b.remove(), 260);
    });
    im.src = RC.picUrl(x.n);
    b.appendChild(im);
    return b;
  }
  function picPanel(onPick, opts = {}) {
    const wrap = document.createElement("div"); wrap.className = "pic-panel";
    const search = document.createElement("input");
    search.type = "search"; search.placeholder = opts.onlineOnly ? "search for a background" : "search pictures"; search.autocomplete = "off"; search.setAttribute("aria-label", "Search pictures");
    const tabs = document.createElement("div"); tabs.className = "pic-tabs";
    const grid = document.createElement("div"); grid.className = "pic-grid flow";
    // pictures keep their own shape and fall into whichever column is
    // shortest, so the wall stays even and nothing moves once it's placed
    const colsEl = document.createElement("div"); colsEl.className = "pic-cols";
    grid.appendChild(colsEl);
    let cols = [], heights = [], placed = [];
    const colTarget = opts.onlineOnly ? 150 : 112;
    const wantCols = () => Math.max(2, Math.min(5, Math.round((grid.clientWidth || 320) / colTarget)));
    function makeCols(n) {
      colsEl.textContent = ""; cols = []; heights = [];
      for (let i = 0; i < n; i++) { const c = document.createElement("div"); c.className = "pic-col"; colsEl.appendChild(c); cols.push(c); heights.push(0); }
    }
    function place(el, ar) {
      if (!cols.length) makeCols(wantCols());
      let k = 0;
      for (let i = 1; i < cols.length; i++) if (heights[i] < heights[k] - 0.01) k = i;
      heights[k] += 1 / ar;
      cols[k].appendChild(el);
    }
    new ResizeObserver(() => {
      const n = wantCols();
      if (!cols.length || n === cols.length) return;
      makeCols(n);
      placed = placed.filter((p) => p.el.isConnected || p.el.parentNode);
      for (const p of placed) place(p.el, p.ar);
    }).observe(grid);
    const by = document.createElement("div"); by.className = "pic-by"; by.textContent = "pictures via openverse";
    wrap.append(search, tabs, grid, by);
    const kind = opts.onlineOnly ? "theme" : "pic";
    const ideas = opts.onlineOnly ? THEME_IDEAS : PIC_IDEAS;
    let q = "", page = 0, more = false, busy = false, seq = 0, timer = 0, typedQ = false;
    const note = (text) => { const e = document.createElement("div"); e.className = "pic-empty"; e.textContent = text; grid.appendChild(e); return e; };
    const SKEL_AR = [1, 0.75, 1.33, 0.8, 1.5, 1, 0.7, 1.2];
    const skeletons = (n) => {
      const out = [], h0 = heights.slice();
      for (let i = 0; i < n; i++) {
        const d = document.createElement("div"); d.className = "pic skel";
        const ar = SKEL_AR[i % SKEL_AR.length];
        d.style.setProperty("--ar", String(ar)); d.style.animationDelay = (i % 6) * 60 + "ms";
        place(d, ar); out.push(d);
      }
      return { remove: () => { out.forEach((d) => d.remove()); if (heights.length === h0.length) heights = h0; } };
    };
    async function load() {
      if (busy || !more) return;
      busy = true;
      const mine = seq, wait = skeletons(page === 0 ? 12 : 6);
      let res = null, err = "";
      try { res = await ovSearch(q, page + 1); } catch (e) { err = e.message === "busy" ? "too many searches, try again in a minute" : "picture search isn't reachable right now"; }
      busy = false;
      if (mine !== seq) return;
      if (wait) wait.remove();
      if (err) { more = false; return void note(err); }
      page++; more = res.more;
      if (!res.list.length && page === 1) return void note("nothing matches that");
      const base = placed.length;
      res.list.forEach((x, i) => {
        const el = picTile(x, base + i), ar = Math.min(1.8, Math.max(0.62, x.a || 1));
        placed.push({ el, ar });
        place(el, ar);
      });
      // fetch the next page's list ahead, so scrolling down never waits on it
      if (more) ovSearch(q, page + 1).catch(() => {});
      // a short first page still fills the box
      if (more && grid.scrollHeight <= grid.clientHeight + 40) load();
    }
    function run(text, typed) {
      clearTimeout(timer);
      q = (text.trim() || picRecent(kind)[0] || ideas[0]).toLowerCase();
      typedQ = !!(typed && text.trim());
      seq++; page = 0; more = true; busy = false;
      for (const e of grid.querySelectorAll(".pic-empty")) e.remove();
      placed = []; makeCols(wantCols()); grid.scrollTop = 0;
      for (const t of tabs.children) t.classList.toggle("active", t.dataset.q === q);
      if (OV_BLOCK.test(q)) { more = false; return void note("nothing matches that"); }
      load();
    }
    function drawTabs() {
      tabs.textContent = "";
      const recent = picRecent(kind);
      for (const name of [...recent, ...ideas.filter((x) => !recent.includes(x))]) {
        const t = document.createElement("button");
        t.type = "button"; t.className = "pic-tab" + (recent.includes(name) ? " recent" : ""); t.dataset.q = name;
        const th = document.createElement("span"); th.className = "pic-tab-th";
        if (IDEA_PIC[name] && !recent.includes(name)) { const im = document.createElement("img"); im.src = `/assets/${IDEA_PIC[name]}.webp`; im.alt = ""; im.decoding = "async"; im.draggable = false; th.appendChild(im); }
        else th.appendChild(icon("search", 12));
        const lb = document.createElement("span"); lb.textContent = name;
        t.append(th, lb);
        t.addEventListener("click", () => { search.value = ""; run(name); t.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "smooth" }); });
        tabs.appendChild(t);
      }
    }
    drawTabs();
    search.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(() => run(search.value, true), 450); });
    search.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); const f = grid.querySelector(".pic.web.ready") || grid.querySelector(".pic.web"); if (f && search.value.trim().toLowerCase() === q) f.click(); else run(search.value, true); } });
    grid.addEventListener("scroll", () => { if (grid.scrollTop + grid.clientHeight > grid.scrollHeight - 160) load(); });
    grid.addEventListener("click", (e) => { const b = e.target.closest(".pic.web"); if (!b) return; if (typedQ) { picRemember(kind, q); typedQ = false; } onPick(b.dataset.n); });
    let started = false;
    wrap.reset = () => { if (started && !search.value) return; started = true; search.value = ""; drawTabs(); run(""); };
    wrap.search = search;
    return wrap;
  }
  // stickers: the same pictures, sent large in chat
  const stickerPop = document.createElement("div");
  stickerPop.className = "sticker-pop"; stickerPop.hidden = true;
  document.body.appendChild(stickerPop);
  let stickerPanel = null, stickerAnchor = null;
  function closeStickers() { stickerPop.hidden = true; stickerAnchor = null; }
  function sendSticker(name) {
    closeStickers();
    if (!me) return openTuneIn();
    const v = `[sticker:${name}]`;
    const rid = replyTo ? replyTo.id : undefined;
    if (isPrivate) { if (e2ee) sealText(v).then((enc) => send({ t: "chat", enc, replyTo: rid })); }
    else send({ t: "chat", text: v, replyTo: rid });
    cancelReply();
  }
  // the list of pictures is fetched as soon as a pointer heads for the button
  $("sticker-btn").addEventListener("pointerenter", () => { ovSearch(picRecent("pic")[0] || PIC_IDEAS[0]).catch(() => {}); }, { once: true });
  $("sticker-btn").addEventListener("click", (e) => {
    e.stopPropagation();
    if (!stickerPop.hidden) return closeStickers();
    if (!stickerPanel) { stickerPanel = picPanel(sendSticker); stickerPop.appendChild(stickerPanel); }
    stickerPanel.reset();
    closePicker();
    stickerPop.hidden = false;
    stickerAnchor = e.currentTarget;
    placePop(stickerPop, stickerAnchor, 430);
    if (matchMedia("(hover: hover)").matches) stickerPanel.search.focus();
  });
  stickerPop.addEventListener("click", (e) => e.stopPropagation());
  document.addEventListener("click", closeStickers);
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeStickers(); });

  // ---------- pictures lean away from the pointer ----------
  let tiltEl = null;
  // the lean is set on the picture's wrapper, so the speaking ring around it
  // leans and slides with the picture instead of staying behind
  function untilt() {
    if (!tiltEl) return;
    for (const x of [tiltEl, tiltEl.parentElement]) { if (!x) continue; x.classList.remove("tilting"); for (const k of ["--rx", "--ry", "--tx", "--ty"]) x.style.removeProperty(k); }
    tiltEl = null;
  }
  if (matchMedia("(hover: hover)").matches && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
    document.addEventListener("pointermove", (e) => {
      const p = e.target.closest && e.target.closest(".person .pfp");
      if (p !== tiltEl) untilt();
      if (!p) return;
      tiltEl = p;
      const r = p.getBoundingClientRect();
      const dx = Math.max(-1, Math.min(1, (e.clientX - (r.left + r.width / 2)) / (r.width / 2)));
      const dy = Math.max(-1, Math.min(1, (e.clientY - (r.top + r.height / 2)) / (r.height / 2)));
      const w = p.parentElement && p.parentElement.classList.contains("pfp-wrap") ? p.parentElement : p;
      p.classList.add("tilting"); w.classList.add("tilting");
      // the side under the pointer sinks back and the picture slides a touch the other way
      w.style.setProperty("--ry", (dx * 20).toFixed(1) + "deg");
      w.style.setProperty("--rx", (-dy * 20).toFixed(1) + "deg");
      w.style.setProperty("--tx", (-dx * 3).toFixed(1) + "px");
      w.style.setProperty("--ty", (-dy * 3).toFixed(1) + "px");
    }, { passive: true });
    document.addEventListener("pointerleave", untilt);
  }

  // ---------- pinned message ----------
  // One line by default; tap to open the whole thing, tap again to fold it.
  let pinOpen = false;
  function renderPin() {
    const bar = $("pin-bar");
    bar.hidden = !pin;
    if (!pin) return;
    bar.classList.toggle("open", pinOpen);
    const txt = $("pin-text");
    txt.textContent = "";
    const pu = users.find((u) => u.id === pin.from);
    const old = bar.querySelector(".pfp"); if (old) old.remove();
    const ppf = avatar(pin.name, "chat-pfp pin-pfp", pu ? pu.pic : pin.pic);
    if (pin.from) ppf.dataset.uid = pin.from;
    txt.before(ppf);
    const who = document.createElement("div");
    who.className = "pin-who";
    const b = document.createElement("b"); b.textContent = pin.name; who.appendChild(b);
    const f = flagEl(pin.flag); if (f) who.appendChild(f);
    const tag = document.createElement("span"); tag.className = "pin-tag"; tag.append(icon("pin", 11), document.createTextNode(" pinned"));
    who.appendChild(tag);
    txt.appendChild(who);
    const span = document.createElement("div");
    span.className = "pin-body";
    if (pin.enc && !pin.text) span.textContent = pin.locked ? "sealed. its key hasn't reached you" : e2ee ? "…" : "encrypted message";
    else if (stickerOf(pin.text)) { const im = stickerImg(stickerOf(pin.text)); im.classList.add("small"); span.appendChild(im); }
    else renderRich(span, withEmoji(pin.text || ""));
    txt.appendChild(span);
    $("pin-x").hidden = !(amHost || amMod);
  }
  async function setPin(p) {
    pin = p;
    pinOpen = false;
    if (pin && pin.enc && e2ee) {
      const r = await openEnc(pin.enc, pin.from);
      if (p !== pin) return;
      pin.locked = r.missing != null;
      pin.text = pin.locked ? "" : r.text;
      // the pin is for everyone: ask whoever holds its key
      if (pin.locked && r.missing && e2ee.keys) { const enc = pin.enc; setTimeout(() => { if (pin && pin.locked && pin.enc === enc) e2ee.keys.needChat(r.missing); }, 1200); }
    }
    queueChatRender();
  }
  $("pin-bar").addEventListener("click", () => { pinOpen = !pinOpen; renderPin(); });
  $("pin-x").addEventListener("click", (e) => { e.stopPropagation(); send({ t: "pin", id: null }); });

  // ---------- emoji picker ----------
  let pickCb = null, pickAnchor = null;
  // the full list is drawn once and kept; only a search redraws it. Two tabs,
  // like emotes: the regular emoji, and the animated ones on their own. A
  // search looks through both and says which is which.
  let pickerDrawn = null, pickTab = "still";
  function emoBtn(em, names, anim) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "emo" + (anim ? " is-anim" : "");
    b.appendChild(RC.emojiImg(em, anim ? { anim: true } : { still: true }));
    b.title = ":" + names.split(" ")[0] + ":" + (anim ? " (animated)" : "");
    b.dataset.e = anim ? em + RC.ANIM_MARK : em;
    return b;
  }
  function emoHead(grid, text) { const h = document.createElement("div"); h.className = "emoji-cat"; h.textContent = text; grid.appendChild(h); }
  function buildPicker(q) {
    const grid = $("emoji-grid");
    if (!extrasReady) { grid.textContent = ""; pickerDrawn = null; whenExtras(() => { if (!$("emoji-pop").hidden) buildPicker($("emoji-search").value); }); return; }
    if (pickerDrawn === pickTab + "|" + q) return;
    pickerDrawn = pickTab + "|" + q;
    grid.textContent = "";
    const ql = q.trim().toLowerCase().replace(/:/g, "");
    for (const t of $("emoji-tabs").children) { const on = !ql && t.dataset.t === pickTab; t.classList.toggle("on", on); t.setAttribute("aria-selected", on ? "true" : "false"); }
    $("emoji-pop").classList.toggle("searching", !!ql);
    const hit = (names, words, cat) => (ql ? (names.includes(ql) || words.includes(ql)) && !(cat < 0 && !names.includes(ql)) : cat >= 0);
    let shown = 0;
    if (ql || pickTab === "anim") {
      let head = false;
      for (const [em, names, words, cat] of EMO.list) {
        if (!hit(names, words, cat) || !RC.animOk(em)) continue;
        if (!head) { emoHead(grid, "animated"); head = true; }
        grid.appendChild(emoBtn(em, names, true));
        if (++shown >= 240) break;
      }
    }
    if (ql || pickTab === "still") {
      let lastCat = -1, head = false;
      for (const [em, names, words, cat] of EMO.list) {
        if (!hit(names, words, cat)) continue;
        if (ql) { if (!head) { emoHead(grid, "emoji"); head = true; } }
        else if (cat !== lastCat) { lastCat = cat; emoHead(grid, EMO.cats[cat]); }
        grid.appendChild(emoBtn(em, names, false));
        if (++shown >= (ql ? 480 : 2000)) break;
      }
    }
    if (!shown) { const n = document.createElement("div"); n.className = "emoji-cat"; n.textContent = "nothing matches"; grid.appendChild(n); }
  }
  $("emoji-tabs").addEventListener("click", (e) => {
    const t = e.target.closest("button[data-t]");
    if (!t) return;
    pickTab = t.dataset.t;
    $("emoji-search").value = "";
    buildPicker("");
    $("emoji-grid").scrollTop = 0;
  });
  function openPicker(anchor, cb) {
    const pop = $("emoji-pop");
    pickCb = cb;
    $("emoji-search").value = "";
    buildPicker("");
    $("emoji-grid").scrollTop = 0;
    pop.hidden = false;
    document.body.classList.add("emoji-open");
    pickAnchor = anchor;
    placePicker();
    if (matchMedia("(hover: hover)").matches) $("emoji-search").focus();
  }
  // Both pickers (emoji and stickers) are placed the same way. On a phone they
  // sit right above the chat box (or along the bottom when opened elsewhere);
  // on a computer next to what opened them, above it when there's room, and
  // they shrink to the space there is instead of running over anything.
  function placePop(pop, anchor, want) {
    if (!pop || pop.hidden || !anchor) return;
    const box = anchor.closest && anchor.closest(".chat-box");
    const vv = window.visualViewport;
    const vTop = vv ? vv.offsetTop : 0, vBot = vv ? vv.offsetTop + vv.height : innerHeight;
    pop.style.bottom = pop.style.height = pop.style.left = pop.style.top = "";
    if (matchMedia("(max-width: 720px)").matches) {
      if (box) {
        const top = box.getBoundingClientRect().top;
        pop.style.bottom = Math.max(8, innerHeight - top + 8) + "px";
        pop.style.height = Math.max(150, Math.min(want, (vBot - vTop) * 0.52, top - vTop - 16)) + "px";
      } else pop.style.height = Math.max(150, Math.min(want, (vBot - vTop) * 0.52)) + "px";
      return;
    }
    const r = (anchor.isConnected && anchor.offsetParent ? anchor : box || anchor).getBoundingClientRect();
    const w = pop.offsetWidth;
    const above = r.top - vTop - 16, below = vBot - r.bottom - 16;
    const up = above >= Math.min(want, 280) || above >= below;
    const h = Math.max(160, Math.min(want, up ? above : below));
    pop.style.height = h + "px";
    pop.style.left = Math.max(8, Math.min(r.right - w, innerWidth - w - 8)) + "px";
    pop.style.top = (up ? Math.max(vTop + 8, r.top - h - 8) : Math.min(r.bottom + 8, vBot - h - 8)) + "px";
  }
  function placePicker() {
    placePop($("emoji-pop"), pickAnchor, 380);
    try { placePop(stickerPop, stickerAnchor, 430); } catch {} // not set up yet during start-up
  }
  function closePicker() { $("emoji-pop").hidden = true; document.body.classList.remove("emoji-open"); pickCb = null; pickAnchor = null; }
  $("emoji-grid").addEventListener("click", (e) => {
    const b = e.target.closest("button.emo");
    if (!b || !pickCb) return;
    const cb = pickCb;
    const keep = cb.keepOpen;
    cb(b.dataset.e);
    if (!keep) closePicker();
  });
  $("emoji-search").addEventListener("input", (e) => buildPicker(e.target.value));
  // the animated ones come to life under the pointer
  // the regular emoji stay still; the animated tab already plays
  $("emoji-pop").addEventListener("click", (e) => e.stopPropagation());
  document.addEventListener("click", () => { if (!$("emoji-pop").hidden) closePicker(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") closePicker(); });
  $("emoji-btn").addEventListener("click", (e) => {
    e.stopPropagation();
    if (!$("emoji-pop").hidden) return closePicker();
    const cb = (em) => {
      const inp = $("chat-input");
      const a = inp.selectionStart ?? inp.value.length, b = inp.selectionEnd ?? a;
      if (inp.value.length + em.length > CHAT_MAX) return;
      inp.value = inp.value.slice(0, a) + em + inp.value.slice(b);
      inp.setSelectionRange(a + em.length, a + em.length);
      paintCount(); growInput();
      // the picker closes once you pick; you're back in the box, ready to type on
      inp.focus({ preventScroll: true });
      inp.setSelectionRange(a + em.length, a + em.length);
    };
    openPicker(e.currentTarget, cb);
  });

  // ---------- emoji drifting up behind the stage ----------
  // A small visual echo of chat. Each one is a little body that keeps moving:
  // it glides at a steady speed and bounces off the edges of the room and off
  // the pictures and buttons in it. Hard limits (per person and overall) keep
  // it from flooding the screen.
  const FLOAT_MAX = 8;
  const floatBy = new Map();
  let floats = [], floatBudget = [], floatRaf = 0, floatLast = 0, floatWalls = [], floatWallsAt = 0;
  const rnd = (a, b) => a + Math.random() * (b - a);
  function floatObstacles(layer) {
    const L = layer.getBoundingClientRect();
    const out = [];
    for (const el of document.querySelectorAll("#stage .pfp, #hands .pfp, #audience .pfp, .controls .btn.dock .ico")) {
      const r = el.getBoundingClientRect();
      if (!r.width) continue;
      out.push({ el, x: r.left - L.left + r.width / 2, y: r.top - L.top + r.height / 2, r: r.width / 2 });
    }
    return out;
  }
  // whatever an emoji bumps into lights up white for a moment
  function flashEl(el) {
    el.classList.remove("emo-hit"); void el.offsetWidth; el.classList.add("emo-hit");
    setTimeout(() => el.classList.remove("emo-hit"), 420);
  }
  function flashWall(layer, x, y, vertical) {
    const d = document.createElement("i");
    d.className = "wall-flash" + (vertical ? " v" : "");
    d.style.left = x + "px"; d.style.top = y + "px";
    layer.appendChild(d);
    setTimeout(() => d.remove(), 450);
  }
  function floatStep(now) {
    const layer = $("float-layer");
    const dt = Math.min(0.05, (now - floatLast) / 1000 || 0.016);
    floatLast = now;
    const W = layer.clientWidth, H = layer.clientHeight;
    if (now - floatWallsAt > 400) { floatWalls = floatObstacles(layer); floatWallsAt = now; }
    for (const f of floats) {
      f.age += dt;
      f.x += f.vx * dt; f.y += f.vy * dt; f.rot += f.spin * dt;
      const R = f.size / 2;
      const hit = (nx, ny) => {
        // reflect off a surface with normal (nx, ny); the spin picks up from the glancing speed
        const d = f.vx * nx + f.vy * ny;
        if (d >= 0) return;
        f.vx -= 2 * d * nx; f.vy -= 2 * d * ny;
        f.spin = (f.vx * -ny + f.vy * nx) * 1.6 + rnd(-40, 40);
        f.squash = 1;
      };
      if (f.x < R) { f.x = R; hit(1, 0); flashWall(layer, 0, f.y, true); }
      if (f.x > W - R) { f.x = W - R; hit(-1, 0); flashWall(layer, W, f.y, true); }
      if (f.y < R) { f.y = R; hit(0, 1); flashWall(layer, f.x, 0, false); }
      if (f.y > H - R && f.launched) { f.y = H - R; hit(0, -1); flashWall(layer, f.x, H, false); }
      if (f.y < H - R * 2) f.launched = true;
      for (const o of floatWalls) {
        const dx = f.x - o.x, dy = f.y - o.y, min = R + o.r + 2, d2 = dx * dx + dy * dy;
        if (d2 >= min * min || d2 === 0) continue;
        const d = Math.sqrt(d2), nx = dx / d, ny = dy / d;
        f.x = o.x + nx * min; f.y = o.y + ny * min;
        hit(nx, ny);
        flashEl(o.el);
      }
      for (const g of floats) {
        if (g === f) continue;
        const dx = f.x - g.x, dy = f.y - g.y, min = R + g.size / 2, d2 = dx * dx + dy * dy;
        if (d2 >= min * min || d2 === 0) continue;
        const d = Math.sqrt(d2);
        hit(dx / d, dy / d);
      }
      // it never stalls: speed eases back to its own cruising pace after every bounce
      const sp = Math.hypot(f.vx, f.vy) || 1, k = 1 + (f.speed / sp - 1) * Math.min(1, dt * 3);
      f.vx *= k; f.vy *= k;
      f.squash = Math.max(0, f.squash - dt * 5);
      const fade = Math.min(1, f.age / 0.35) * Math.min(1, Math.max(0, (f.life - f.age) / 1.1));
      f.el.style.opacity = (fade * 0.85).toFixed(2);
      f.el.style.transform = `translate(${(f.x - R).toFixed(1)}px, ${(f.y - R).toFixed(1)}px) rotate(${f.rot.toFixed(1)}deg) scale(${(1 + f.squash * 0.18).toFixed(3)})`;
    }
    floats = floats.filter((f) => { if (f.age < f.life) return true; f.el.remove(); return false; });
    floatRaf = floats.length ? requestAnimationFrame(floatStep) : 0;
  }
  function floatEmoji(em, from) {
    const layer = $("float-layer");
    if (!layer || document.hidden || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const now = performance.now();
    floatBudget = floatBudget.filter((t) => now - t < 3000);
    const mine = (floatBy.get(from) || []).filter((t) => now - t < 4000);
    if (floats.length >= FLOAT_MAX || floatBudget.length >= 6 || mine.length >= 2) return;
    floatBudget.push(now); mine.push(now); floatBy.set(from, mine);
    const W = layer.clientWidth, H = layer.clientHeight;
    const size = rnd(28, 44);
    const el = document.createElement("span");
    el.className = "float-emo";
    el.appendChild(RC.emojiImg(em));
    el.firstChild.loading = "eager";
    el.style.fontSize = size.toFixed(0) + "px";
    const ang = rnd(-0.6, 0.6), speed = rnd(95, 150); // mostly upward, leaning either way
    floats.push({
      el, size, x: rnd(size, W - size), y: H + size / 2, vx: Math.sin(ang) * speed, vy: -Math.cos(ang) * speed,
      speed, rot: rnd(-20, 20), spin: rnd(-50, 50), age: 0, life: rnd(6, 9), launched: false, squash: 0,
    });
    layer.appendChild(el);
    if (!floatRaf) { floatLast = now; floatRaf = requestAnimationFrame(floatStep); }
  }
  // one float per message, however many emoji it has
  function floatFrom(text, from) {
    const found = withEmoji(text || "").match(EMOJI_RE);
    if (found) floatEmoji(found[0], from);
  }

  // Soft two-tone chime made on the fly (no audio file), fading out slowly.
  let lastPingSound = 0;
  // ---------- small sounds for the round buttons ----------
  // Low, soft and unhurried: each tone fades in gently, rings for a while
  // and leaves a faint echo behind it.
  let uiBus = null;
  function uiOut(c) {
    if (uiBus && uiBus.ctx === c) return uiBus.node;
    const inp = c.createGain();
    const lp = c.createBiquadFilter(); lp.type = "lowpass"; lp.frequency.value = 950; lp.Q.value = 0.2;
    const dry = c.createGain(); dry.gain.value = 0.085;
    const delay = c.createDelay(0.5); delay.delayTime.value = 0.23;
    const fb = c.createGain(); fb.gain.value = 0.34;
    const damp = c.createBiquadFilter(); damp.type = "lowpass"; damp.frequency.value = 900;
    const wet = c.createGain(); wet.gain.value = 0.05;
    inp.connect(lp); lp.connect(dry); dry.connect(c.destination);
    lp.connect(delay); delay.connect(damp); damp.connect(fb); fb.connect(delay); damp.connect(wet); wet.connect(c.destination);
    uiBus = { ctx: c, node: inp };
    return inp;
  }
  function uiSound(kind) {
    let c;
    try {
      audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
      c = audioCtx;
      if (c.state === "suspended") c.resume();
    } catch { return; }
    const t0 = c.currentTime + 0.01;
    const out = uiOut(c);
    // one soft tone: two sines a hair apart so it shimmers slowly
    const tone = (f, at, dur, vol = 1, attack = 0.14) => {
      for (const [mul, v] of [[1, 1], [1.002, 0.55]]) {
        const o = c.createOscillator(), g = c.createGain();
        o.type = "sine";
        o.frequency.value = f * mul;
        g.gain.setValueAtTime(0.0001, t0 + at);
        g.gain.linearRampToValueAtTime(vol * v, t0 + at + attack);
        g.gain.setTargetAtTime(0.0001, t0 + at + attack, dur / 4.5);
        o.connect(g); g.connect(out);
        o.start(t0 + at); o.stop(t0 + at + attack + dur * 1.6);
      }
    };
    switch (kind) {
      // warm, close intervals; every one settles upward or onto a resting note
      case "unmute": tone(196, 0, 1.0, 0.9); tone(293.66, 0.22, 1.3, 0.8); break;
      case "mute": tone(293.66, 0, 0.9, 0.75); tone(196, 0.22, 1.3, 0.85); break;
      case "copy": tone(261.63, 0, 1.1, 0.75); tone(329.63, 0.1, 1.2, 0.5); break;
      case "leave": tone(293.66, 0, 0.9, 0.75); tone(246.94, 0.24, 0.9, 0.75); tone(196, 0.48, 1.5, 0.85); break;
      case "join": tone(196, 0, 0.9, 0.75); tone(246.94, 0.24, 0.9, 0.75); tone(293.66, 0.48, 1.6, 0.85); break;
      case "handUp": tone(220, 0, 0.9, 0.75); tone(277.18, 0.2, 1.2, 0.7); break;
      case "handDown": tone(277.18, 0, 0.8, 0.65); tone(220, 0.2, 1.1, 0.75); break;
      case "tick": tone(220, 0, 0.5, 0.55, 0.06); break;
      // someone tuned in: one small, high note that rises a step
      case "arrive": tone(392, 0, 0.55, 0.32, 0.05); tone(440, 0.09, 0.8, 0.24, 0.05); break;
      case "ping": tone(392, 0, 1.2, 1.5, 0.05); tone(523.25, 0.2, 1.8, 1.3, 0.06); tone(784, 0.2, 1.4, 0.3, 0.06); break;
      // tuning in: a slow, warm chord that opens gently
      case "tunein": tone(130.81, 0, 2.4, 0.75, 0.4); tone(196, 0.22, 2.3, 0.65, 0.4); tone(261.63, 0.44, 2.3, 0.6, 0.35); tone(329.63, 0.7, 2.6, 0.45, 0.35); break;
    }
  }

  // Someone pinged you: two soft bell notes, a little clearer than the
  // button sounds so it is noticed from another tab.
  function playPing() {
    const now = Date.now();
    if (now - lastPingSound < 3000) return;
    lastPingSound = now;
    uiSound("ping");
  }

  // ---------- suggestions above the chat box: @names, :emoji: and /commands ----------
  const suggest = document.createElement("div");
  suggest.className = "suggest";
  suggest.hidden = true;
  $("chat-form").before(suggest);
  let sugItems = [], sugIdx = 0, sugTok = null;
  const isStaff = () => amHost || amMod;
  const CMDS = [
    { name: "poll", staff: true, desc: "ask everyone a question with two answers",
      args: [{ key: "q", ph: "question", max: 120, req: true, grow: true }, { key: "a", ph: "yes", max: 40 }, { key: "b", ph: "no", max: 40 }],
      run: (v) => {
        const q = v.q, a = v.a || "yes", b = v.b || "no";
        // a private channel's poll is sealed like its chat
        // with the link key, so people who join later can still read it
        if (isPrivate && e2ee && serverSeals) Promise.all([sealLink(q), sealLink(a), sealLink(b)]).then(([qe, ae, be]) => send({ t: "poll", qe, ae, be }));
        else send({ t: "poll", q, a, b });
      } },
    { name: "endpoll", staff: true, desc: "close the poll and post the result", run: () => send({ t: "poll", end: true }) },
    { name: "timer", staff: true, desc: "start a countdown everyone can see",
      args: [{ key: "min", ph: "minutes", max: 6, req: true, num: true }],
      run: (v) => { const n = parseFloat(String(v.min).replace(",", ".")); if (!(n > 0)) return localNote("give the timer a number of minutes, like /timer 5"); send({ t: "timer", op: "start", min: n }); } },
    { name: "pausetimer", staff: true, desc: "pause the countdown", run: () => send({ t: "timer", op: "pause" }) },
    { name: "resumetimer", staff: true, desc: "carry on from where it paused", run: () => send({ t: "timer", op: "resume" }) },
    { name: "cleartimer", staff: true, desc: "remove the timer", run: () => send({ t: "timer", op: "clear" }) },
    { name: "mute", desc: "mute your mic", run: () => micCmd(true) },
    { name: "unmute", desc: "unmute your mic", run: () => micCmd(false) },
    { name: "hand", desc: "raise or lower your hand", run: () => { if ($("hand-btn").hidden) return localNote(myUser() && myUser().stage ? "you're already on stage" : "hosts and mods don't need to raise a hand"); $("hand-btn").click(); } },
    { name: "stage", desc: "go up on stage", run: () => { if ($("stage-btn").hidden) return localNote(myUser() && myUser().stage ? "you're already on stage" : "the stage isn't open to everyone here. raise your hand with /hand"); $("stage-btn").click(); } },
    { name: "offstage", desc: "go down from the stage", run: () => { if ($("leave-stage-btn").hidden) return localNote("you're not on stage"); $("leave-stage-btn").click(); } },
    { name: "whisper", desc: "whisper mode on or off: soft, close voices at full level", run: () => {
      const on = !RCVoice.settings.whisper;
      RCVoice.set("whisper", on);
      renderSound();
      localNote(on ? "whisper mode is on. speak softly and close to the mic, it lifts you to full level" : "whisper mode is off");
    } },
    { name: "me", desc: "say what you're doing, in italics",
      args: [{ key: "text", ph: "what you're doing", max: 300, req: true, grow: true }],
      run: (v) => { const s = v.text.replace(/[*_]/g, " ").replace(/\s+/g, " ").trim(); if (s) postText("*" + s + "*"); } },
    { name: "sound", desc: "open your sound settings", run: () => setTimeout(() => { setChat(false); openChannel(false); openSound(true); }) },
    { name: "cmds", desc: "list the commands (only you see it)", run: () => { chat.push({ id: "sys" + Math.random(), sys: true, only: true, cmds: true, text: "", at: Date.now() }); queueChatRender(); } },
  ];
  const cmdsForMe = () => CMDS.filter((c) => !c.staff || isStaff());
  function micCmd(mute) {
    const m = myUser();
    if (!m || !m.stage) return localNote("you're not on stage, so your mic is off");
    if (!mute && m.hostMuted) return localNote("a host muted you, so you can't unmute for now");
    if (selfMuted !== mute) $("mute-btn").click();
  }
  function postText(v) {
    if (RC.hasLink(v)) return toast(LINK_NOTE);
    if (isPrivate) { if (e2ee) sealText(v).then((enc) => send({ t: "chat", enc })); }
    else send({ t: "chat", text: v });
  }
  function localNote(text) { chat.push({ id: "sys" + Math.random(), sys: true, only: true, text, at: Date.now() }); queueChatRender(); }

  function tokenBefore() {
    const inp = $("chat-input");
    const before = inp.value.slice(0, inp.selectionStart);
    let m;
    if (!dmCur && (m = before.match(/^\/([a-z]*)$/i))) return { kind: "cmd", q: m[1].toLowerCase(), len: m[0].length };
    if ((m = before.match(/(?:^|\s):([a-z0-9_+-]{2,30})$/i))) return { kind: "emoji", q: m[1].toLowerCase(), len: m[1].length + 1 };
    if (!dmCur && (m = before.match(/@([^@]{0,24})$/))) return { kind: "mention", q: m[1].toLowerCase(), len: m[0].length };
    return null;
  }
  function updateSuggest() {
    sugTok = me ? tokenBefore() : null;
    sugItems = [];
    if (sugTok) {
      const q = sugTok.q;
      if (sugTok.kind === "cmd") sugItems = cmdsForMe().filter((c) => c.name.startsWith(q));
      else if (sugTok.kind === "emoji") {
        const starts = [], has = [];
        for (const e of EMO.list) {
          const names = e[1].split(" ");
          const s = names.find((n) => n.startsWith(q));
          if (s) starts.push({ em: e[0], name: s });
          else if (has.length < 8) { const h = names.find((n) => n.includes(q)); if (h) has.push({ em: e[0], name: h }); }
          if (starts.length >= 8) break;
        }
        starts.sort((a, b) => a.name.length - b.name.length);
        sugItems = [...starts, ...has].slice(0, 8);
      } else sugItems = mentionMatches(q);
    }
    if (!sugItems.length) { suggest.hidden = true; return; }
    sugIdx = Math.min(sugIdx, sugItems.length - 1);
    suggest.textContent = "";
    suggest.dataset.kind = sugTok.kind;
    if (sugTok.kind === "mention") {
      const hd = document.createElement("div");
      hd.className = "sug-head";
      hd.textContent = sugTok.q ? `people matching @${sugTok.q}` : "people";
      suggest.appendChild(hd);
    }
    sugItems.forEach((it, i) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = i === sugIdx ? "active" : "";
      if (sugTok.kind === "cmd") {
        const n = document.createElement("span"); n.className = "sug-cmd"; n.textContent = "/" + it.name;
        b.appendChild(n);
        for (const a of it.args || []) { const p = document.createElement("span"); p.className = "sug-arg"; p.textContent = a.ph; b.appendChild(p); }
        const d = document.createElement("span"); d.className = "sug-desc"; d.textContent = it.desc;
        b.appendChild(d);
      } else if (sugTok.kind === "emoji") {
        b.append(RC.emojiImg(it.em, { still: true }), document.createTextNode(` :${it.name}:`));
      } else if (it.id === "host") {
        const ic = document.createElement("span"); ic.className = "sug-pfp sug-ico"; ic.appendChild(icon("crown", 14));
        const n = document.createElement("span"); n.className = "sug-name"; n.textContent = "@host";
        const d = document.createElement("span"); d.className = "sug-desc"; d.textContent = "pings every host and co-host here";
        b.append(ic, n, d);
      } else {
        const sp = avatar(it.name, "sug-pfp", it.pic);
        if (it.id) sp.dataset.uid = it.id;
        b.appendChild(sp);
        const n = document.createElement("span"); n.className = "sug-name"; n.textContent = it.name;
        b.appendChild(n);
        const f = flagEl(it.flag); if (f) b.appendChild(f);
        const tg = it.live ? roleTag(it) : null;
        if (tg) { tg.classList.add("sug-role"); b.appendChild(tg); }
        const d = document.createElement("span"); d.className = "sug-where";
        d.textContent = !it.live ? "in chat earlier" : it.stage ? "on stage" : "listening";
        b.appendChild(d);
      }
      b.addEventListener("mousedown", (e) => { e.preventDefault(); pickSuggest(i); });
      suggest.appendChild(b);
    });
    suggest.hidden = false;
  }
  // @ suggestions, like discord: everyone here first (stage, then hosts),
  // then people from the chat who have left. Names that start with what you
  // typed come before names with a word that starts with it, then the rest.
  function mentionMatches(q) {
    const seen = new Set(), pool = [];
    for (const u of users) if (u.id !== me && !seen.has(u.name)) { seen.add(u.name); pool.push({ ...u, live: true }); }
    for (let i = chat.length - 1; i >= 0 && pool.length < 200; i--) {
      const c = chat[i];
      if (c.sys || !c.name || c.from === me || seen.has(c.name)) continue;
      seen.add(c.name);
      pool.push({ id: c.from, name: c.name, pic: c.pic, flag: c.flag, live: false });
    }
    const rank = (u) => {
      const n = u.name.toLowerCase();
      if (!q) return 0;
      if (n.startsWith(q)) return 0;
      if (n.split(/[\s_.-]+/).some((w) => w.startsWith(q))) return 1;
      if (n.includes(q)) return 2;
      return -1;
    };
    const out = pool.map((u) => ({ u, r: rank(u) })).filter((x) => x.r >= 0)
      .sort((a, b) => (a.r - b.r) || (b.u.live - a.u.live) || (!!b.u.stage - !!a.u.stage) || (!!b.u.host - !!a.u.host) || a.u.name.localeCompare(b.u.name))
      .slice(0, 8).map((x) => x.u);
    if ("host".startsWith(q) && users.some((u) => u.host && u.id !== me)) out.push({ id: "host", name: "host" });
    return out;
  }
  function replaceToken(text) {
    const inp = $("chat-input");
    const pos = inp.selectionStart;
    const before = inp.value.slice(0, pos - sugTok.len) + text;
    inp.value = before + inp.value.slice(pos);
    inp.setSelectionRange(before.length, before.length);
    suggest.hidden = true;
    inp.focus();
    growInput(); paintCount();
  }
  function pickSuggest(i) {
    const it = sugItems[i];
    if (!it || !sugTok) return;
    if (sugTok.kind === "cmd") { suggest.hidden = true; $("chat-input").value = ""; growInput(); return startCmd(it); }
    if (sugTok.kind === "emoji") return replaceToken(it.em + " ");
    replaceToken("@" + it.name + " ");
  }
  // typing the closing colon of a known name turns it into the emoji right away
  function colonSwap() {
    const inp = $("chat-input");
    const pos = inp.selectionStart;
    const m = inp.value.slice(0, pos).match(/:([a-z0-9_+-]{1,40}):$/i);
    const em = m && EMO_BY_NAME.get(m[1].toLowerCase());
    if (!em) return;
    const before = inp.value.slice(0, pos - m[0].length) + em;
    inp.value = before + inp.value.slice(pos);
    inp.setSelectionRange(before.length, before.length);
  }
  // the box grows with what you type, up to about six lines, then scrolls
  function growInput() {
    const inp = $("chat-input");
    inp.style.height = "auto";
    const h = Math.min(inp.scrollHeight, 132);
    inp.style.height = h + "px";
    inp.classList.toggle("multi", h > 48);
    inp.style.overflowY = inp.scrollHeight > 132 ? "auto" : "hidden";
    paintMirror();
    placePicker();
  }
  // ---------- who is typing: their pictures bunched up, like a little crowd ----------
  const typing = new Map();
  let typingSent = 0;
  function onTyping(id) { if (blockedIds.has(id)) return; typing.set(id, Date.now() + 4000); paintTyping(); }
  function paintTyping() {
    const now = Date.now();
    for (const [id, until] of typing) if (until < now) typing.delete(id);
    const who = [...typing.keys()].map((id) => users.find((u) => u.id === id)).filter(Boolean);
    const el = $("typing");
    // the row keeps its own strip above the box; it only fades in and out
    el.classList.toggle("on", who.length > 0);
    const key = who.map((u) => u.id + u.name + (u.pic || "")).join();
    if (el.dataset.k === key) return;
    el.dataset.k = key;
    el.textContent = "";
    if (!who.length) return;
    const pf = document.createElement("span"); pf.className = "typing-pfps";
    for (const u of who.slice(0, 4)) { const tp = avatar(u.name, "typing-pfp", u.pic); if (u.id) tp.dataset.uid = u.id; pf.appendChild(tp); }
    const tx = document.createElement("span"); tx.className = "typing-text";
    const n = who.map((u) => u.name);
    if (who.length === 1 && who[0].id === me) n[0] = "you";
    tx.textContent = n.length === 1 ? `${n[0]} ${n[0] === "you" ? "are" : "is"} typing` : n.length === 2 ? `${n[0]} and ${n[1]} are typing` : n.length === 3 ? `${n[0]}, ${n[1]} and ${n[2]} are typing` : "several people are typing";
    const dots = document.createElement("span"); dots.className = "typing-dots"; dots.append(document.createElement("i"), document.createElement("i"), document.createElement("i"));
    el.append(pf, tx, dots);
  }
  setInterval(paintTyping, 1000);
  function tellTyping() {
    const v = $("chat-input").value;
    if (!me || dmCur) return;
    // you see yourself in the row too, for as long as there is something in the box
    if (!v.trim() || v.startsWith("/")) { if (typing.delete(me)) paintTyping(); return; }
    typing.set(me, Date.now() + 4000); paintTyping();
    if (Date.now() - typingSent < 1000) return;
    typingSent = Date.now();
    send({ t: "typing" });
  }

  // ---------- the chat box shows bold, italic and the rest as you type them ----------
  function mirrorRich(el, text, depth = 0) {
    let best = null, cls = "";
    if (depth < 4) for (const [re, tg] of MD) {
      const m = re.exec(text);
      if (m && (!best || m.index < best.index)) { best = m; cls = tg; }
    }
    if (!best) { el.appendChild(document.createTextNode(text)); return; }
    if (best.index) el.appendChild(document.createTextNode(text.slice(0, best.index)));
    const k = (best[0].length - best[1].length) / 2;
    const mark = (s) => { const x = document.createElement("span"); x.className = "md-mark"; x.textContent = s; return x; };
    const n = document.createElement("span");
    n.className = "md-" + cls;
    mirrorRich(n, best[1], depth + 1);
    el.append(mark(best[0].slice(0, k)), n, mark(best[0].slice(-k)));
    const rest = text.slice(best.index + best[0].length);
    if (rest) mirrorRich(el, rest, depth);
  }
  function paintMirror() {
    const mi = $("chat-mirror"), inp = $("chat-input");
    mi.textContent = "";
    mirrorRich(mi, inp.value);
    mi.appendChild(document.createTextNode("\u200b"));
    mi.scrollTop = inp.scrollTop;
  }
  $("chat-input").addEventListener("scroll", () => { $("chat-mirror").scrollTop = $("chat-input").scrollTop; });

  $("chat-input").addEventListener("input", () => { colonSwap(); sugIdx = 0; updateSuggest(); growInput(); tellTyping(); });
  $("chat-input").addEventListener("blur", () => setTimeout(() => (suggest.hidden = true), 100));
  $("chat-input").addEventListener("keydown", (e) => {
    if (!suggest.hidden) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        sugIdx = (sugIdx + (e.key === "ArrowDown" ? 1 : -1) + sugItems.length) % sugItems.length;
        return updateSuggest();
      }
      if (e.key === "Tab" || e.key === "Enter") { e.preventDefault(); return pickSuggest(sugIdx); }
      if (e.key === "Escape") { suggest.hidden = true; return; }
    }
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); $("chat-form").requestSubmit(); }
  });

  // ---------- command mode: the command's name, then a small box per argument ----------
  let cmdOn = null;
  function startCmd(c, preset = {}) {
    if (!c.args) return c.run({});
    cmdOn = c;
    const bar = $("cmd-bar");
    bar.textContent = "";
    const name = document.createElement("span");
    name.className = "cmd-name";
    name.textContent = "/" + c.name;
    bar.appendChild(name);
    c.args.forEach((a, i) => {
      const inp = document.createElement("textarea");
      inp.rows = 1;
      inp.addEventListener("input", () => { inp.style.height = "auto"; inp.style.height = inp.scrollHeight + 2 + "px"; });
      inp.className = "cmd-arg" + (a.grow ? " grow" : "");
      inp.placeholder = a.ph;
      inp.maxLength = a.max;
      inp.dataset.key = a.key;
      inp.autocomplete = "off";
      if (a.num) inp.inputMode = "decimal";
      if (preset[a.key]) inp.value = preset[a.key];
      inp.setAttribute("aria-label", a.ph);
      inp.addEventListener("keydown", (e) => {
        if (e.key === "Enter") { e.preventDefault(); submitCmd(); }
        else if (e.key === "Escape" || (e.key === "Backspace" && i === 0 && !inp.value)) { e.preventDefault(); endCmd(true); }
        else if (e.key === "Backspace" && !inp.value && i > 0) { e.preventDefault(); bar.querySelectorAll(".cmd-arg")[i - 1].focus(); }
      });
      bar.appendChild(inp);
    });
    const x = document.createElement("button");
    x.type = "button"; x.className = "icon-btn cmd-x"; x.title = "cancel"; x.appendChild(icon("x", 13));
    x.addEventListener("click", () => endCmd(true));
    bar.appendChild(x);
    bar.hidden = false;

    $("emoji-btn").hidden = true; $("sticker-btn").hidden = true;
    $("chat-form").classList.add("cmd");
    const first = [...bar.querySelectorAll(".cmd-arg")].find((el) => !el.value) || bar.querySelector(".cmd-arg");
    first.focus();
  }
  function endCmd(focus) {
    cmdOn = null;
    $("cmd-bar").hidden = true;

    $("emoji-btn").hidden = false; $("sticker-btn").hidden = false;
    $("chat-form").classList.remove("cmd");
    if (focus) $("chat-input").focus();
  }
  function submitCmd() {
    const c = cmdOn;
    if (!c) return;
    const v = {};
    for (const el of $("cmd-bar").querySelectorAll(".cmd-arg")) {
      v[el.dataset.key] = el.value.trim();
      const a = c.args.find((x) => x.key === el.dataset.key);
      if (a.req && !v[a.key]) { el.focus(); el.classList.remove("shake"); void el.offsetWidth; el.classList.add("shake"); return; }
    }
    endCmd(true);
    c.run(v);
  }
  // a command typed out in full: "/timer 5" or "/poll question | yes | no"
  function runTyped(text) {
    const m = text.match(/^\/([a-z]+)\s*(.*)$/i);
    const c = m && cmdsForMe().find((x) => x.name === m[1].toLowerCase());
    if (!c) return localNote(m && CMDS.some((x) => x.name === m[1].toLowerCase()) ? "only hosts and mods can use that command" : "that isn't a command. type /cmds to see them");
    if (!c.args) return c.run({});
    const parts = c.args.length > 1 ? m[2].split("|").map((x) => x.trim()) : [m[2].trim()];
    const v = {};
    c.args.forEach((a, i) => { v[a.key] = (parts[i] || "").slice(0, a.max); });
    if (c.args.some((a) => a.req && !v[a.key])) return startCmd(c, v);
    c.run(v);
  }

  function openUserFromChat(c, e) {
    const u = users.find((x) => x.id === c.from);
    if (u) openMenu(u, e);
  }

  function startReply(c) {
    replyTo = c;
    $("reply-name").textContent = c.name;
    $("reply-bar").hidden = false;
    // the "is typing" line moves up above the reply bar instead of over it
    $("chat-form").style.setProperty("--reply-h", $("reply-bar").offsetHeight + "px");
    $("chat-input").focus();
  }
  function cancelReply() {
    replyTo = null;
    $("reply-bar").hidden = true;
    $("chat-form").style.removeProperty("--reply-h");
  }
  $("reply-cancel").addEventListener("click", cancelReply);
  $("chat-input").addEventListener("keydown", (e) => {
    if (e.key === "Escape") cancelReply();
    // up arrow in an empty box edits your last message, like discord
    if (e.key === "ArrowUp" && !e.target.value && suggest.hidden && !cmdOn && !dmCur) {
      const c = [...chat].reverse().find((x) => !x.sys && !x.deleted && isMine(x) && !stickerOf(x.text) && x.text);
      if (c) { e.preventDefault(); startEdit(c); }
    }
  });

  $("chat-form").addEventListener("submit", (e) => {
    e.preventDefault();
    if (!me) return openTuneIn();
    if (dmCur) return dmSubmit();
    if (cmdOn) return submitCmd();
    const v = $("chat-input").value.trim();
    if (!v) return;
    const done = () => { $("chat-input").value = ""; growInput(); paintCount(); suggest.hidden = true; };
    if (v.startsWith("/")) { done(); return runTyped(v); }
    if (RC.hasLink(v)) return toast(LINK_NOTE);
    const rid = replyTo ? replyTo.id : undefined;
    if (isPrivate) { if (e2ee) sealText(v).then((enc) => send({ t: "chat", enc, replyTo: rid })); }
    else send({ t: "chat", text: v, replyTo: rid });
    done();
    cancelReply();
  });
  // character limit: quiet until you get close
  function paintCount() {
    const n = $("chat-input").value.length, el = $("chat-count");
    el.hidden = n < CHAT_MAX - 100;
    el.textContent = `${n} / ${CHAT_MAX}`;
    el.classList.toggle("near", n >= CHAT_MAX - 25);
  }
  $("chat-input").addEventListener("input", paintCount);

  // ---------- direct messages: tabs in the chat you can close ----------
  // Sealed in the browser for one person (see dm.js). The server passes them
  // through and keeps nothing, so they last only while you both stay.
  const dms = new Map(); // their public key -> conversation
  let dmCur = null;
  const DM_WHY = { blocked: "they've blocked you", youBlocked: "you blocked them. unblock them to send messages", off: "they can't get messages right now", gone: "they've left the channel", slow: "slow down a little", muted: "you're muted in chat, so you can't send direct messages" };
  // everyone can get direct messages; blocking someone is how you stop theirs
  localStorage.removeItem("rc_dm_off");
  function dmAllowed() { return true; }
  function dmLive(c) { return users.find((u) => u.dm === c.key) || null; }
  // dm.js talks to the other page through the server for the post-quantum
  // keys, and says when a conversation's sealing is settled ("pq" or "classic")
  RCDM.link({
    send: (theirs, k, p) => { const u = users.find((x) => x.dm === theirs); if (u) send({ t: "dmx", to: u.id, k, p }); },
    onStatus: (theirs) => { if (dmCur === theirs) dmPaintHead(); },
  });
  function dmConv(u) {
    let c = dms.get(u.dm);
    if (!c) {
      c = { key: u.dm, name: u.name, pic: u.pic || "", flag: u.flag || "", msgs: [], unread: 0, open: true, code: "" };
      dms.set(u.dm, c);
      RCDM.prepare(u.dm);
      RCDM.code(u.dm).then((x) => { c.code = x; if (dmCur === c.key) dmPaintHead(); });
    }
    return c;
  }
  function dmOpen(u, focus) {
    if (!u || !u.dm) return;
    const c = dmConv(u);
    c.open = true;
    if (!document.body.classList.contains("chat-open") && matchMedia("(max-width: 720px)").matches) setChat(true);
    dmShow(c.key);
    if (focus) $("chat-input").focus();
  }
  // Keep names and pictures current, and notice who has left.
  function dmSync() {
    for (const c of dms.values()) {
      const u = dmLive(c);
      if (u) { c.name = u.name; c.pic = u.pic || ""; c.flag = u.flag || ""; }
    }
    dmPaintTabs();
    if (dmCur) { dmPaintHead(); dmPaintInput(); }
  }
  function dmShow(key) {
    if (key && !dms.has(key)) key = null;
    const was = dmCur;
    dmCur = key;
    if (replyTo && replyTo.dm && was !== key) cancelReply();
    document.body.classList.toggle("dm-on", !!key);
    $("dm-view").hidden = !key;
    if (key) {
      const c = dms.get(key);
      c.unread = 0;
      if (replyTo) cancelReply();
      if (cmdOn) endCmd(true);
      dmPaintHead(); dmPaintLog(true);
    }
    if (was !== key) { typing.delete(me); paintTyping(); }
    dmPaintTabs(); dmPaintInput();
    if (!key) { const log = $("chat-log"); log.scrollTop = log.scrollHeight; }
  }
  function dmClose(key) {
    const c = dms.get(key);
    if (!c) return;
    c.open = false;
    if (dmCur === key) dmShow(null); else dmPaintTabs();
  }
  function dmPaintTabs() {
    const bar = $("dm-tabs");
    const open = [...dms.values()].filter((c) => c.open);
    bar.hidden = !open.length;
    document.body.classList.toggle("has-dms", !!open.length);
    bar.textContent = "";
    if (!open.length) return;
    const tab = (label, key, c) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "dm-tab" + (dmCur === key ? " on" : "") + (c && c.unread ? " new" : "") + (c && !dmLive(c) ? " gone" : "");
      b.setAttribute("role", "tab");
      b.setAttribute("aria-selected", String(dmCur === key));
      if (c) b.appendChild(avatar(c.name, "dm-pfp", c.pic));
      const n = document.createElement("span");
      n.className = "dm-name";
      n.textContent = label;
      b.appendChild(n);
      // sealed end to end: only the two of you can read it
      if (c) { const lk = icon("lock", 11); lk.classList.add("dm-lock"); lk.setAttribute("aria-label", "end-to-end encrypted"); b.appendChild(lk); }
      if (c && c.unread) { const d = document.createElement("span"); d.className = "dm-dot"; d.textContent = c.unread > 9 ? "9+" : String(c.unread); b.appendChild(d); }
      b.addEventListener("click", () => { uiSound("tick"); dmShow(key); });
      if (c) {
        const x = document.createElement("span");
        x.className = "dm-x"; x.setAttribute("role", "button"); x.tabIndex = 0;
        x.setAttribute("aria-label", `Close messages with ${c.name}`); x.title = "close";
        x.appendChild(icon("x", 12));
        const shut = (e) => { e.stopPropagation(); dmClose(key); };
        x.addEventListener("click", shut);
        x.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); shut(e); } });
        b.appendChild(x);
      }
      bar.appendChild(b);
    };
    tab("channel", null, null);
    for (const c of open) tab(c.name, c.key, c);
    const on = bar.querySelector(".dm-tab.on");
    if (on) on.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
  function dmPaintHead() {
    const c = dms.get(dmCur), h = $("dm-head");
    if (!c) return;
    h.textContent = "";
    const line = document.createElement("div");
    line.className = "dm-seal";
    const pqOn = RCDM.status(c.key) === "pq";
    line.classList.toggle("pq", pqOn);
    line.append(icon("lock", 12), document.createTextNode(pqOn
      ? ` only you and ${c.name} can read these, sealed with post-quantum keys that change as you talk. they vanish when either of you leaves`
      : ` only you and ${c.name} can read these. they vanish when either of you leaves`));
    h.appendChild(line);
    const row = document.createElement("div");
    row.className = "dm-row";
    if (c.code) {
      const code = document.createElement("span");
      code.className = "dm-code";
      code.title = "you both see this code. if theirs matches, no one else holds the keys";
      code.textContent = "safety code " + c.code;
      row.appendChild(code);
    }
    const live = dmLive(c);
    if (live) {
      const bl = blockedIds.has(live.id);
      const blk = document.createElement("button");
      blk.type = "button"; blk.className = "btn slim ghost dm-block";
      blk.append(icon("block", 13), document.createTextNode(bl ? " unblock" : " block"));
      blk.addEventListener("click", () => setBlock(live, !bl));
      row.appendChild(blk);
      if (bl || blockedBy.has(live.id)) {
        const w = document.createElement("div");
        w.className = "dm-blocked";
        w.textContent = bl ? "you blocked them, so messages can't go either way" : "they've blocked you, so your messages won't reach them";
        h.appendChild(w);
      }
    }
    h.appendChild(row);
  }
  function dmPaintInput() {
    const c = dms.get(dmCur), inp = $("chat-input");
    if (!c) { inp.placeholder = "Say something"; inp.disabled = false; return; }
    const live = dmLive(c);
    const bl = live && (blockedIds.has(live.id) || blockedBy.has(live.id));
    inp.disabled = !live || bl;
    inp.placeholder = !live ? `${c.name} has left the channel` : blockedIds.has(live.id) ? `you blocked ${c.name}` : blockedBy.has(live.id) ? `${c.name} has blocked you` : `Message ${c.name}`;
  }
  function dmPaintLog(jump) {
    const c = dms.get(dmCur), log = $("dm-log");
    if (!c) return;
    const near = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
    log.textContent = "";
    if (!c.msgs.length) {
      const e = document.createElement("div");
      e.className = "dm-empty";
      e.textContent = `say hi to ${c.name}`;
      log.appendChild(e);
    }
    let prev = null;
    const rich = RCDM.rich(c.key) && !!dmLive(c);
    for (const m of c.msgs) {
      const who = m.mine ? (myUser() || { name: "you", pic: "" }) : { name: c.name, pic: c.pic };
      const row = document.createElement("div");
      const same = prev && prev.mine === m.mine && m.at - prev.at < 300000 && !m.replyTo;
      row.className = "msg dm-msg" + (same ? " cont" : "") + (m.fail ? " failed" : "") + (m.n && !m.fail ? " sending" : "");
      if (m.id) row.dataset.id = m.id;
      row.appendChild(avatar(who.name, "chat-pfp", who.pic));
      const body = document.createElement("div");
      body.className = "msg-body";
      const head = document.createElement("div");
      head.className = "msg-head";
      const nm = document.createElement("span"); nm.className = "who"; nm.textContent = who.name;
      const tm = document.createElement("span"); tm.className = "time";
      tm.textContent = new Date(m.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
      head.append(nm, tm);
      // reply and delete travel sealed like the message, so only pages that take them get the buttons
      if (rich && m.id && !m.fail) {
        const acts = document.createElement("div");
        acts.className = "msg-acts";
        const act = (ic, title, fn, bad) => {
          const b = document.createElement("button");
          b.type = "button"; b.className = "icon-btn" + (bad ? " bad" : ""); b.title = title;
          b.appendChild(icon(ic, 15));
          b.addEventListener("click", (e) => { e.stopPropagation(); row.classList.remove("show-acts"); fn(); b.blur(); });
          acts.appendChild(b);
        };
        act("reply", "Reply", () => startReply({ dm: c.key, id: m.id, name: who.name }));
        if (m.mine && !m.n) act("trash", "Delete", () => dmDelete(c, m), true);
        head.appendChild(acts);
      }
      body.appendChild(head);
      if (m.replyTo) {
        const parent = c.msgs.find((x) => x.id === m.replyTo);
        const q = document.createElement("button");
        q.type = "button"; q.className = "quote";
        q.append(icon("reply", 12));
        if (!parent) {
          q.classList.add("dead"); q.disabled = true; q.tabIndex = -1;
          const em = document.createElement("i"); em.textContent = " message deleted"; q.appendChild(em);
        } else {
          const pn = parent.mine ? (myUser() || { name: "you" }).name : c.name;
          RC.emojify(q, ` ${pn}: ${[...withEmoji(parent.text)].slice(0, 90).join("")}`);
          q.addEventListener("click", (e) => {
            e.stopPropagation();
            const r = log.querySelector(`[data-id="${CSS.escape(parent.id)}"]`);
            if (r) { r.scrollIntoView({ block: "center", behavior: "smooth" }); r.classList.add("flash"); setTimeout(() => r.classList.remove("flash"), 1400); }
          });
        }
        body.appendChild(q);
      }
      const t = document.createElement("div");
      t.className = "text";
      const shown = withEmoji(m.text);
      const bare = shown.replace(/\u2063/g, "").trim();
      const one = bare.match(EMOJI_RE);
      if (one && one.length === 1 && one[0] === bare) t.classList.add("jumbo");
      renderRich(t, shown);
      body.appendChild(t);
      if (m.fail) { const f = document.createElement("div"); f.className = "dm-fail"; f.textContent = "not sent: " + (DM_WHY[m.fail] || m.fail); body.appendChild(f); }
      row.appendChild(body);
      // on touch screens a tap shows a message's buttons; with a mouse, hovering does
      row.addEventListener("click", () => {
        if (!matchMedia("(hover: none)").matches) return;
        for (const o of log.querySelectorAll(".msg.show-acts")) if (o !== row) o.classList.remove("show-acts");
        row.classList.toggle("show-acts");
      });
      log.appendChild(row);
      prev = m;
    }
    if (jump || near) log.scrollTop = log.scrollHeight;
  }
  async function dmIn(m) {
    const u = users.find((x) => x.id === m.from);
    if (!u || !u.dm || blockedIds.has(u.id)) return;
    dmGot(u, await RCDM.open(u.dm, m.iv, m.ct), m.at);
  }
  async function dmX(m) {
    const u = users.find((x) => x.id === m.from);
    if (!u || !u.dm || blockedIds.has(u.id)) return;
    dmGot(u, await RCDM.onX(u.dm, m.k, m.p), m.at);
  }
  // A newer page wraps what it sends: { i: id, r: the message it answers, x: text },
  // or { d: id } to take one of its own messages back. Plain text is an older page.
  const DM_WRAP = "\u2064";
  function dmGot(u, text, at) {
    if (text == null) return;
    const c = dmConv(u);
    let msg = { mine: false, text, at: at || Date.now() };
    if (text.startsWith(DM_WRAP)) {
      let o;
      try { o = JSON.parse(text.slice(1)); } catch { return; }
      if (!o || typeof o !== "object") return;
      const id = typeof o.i === "string" ? o.i.slice(0, 16) : typeof o.d === "string" ? o.d.slice(0, 16) : "";
      if (!id) return;
      if (typeof o.d === "string") {
        // they took it back: it goes, and replies to it say so
        const i = c.msgs.findIndex((x) => !x.mine && x.id === id);
        if (i >= 0) { c.msgs.splice(i, 1); if (replyTo && replyTo.dm === c.key && replyTo.id === id) cancelReply(); if (dmCur === c.key) dmPaintLog(false); dmPaintTabs(); }
        return;
      }
      if (typeof o.x !== "string" || c.msgs.some((x) => !x.mine && x.id === id)) return;
      msg = { mine: false, id, text: o.x, at: msg.at };
      if (typeof o.r === "string" && o.r) msg.replyTo = o.r.slice(0, 16);
    }
    msg.text = msg.text.slice(0, 2000);
    c.msgs.push(msg);
    if (c.msgs.length > 200) c.msgs.splice(0, c.msgs.length - 200);
    const chatShown = document.body.classList.contains("chat-open") || !matchMedia("(max-width: 720px)").matches;
    const seen = dmCur === c.key && chatShown && !document.hidden;
    if (!seen) { c.unread++; playPing(); }
    if (!document.body.classList.contains("chat-open") && matchMedia("(max-width: 720px)").matches) { unread++; renderUnread(); }
    c.open = true;
    dmPaintTabs();
    if (dmCur === c.key) dmPaintLog(false);
  }
  function dmAck(m, why) {
    for (const c of dms.values()) {
      const x = c.msgs.find((y) => y.n && y.n === m.n);
      if (!x) continue;
      if (why) x.fail = why; else { delete x.n; x.at = m.at || x.at; }
      if (dmCur === c.key) dmPaintLog(false);
      return;
    }
  }
  async function dmSubmit() {
    const c = dms.get(dmCur), inp = $("chat-input");
    const v = inp.value.trim();
    if (!c || !v) return;
    const u = dmLive(c);
    if (!u) return toast(`${c.name} has left the channel`);
    if (RC.hasLink(v)) return toast(LINK_NOTE);
    inp.value = ""; growInput(); paintCount(); suggest.hidden = true;
    const text = v.replace(/^\u2064+/, "").slice(0, CHAT_MAX);
    if (!text) return;
    const n = Math.random().toString(36).slice(2, 10);
    const r = replyTo && replyTo.dm === c.key ? replyTo.id : "";
    if (replyTo) cancelReply();
    const rich = RCDM.rich(u.dm);
    const m = { mine: true, text, at: Date.now(), n };
    if (rich) { m.id = n; if (r) m.replyTo = r; }
    c.msgs.push(m);
    dmPaintLog(true);
    const sealed = await RCDM.seal(u.dm, rich ? DM_WRAP + JSON.stringify(r ? { i: n, r, x: text } : { i: n, x: text }) : text);
    if (sealed.v === 2) send({ t: "dmx", to: u.id, k: "m", n, p: sealed.p });
    else send({ t: "dm", to: u.id, n, iv: sealed.iv, ct: sealed.ct });
  }

  // Take back one of your messages: it goes from both sides at once, no second tap.
  async function dmDelete(c, m) {
    const i = c.msgs.indexOf(m);
    if (i < 0) return;
    c.msgs.splice(i, 1);
    if (replyTo && replyTo.dm === c.key && replyTo.id === m.id) cancelReply();
    dmPaintLog(false);
    const u = dmLive(c);
    if (!u || !m.id || !RCDM.rich(u.dm)) return;
    const n = Math.random().toString(36).slice(2, 10);
    const sealed = await RCDM.seal(u.dm, DM_WRAP + JSON.stringify({ d: m.id }));
    if (sealed.v === 2) send({ t: "dmx", to: u.id, k: "m", n, p: sealed.p });
  }

  // ---------- channel description: a card at the top of chat that folds to an icon ----------
  const DESC_MAX = 280;
  let descOpen = null, descEdit = false, descTouched = false;
  function renderDesc() {
    const text = (settings && settings.desc) || "";
    const saved = localStorage.getItem("rc_desc_" + CODE);
    // open by default when there is something to read, folded when there isn't
    // the host starts with it open too, since a new channel has none yet
    if (!descTouched) descOpen = saved ? saved === "1" : (!!text || amHost);
    const card = $("desc-card"), btn = $("desc-btn");
    btn.classList.toggle("on", descOpen);
    btn.setAttribute("aria-expanded", String(descOpen));
    card.hidden = !descOpen;
    if (!descOpen) return;
    if (descEdit && card.querySelector("textarea")) return; // don't wipe what a host is typing
    card.textContent = "";
    const body = document.createElement("div");
    body.className = "desc-text";
    if (descEdit && amHost) {
      const ta = document.createElement("textarea");
      ta.maxLength = DESC_MAX; ta.rows = 3; ta.value = text; ta.placeholder = "what is this channel about?";
      // the same live formatting as the chat box: **bold** shows bold as you type
      const dw = document.createElement("div"); dw.className = "desc-wrap";
      const dm = document.createElement("div"); dm.className = "desc-mirror"; dm.setAttribute("aria-hidden", "true");
      dw.append(dm, ta);
      const n = document.createElement("span"); n.className = "desc-n";
      const paint = () => {
        n.textContent = `${ta.value.length} / ${DESC_MAX}`;
        dm.textContent = ""; mirrorRich(dm, ta.value); dm.appendChild(document.createTextNode("\u200b")); dm.scrollTop = ta.scrollTop;
      };
      ta.addEventListener("input", paint); ta.addEventListener("scroll", () => { dm.scrollTop = ta.scrollTop; }); paint();
      const row = document.createElement("div"); row.className = "desc-row";
      const save = document.createElement("button"); save.type = "button"; save.className = "btn slim primary"; save.textContent = "save";
      const cancel = document.createElement("button"); cancel.type = "button"; cancel.className = "btn slim ghost"; cancel.textContent = "cancel";
      const finish = () => { descEdit = false; renderDesc(); };
      save.addEventListener("click", () => { send({ t: "host", action: "settings", desc: ta.value }); finish(); });
      cancel.addEventListener("click", finish);
      ta.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); save.click(); } else if (e.key === "Escape") finish(); });
      row.append(n, cancel, save);
      card.append(dw, row);
      setTimeout(() => ta.focus(), 0);
      return;
    }
    if (text) renderRich(body, withEmoji(text));
    else { const i = document.createElement("i"); i.textContent = "no description set"; body.appendChild(i); body.classList.add("empty"); }
    card.appendChild(body);
    if (amHost) {
      const ed = document.createElement("button");
      ed.type = "button"; ed.className = "icon-btn desc-edit"; ed.title = "edit description"; ed.appendChild(icon("pencil", 13));
      ed.addEventListener("click", () => { descEdit = true; renderDesc(); });
      card.appendChild(ed);
    }
  }
  $("desc-btn").addEventListener("click", () => {
    descOpen = !descOpen;
    descTouched = true;
    descEdit = false;
    localStorage.setItem("rc_desc_" + CODE, descOpen ? "1" : "0");
    renderDesc();
  });

  // ---------- poll: one card above the pinned message ----------
  let poll = null;
  async function setPoll(p) {
    poll = p || null;
    if (poll && poll.sealed && e2ee) {
      const s = poll.sealed;
      const r = await Promise.all([s.qe, s.ae, s.be].map((x) => openEnc(String(x || ""), s.from)));
      if (p !== poll) return;
      poll.locked = r.some((x) => x.missing != null);
      const miss = r.find((x) => x.missing);
      if (miss && e2ee.keys) { const pp = poll; setTimeout(() => { if (poll === pp && poll.locked) e2ee.keys.needChat(miss.missing); }, 1200); }
      if (poll.locked) { poll.q = "sealed. its key hasn't reached you"; poll.opts = ["…", "…"]; }
      else { poll.q = r[0].text; poll.opts = [r[1].text, r[2].text]; }
    }
    renderPoll();
  }
  function renderPoll() {
    const card = $("poll-card");
    card.hidden = !poll;
    if (!poll) return;
    const n = [0, 0];
    for (const v of Object.values(poll.votes || {})) n[v === 1 ? 1 : 0]++;
    const total = n[0] + n[1];
    const mine = devKey && poll.votes ? poll.votes[devKey] : undefined;
    if (card.dataset.id !== poll.id) {
      card.dataset.id = poll.id;
      card.textContent = "";
      const head = document.createElement("div"); head.className = "poll-head";
      const q = document.createElement("div"); q.className = "poll-q";
      const tg = document.createElement("div"); tg.className = "pin-tag poll-tag"; tg.append(icon("bars", 11), document.createTextNode(" poll"));
      card.appendChild(tg);
      head.append(q);
      const end = document.createElement("button");
      end.type = "button"; end.className = "icon-btn poll-end"; end.title = "close the poll"; end.appendChild(icon("x", 13));
      end.addEventListener("click", () => { if (confirmInline("close the poll and post the result?", "close")) send({ t: "poll", end: true }); });
      head.appendChild(end);
      card.appendChild(head);
      [0, 1].forEach((i) => {
        const b = document.createElement("button");
        b.type = "button"; b.className = "poll-opt"; b.dataset.i = i;
        const fill = document.createElement("i"); fill.className = "poll-fill";
        const l = document.createElement("span"); l.className = "poll-label";
        const c = document.createElement("span"); c.className = "poll-n";
        b.append(fill, l, c);
        b.addEventListener("click", () => { if (!me) return openTuneIn(); send({ t: "vote", id: poll.id, i }); });
        card.appendChild(b);
      });
      const foot = document.createElement("div"); foot.className = "poll-foot";
      card.appendChild(foot);
    }
    card.querySelector(".poll-q").textContent = "";
    RC.emojify(card.querySelector(".poll-q"), poll.q);
    card.querySelector(".poll-end").hidden = !isStaff();
    card.querySelectorAll(".poll-opt").forEach((b, i) => {
      const pct = total ? Math.round((n[i] / total) * 100) : 0;
      b.querySelector(".poll-fill").style.width = pct + "%";
      const l = b.querySelector(".poll-label"); l.textContent = ""; RC.emojify(l, poll.opts[i]);
      b.querySelector(".poll-n").textContent = total ? `${pct}%` : "";
      b.classList.toggle("mine", mine === i);
      b.title = `${n[i]} ${n[i] === 1 ? "vote" : "votes"}`;
    });
    card.querySelector(".poll-foot").textContent = `${total} ${total === 1 ? "vote" : "votes"}   asked by ${poll.by}${mine === undefined ? "   tap an answer to vote" : ""}`;
  }

  // ---------- timer: a countdown under the speakers ----------
  let timer = null, timerSkew = 0;
  function setTimer(t) {
    timer = t || null;
    if (t && t.now) timerSkew = t.now - Date.now();
    paintTimer();
  }
  function paintTimer() {
    const box = $("timer");
    const now = Date.now() + timerSkew;
    let left = timer ? (timer.paused ? timer.left : timer.endsAt - now) : 0;
    // it stays on "time's up" for a few seconds, then gets out of the way
    if (!timer || (!timer.paused && left < -8000)) { box.hidden = true; return; }
    left = Math.max(0, left);
    box.hidden = false;
    const secs = Math.ceil(left / 1000);
    RC.roll($("t-min"), String(Math.floor(secs / 60)).padStart(2, "0"));
    RC.roll($("t-sec"), String(secs % 60).padStart(2, "0"));
    $("t-fill").style.width = Math.max(0, Math.min(100, (left / timer.total) * 100)) + "%";
    const done = !timer.paused && left <= 0;
    box.classList.toggle("done", done);
    box.classList.toggle("paused", !!timer.paused);
    box.classList.toggle("low", !done && secs <= 10);
    $("t-state").textContent = done ? "time's up" : timer.paused ? "paused" : "";
    const ctl = $("t-ctl");
    const want = isStaff() ? (done ? "d" : timer.paused ? "p" : "r") : "";
    if (ctl.dataset.k !== want) {
      ctl.dataset.k = want;
      ctl.textContent = "";
      const btn = (ic, title, op) => { const b = document.createElement("button"); b.type = "button"; b.className = "icon-btn"; b.title = title; b.appendChild(icon(ic, 14)); b.addEventListener("click", () => send({ t: "timer", op })); ctl.appendChild(b); };
      if (want === "r") btn("pause", "pause", "pause");
      if (want === "p") btn("play", "resume", "resume");
      if (want) btn("x", "clear the timer", "clear");
    }
  }
  setInterval(paintTimer, 250);

  // ---------- a reported message: the hosts get a card asking them to look ----------
  function onMsgReport(r) {
    chat.push({ id: "rep" + r.id, sys: true, only: true, hostsOnly: true, report: r, text: "", at: r.at });
    queueChatRender();
    playPing();
    if (!document.body.classList.contains("chat-open")) { unread++; renderUnread(); }
  }
  function reportCard(c) {
    const r = c.report;
    const d = document.createElement("div");
    d.className = "msg sys report-msg";
    const head = document.createElement("div"); head.className = "rm-head";
    head.append(icon("flag", 14), document.createTextNode(` ${r.by} reported a message from ${r.targetName}`));
    const live = chat.find((x) => x.id === r.msgId);
    const q = document.createElement("div"); q.className = "rm-quote";
    const txt = live && !live.deleted ? live.text || r.text : r.text;
    if (live && live.deleted) q.textContent = "message deleted";
    else if (stickerOf(txt)) q.appendChild(stickerImg(stickerOf(txt)));
    else if (txt) RC.emojify(q, txt);
    else q.textContent = "encrypted message";
    q.addEventListener("click", () => jumpTo(r.msgId));
    const ask = document.createElement("div"); ask.className = "rm-ask";
    ask.textContent = c.done ? c.done : "take a look and decide whether to act on it";
    d.append(head, q, ask);
    if (!c.done) {
      const row = document.createElement("div"); row.className = "rm-acts";
      const u = users.find((x) => x.id === r.target);
      const act = (label, fn, bad) => { const b = document.createElement("button"); b.type = "button"; b.className = "btn slim" + (bad ? " leave-red" : " ghost"); b.textContent = label; b.addEventListener("click", (e) => { e.stopPropagation(); fn(); queueChatRender(); }); row.appendChild(b); };
      if (live && !live.deleted) act("delete message", () => { send({ t: "del", id: r.msgId }); c.done = "you deleted the message"; });
      if (u && !u.owner && !u.chatMuted) act("mute in chat", () => { send({ t: "host", action: "chatMute", target: u.id }); c.done = `you muted ${u.name} in chat`; });
      if (u && !u.owner) act("kick", () => { send({ t: "host", action: "kick", target: u.id }); c.done = `you kicked ${u.name}`; }, true);
      act("dismiss", () => { c.done = "dismissed"; });
      d.appendChild(row);
    }
    return d;
  }
  function onlyTag(hosts) {
    const o = document.createElement("div");
    o.className = "only-you";
    o.append(icon("eye", 11), document.createTextNode(hosts ? " only hosts and mods can see this" : " only you can see this"));
    return o;
  }
  function cmdsCard() {
    const d = document.createElement("div");
    d.className = "msg sys cmds-msg";
    const h = document.createElement("div"); h.className = "rm-head"; h.textContent = "commands";
    d.appendChild(h);
    for (const c of cmdsForMe()) {
      const row = document.createElement("button");
      row.type = "button"; row.className = "cmds-row";
      const n = document.createElement("span"); n.className = "sug-cmd"; n.textContent = "/" + c.name;
      row.appendChild(n);
      for (const a of c.args || []) { const p = document.createElement("span"); p.className = "sug-arg"; p.textContent = a.ph; row.appendChild(p); }
      const ds = document.createElement("span"); ds.className = "sug-desc"; ds.textContent = c.desc;
      row.appendChild(ds);
      row.addEventListener("click", () => { if (c.args) startCmd(c); else c.run({}); });
      d.appendChild(row);
    }
    const tip = document.createElement("div"); tip.className = "rm-ask";
    tip.textContent = "in chat: type : for emoji, @ to ping someone, **bold**, *italic*, __underline__";
    d.appendChild(tip);
    return d;
  }

  // ---------- controls ----------
  $("hand-btn").addEventListener("click", () => {
    const mine = myUser();
    uiSound(mine && mine.hand ? "handDown" : "handUp");
    send({ t: "hand", up: !(mine && mine.hand) });
  });
  $("stage-btn").addEventListener("click", () => { uiSound("join"); send({ t: "joinStage" }); });
  $("leave-stage-btn").addEventListener("click", () => { uiSound("leave"); send({ t: "leaveStage" }); });

  // Muting fully releases the microphone (the browser's mic indicator turns
  // off); unmuting asks for it again and swaps it into the same connection.
  $("mute-btn").addEventListener("click", async () => {
    selfMuted = !selfMuted;
    uiSound(selfMuted ? "mute" : "unmute"); // at once, never waiting for the mic to open
    send({ t: "selfMute", muted: selfMuted });
    render();
    if (selfMuted) {
      // nothing is sent from this instant; the device itself is let go a moment
      // later, because closing it mid-sound makes the speakers hiccup
      if (pubSender) pubSender.replaceTrack(silentTrack()).catch(() => {});
      meters.delete(me);
      if (talking) setTalking(false);
      const hold = holdMic || 1800;
      holdMic = 0;
      setTimeout(() => { if (selfMuted) mutedListen(); }, hold);
      return;
    }
    hideMutedHint();
    clearTimeout(mutedTimer); clearTimeout(mutedSpeech);
    if (!pubSender) return;
    try {
      // muted a moment ago: the mic is still open, so this is an instant swap
      if (!micCap) micCap = await getMic();
      if (selfMuted || !pubSender) { releaseMic(); return; }
      const track = micCap.stream.getAudioTracks()[0];
      try { track.contentHint = "speech"; } catch {}
      await pubSender.replaceTrack(track);
      watchLevel(me, micCap.stream);
    } catch (err) {
      toast("Couldn't turn your mic back on: " + err.message);
      selfMuted = true;
      send({ t: "selfMute", muted: true });
      render();
    }
  });

  // ---------- the mic menu: the little arrow on the mute button ----------
  // Pick the mic and the speakers, see your level, or open sound settings.
  // The rest of the button still just mutes and unmutes.
  let micMenu = null, micMenuRaf = 0, micMenuMeter = null;
  function closeMicMenu() {
    if (!micMenu) return;
    cancelAnimationFrame(micMenuRaf); micMenuRaf = 0;
    if (micMenuMeter) { try { micMenuMeter.src.disconnect(); } catch {} micMenuMeter = null; }
    const m = micMenu; micMenu = null;
    m.classList.remove("show");
    setTimeout(() => m.remove(), 160);
    $("mute-btn").classList.remove("menu-up");
  }
  async function openMicMenu() {
    if (micMenu) return closeMicMenu();
    const S = RCVoice.settings;
    const m = document.createElement("div");
    m.className = "mic-menu";
    m.setAttribute("role", "menu");
    m.addEventListener("click", (e) => e.stopPropagation());
    micMenu = m;
    $("mute-btn").classList.add("menu-up");
    const head = (t) => { const h = document.createElement("div"); h.className = "mm-head"; h.textContent = t; m.appendChild(h); };
    const list = (kind, key, all) => {
      const box = document.createElement("div");
      box.className = "mm-list";
      const opts = [["", "system default"]];
      let n = 0;
      for (const d of all) {
        if (d.kind !== kind || !d.deviceId || d.deviceId === "default" || d.deviceId === "communications") continue;
        opts.push([d.deviceId, (d.label || `${kind === "audioinput" ? "microphone" : "speaker"} ${++n}`).toLowerCase().replace(/\s*\([0-9a-f]{4}:[0-9a-f]{4}\)\s*$/, "")]);
      }
      const cur = S[key] && opts.some((o) => o[0] === S[key]) ? S[key] : "";
      for (const [id, label] of opts) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "mm-opt" + (id === cur ? " on" : "");
        b.setAttribute("role", "menuitemradio");
        b.setAttribute("aria-checked", id === cur ? "true" : "false");
        const t = document.createElement("span"); t.className = "mm-name"; t.textContent = label; t.title = label;
        b.append(t, icon("check", 14));
        b.addEventListener("click", () => {
          if (S[key] === id) return;
          RCVoice.set(key, id);
          if (key === "micId") { reopenMic(); toast(id ? "mic switched" : "using your system mic"); } else applySink();
          for (const x of box.children) { const on = x === b; x.classList.toggle("on", on); x.setAttribute("aria-checked", on ? "true" : "false"); }
          if (soundOpen) renderSound();
        });
        box.appendChild(b);
      }
      m.appendChild(box);
    };
    let all = [];
    try { all = await navigator.mediaDevices.enumerateDevices(); } catch {}
    if (micMenu !== m) return;
    head("microphone");
    list("audioinput", "micId", all);
    const lv = document.createElement("div");
    lv.className = "mm-level";
    lv.innerHTML = '<span class="mm-bar"><i></i></span>';
    const lt = document.createElement("span"); lt.className = "mm-level-t";
    lv.appendChild(lt);
    m.appendChild(lv);
    if (typeof canPickOut !== "undefined" && canPickOut) { head("speakers or headphones"); list("audiooutput", "outId", all); }
    const sep = document.createElement("div"); sep.className = "mm-sep"; m.appendChild(sep);
    const go = document.createElement("button");
    go.type = "button"; go.className = "mm-opt mm-more";
    const gt = document.createElement("span"); gt.className = "mm-name"; gt.textContent = "sound settings";
    go.append(icon("sliders", 15), gt);
    go.addEventListener("click", () => { closeMicMenu(); soundTab = "devices"; closeMenu(); setChat(false); openChannel(false); openBoard(false); openSound(true); });
    m.appendChild(go);
    document.body.appendChild(m);
    // above the button, centred on it, kept on screen
    const r = ($("mute-btn").querySelector(".ico") || $("mute-btn")).getBoundingClientRect();
    const w = m.offsetWidth, h = m.offsetHeight;
    m.style.left = Math.max(8, Math.min(innerWidth - w - 8, r.left + r.width / 2 - w / 2)) + "px";
    m.style.top = Math.max(8, r.top - h - 12) + "px";
    requestAnimationFrame(() => m.classList.add("show"));
    // a live level for the mic you're using; while muted the mic is off
    const fill = lv.querySelector("i");
    const paint = () => {
      if (micMenu !== m) return;
      const st = micCap && micCap.stream;
      if (st && (!micMenuMeter || micMenuMeter.stream !== st) && audioCtx) {
        if (micMenuMeter) { try { micMenuMeter.src.disconnect(); } catch {} }
        try {
          const src = audioCtx.createMediaStreamSource(st);
          const an = audioCtx.createAnalyser();
          an.fftSize = 512; an.smoothingTimeConstant = 0.5;
          src.connect(an);
          micMenuMeter = { stream: st, src, an, buf: new Uint8Array(512), lvl: 0 };
        } catch { micMenuMeter = null; }
      }
      let v = 0;
      if (micMenuMeter && st) {
        micMenuMeter.an.getByteTimeDomainData(micMenuMeter.buf);
        let sum = 0;
        for (const x of micMenuMeter.buf) sum += (x - 128) * (x - 128);
        const rms = Math.sqrt(sum / micMenuMeter.buf.length) / 128;
        const db = 20 * Math.log10(rms + 1e-6);
        v = Math.max(0, Math.min(1, (db + 60) / 54));
      }
      micMenuMeter && (micMenuMeter.lvl = Math.max(v, micMenuMeter.lvl * 0.86));
      fill.style.transform = `scaleX(${micMenuMeter ? micMenuMeter.lvl : 0})`;
      lt.textContent = st ? (selfMuted ? "muted. no one hears this" : "live") : selfMuted ? "mic is off while you're muted" : "no mic open";
      lv.classList.toggle("idle", !st);
      micMenuRaf = requestAnimationFrame(paint);
    };
    paint();
  }
  $("mute-btn").addEventListener("click", (e) => {
    if (!e.target.closest(".mic-more")) return;
    e.preventDefault(); e.stopImmediatePropagation();
    openMicMenu();
  }, true);
  $("mute-btn").addEventListener("contextmenu", (e) => { e.preventDefault(); openMicMenu(); });
  document.addEventListener("click", closeMicMenu);
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && micMenu) { e.stopPropagation(); closeMicMenu(); } }, true);
  addEventListener("resize", closeMicMenu);

  // ---------- keys ----------
  // m mutes and unmutes. With push to talk switched on, holding space while
  // muted makes you live for as long as it's held. Between presses the mic stays open for 15
  // seconds, so the next press starts at once, with no first word lost.
  let ptt = false, holdMic = 0;
  const typingIn = (el) => !!el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));
  const canTalk = () => { const m = myUser(); return !!(m && m.stage && !m.hostMuted && pubSender); };
  document.addEventListener("keydown", (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey || typingIn(document.activeElement) || document.querySelector("dialog[open]")) return;
    if ((e.key === "m" || e.key === "M") && !e.repeat && !ptt && canTalk()) {
      e.preventDefault();
      $("mute-btn").click();
    } else if ((e.key === "h" || e.key === "H") && !e.repeat && me && !$("hand-btn").hidden) {
      e.preventDefault();
      $("hand-btn").click();
    } else if ((e.key === "s" || e.key === "S") && !e.repeat) {
      // s: start typing in chat (or the open direct message)
      e.preventDefault();
      setChat(true);
      const inp = $("chat-input");
      inp.focus();
      inp.setSelectionRange(inp.value.length, inp.value.length);
    } else if (e.key === "/" && !e.repeat && me) {
      // straight into a command, with the list showing
      e.preventDefault();
      setChat(true);
      const inp = $("chat-input");
      inp.value = "/";
      inp.focus();
      inp.setSelectionRange(1, 1);
      inp.dispatchEvent(new Event("input"));
    } else if (e.code === "Space" && (ptt || (RCVoice.settings.ptt && selfMuted && canTalk()))) {
      e.preventDefault();
      if (!ptt && !e.repeat) { ptt = true; $("mute-btn").click(); }
    }
  });
  function endPtt() {
    if (!ptt) return;
    ptt = false;
    if (!selfMuted) { holdMic = 15000; $("mute-btn").click(); }
  }
  document.addEventListener("keyup", (e) => { if (e.code === "Space" && ptt) { e.preventDefault(); endPtt(); } });
  window.addEventListener("blur", endPtt);

  // ---------- profile: the display name lives in this browser ----------
  // One small card you edit in place: tap the picture or the banner to pick
  // a new one and frame it, tap the name or the bio to type. Nothing is
  // uploaded: pictures come from the library and their framing is written
  // into the picture's name, so every page draws it the same way.
  const myBanner = () => { const b = localStorage.getItem("rc_banner") || ""; return RC.bannerOk(b) ? b : ""; };
  const myRing = () => { const r = (localStorage.getItem("rc_ring") || "").toLowerCase(); return RC.ringOk(r) ? r : ""; };
  let prof = null; // the open draft { pic, banner, name, bio, ring }
  let profKept = null; // a draft left open by tapping outside, picked up next time
  let pickFor = "pic", picPanelEl = null, bannerPanelEl = null;
  let crop = null; // { kind, id, z, x, y, r, nw, nh }
  const profSaved = () => ({ pic: localStorage.getItem("rc_pic") || "", banner: myBanner(), name: localStorage.getItem("rc_name") || "", bio: myBio(), ring: myRing() });
  const profDirty = () => { if (!prof) return false; const s = profSaved(); return prof.pic !== s.pic || prof.banner !== s.banner || prof.name.trim() !== s.name || cleanBio(prof.bio) !== s.bio || prof.ring !== s.ring; };
  function peView(v) {
    for (const k of ["main", "pick", "crop"]) $("pe-" + k).hidden = k !== v;
    $("profile-dialog").dataset.view = v;
  }
  function paintProf() {
    const nm = $("profile-name").value || prof.name || "?";
    const box = $("profile-pic");
    box.textContent = "";
    box.appendChild(RC.ringVars(avatar(nm, "prof-pfp ring-preview", prof.pic), prof.ring));
    paintRings();
    RC.bannerFill($("pe-banner-fill"), prof.banner, nm);
    const f = $("pe-flag"); f.textContent = "";
    const mu = myUser(); const fl = mu && mu.flag ? RC.flagEl(mu.flag) : null; if (fl) f.appendChild(fl);
  }
  function bioCount() {
    const n = [...$("profile-bio").value].length;
    $("profile-bio-count").textContent = `${n}/${BIO_MAX}`;
    $("profile-bio-count").classList.toggle("near", n >= BIO_MAX - 20);
  }
  function bioGrow() { const t = $("profile-bio"); t.style.height = "auto"; t.style.height = Math.min(120, t.scrollHeight) + "px"; }
  // names are letters and numbers only, so anything else never lands in the box
  for (const id of ["name", "profile-name"]) $(id).addEventListener("input", (e) => { const v = e.target.value.replace(/[^A-Za-z0-9]/g, ""); if (v !== e.target.value) e.target.value = v; });
  $("profile-name").addEventListener("input", () => { prof.name = $("profile-name").value; paintProf(); });
  // enter finishes the name instead of pressing the first button in the form
  $("profile-name").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); e.target.blur(); } });
  $("profile-bio").addEventListener("input", () => {
    const t = $("profile-bio");
    const lines = t.value.split("\n");
    if (lines.length > 4) t.value = lines.slice(0, 4).join("\n");
    prof.bio = t.value;
    bioCount(); bioGrow();
  });

  // your colour: green, a preset, or your own colour or two-colour gradient,
  // picked on a colour square or typed as hex. It's your speaking ring and
  // the background of your profile card.
  let ringSlot = 0;
  function paintRings() {
    const w = $("pe-rings"); w.textContent = "";
    const custom = prof.ring && !RC.RINGS.includes(prof.ring);
    const open = !$("pe-ring-custom").hidden;
    for (const r of RC.RINGS) {
      const b = document.createElement("button");
      b.type = "button"; b.className = "ring-sw" + (prof.ring === r && !open ? " on" : "");
      b.style.background = RC.ringCss(r);
      b.setAttribute("role", "radio"); b.setAttribute("aria-checked", String(prof.ring === r));
      b.title = r ? r.replace("-", " to ") : "green (default)";
      b.addEventListener("click", () => { prof.ring = r; $("pe-ring-custom").hidden = true; paintProf(); });
      w.appendChild(b);
    }
    const h = document.createElement("button");
    h.type = "button"; h.className = "ring-sw own" + (custom || open ? " on" : "");
    h.title = "your own colour or gradient";
    h.setAttribute("aria-expanded", String(open));
    if (custom) h.style.background = RC.ringCss(prof.ring); else h.appendChild(icon("plus", 12));
    h.addEventListener("click", () => {
      const c = $("pe-ring-custom");
      c.hidden = !c.hidden;
      if (!c.hidden) { ringSlot = 0; if (!prof.ring) prof.ring = RC.RING_DEFAULT; paintProf(); paintOwnColour(); } else paintRings();
    });
    w.appendChild(h);
  }
  function paintOwnColour() {
    const c = $("pe-ring-custom");
    if (c.hidden) return;
    c.textContent = "";
    const parts = (prof.ring || RC.RING_DEFAULT).split("-");
    if (ringSlot >= parts.length) ringSlot = 0;
    const slots = document.createElement("div");
    slots.className = "own-slots";
    const setRing = (arr) => {
      prof.ring = arr.join("-");
      const box = $("profile-pic").firstChild; if (box) RC.ringVars(box, prof.ring);
      const own = $("pe-rings").querySelector(".ring-sw.own"); if (own) { own.textContent = ""; own.style.background = RC.ringCss(prof.ring); }
    };
    parts.forEach((col, i) => {
      const b = document.createElement("button");
      b.type = "button"; b.className = "own-slot" + (i === ringSlot ? " on" : "");
      const dot = document.createElement("span"); dot.className = "own-dot"; dot.style.background = col;
      b.append(dot, document.createTextNode(parts.length > 1 ? (i ? "second" : "first") : "colour"));
      b.addEventListener("click", (e) => { e.stopPropagation(); ringSlot = i; paintOwnColour(); });
      slots.appendChild(b);
    });
    const two = document.createElement("button");
    two.type = "button"; two.className = "own-slot add";
    if (parts.length > 1) {
      two.append(icon("x", 12), document.createTextNode("one colour"));
      two.title = "use just the first colour";
      two.addEventListener("click", (e) => { e.stopPropagation(); ringSlot = 0; setRing([parts[0]]); paintOwnColour(); });
    } else {
      two.append(icon("plus", 12), document.createTextNode("gradient"));
      two.title = "add a second colour for a gradient";
      two.addEventListener("click", (e) => { e.stopPropagation(); ringSlot = 1; setRing([parts[0], parts[0] === "#e5383b" ? "#3ab7ff" : "#e5383b"]); paintOwnColour(); });
    }
    slots.appendChild(two);
    c.appendChild(slots);
    c.appendChild(colorPicker(parts[ringSlot], (col) => {
      const arr = (prof.ring || RC.RING_DEFAULT).split("-");
      arr[ringSlot] = col;
      setRing(arr);
      const d = slots.children[ringSlot] && slots.children[ringSlot].querySelector(".own-dot"); if (d) d.style.background = col;
    }, { compact: true, open: true }));
  }

  // the chooser: library pictures for your picture, colours or wide photos for the banner
  function openPick(kind) {
    pickFor = kind;
    const isB = kind === "banner";
    $("pe-pick-title").textContent = isB ? "choose a banner" : "choose a picture";
    $("pe-none").hidden = isB ? !prof.banner : !prof.pic;
    $("pe-none").textContent = isB ? "default" : "remove";
    $("pe-reframe").hidden = !(isB ? prof.banner && prof.banner[0] !== "g" : prof.pic);
    $("pe-swatches").hidden = !isB;
    if (isB) paintSwatches();
    if (!isB && !picPanelEl) { picPanelEl = picPanel((n) => startCrop("pic", n)); $("profile-pics").appendChild(picPanelEl); }
    if (isB && !bannerPanelEl) { bannerPanelEl = picPanel((n) => startCrop("banner", n), { onlineOnly: true }); $("profile-pics").appendChild(bannerPanelEl); }
    if (picPanelEl) picPanelEl.hidden = isB;
    if (bannerPanelEl) bannerPanelEl.hidden = !isB;
    peView("pick");
    (isB ? bannerPanelEl : picPanelEl).reset();
  }
  function paintSwatches() {
    const w = $("pe-swatches"); w.textContent = "";
    RC.BANNERS.forEach((g, i) => {
      const b = document.createElement("button");
      b.type = "button"; b.className = "pe-sw" + (prof.banner === "g" + i ? " on" : "");
      b.style.background = `radial-gradient(120% 140% at 20% 0%, ${g[1]}, ${g[2]} 70%)`;
      b.title = g[0]; b.setAttribute("aria-label", g[0] + " banner");
      b.addEventListener("click", () => { prof.banner = "g" + i; paintProf(); peView("main"); });
      w.appendChild(b);
    });
  }
  $("pe-pic").addEventListener("click", () => openPick("pic"));
  $("pe-banner").addEventListener("click", () => openPick("banner"));
  $("pe-none").addEventListener("click", () => { if (pickFor === "banner") prof.banner = ""; else prof.pic = ""; paintProf(); peView("main"); });
  $("pe-reframe").addEventListener("click", () => { const cur = pickFor === "banner" ? prof.banner : prof.pic; const pp = RC.picParts(cur); startCrop(pickFor, pp.id, pp); });
  for (const b of document.querySelectorAll("#profile-dialog .pe-back")) b.addEventListener("click", () => peView(crop && !$("pe-crop").hidden ? "pick" : "main"));

  // the framer: drag to move, slider, wheel or two fingers to zoom, quarter turns for pictures
  function startCrop(kind, id, from) {
    const pp = from || { z: 1, x: 50, y: 50, r: 0 };
    crop = { kind, id, z: Math.round(pp.z * 100), x: pp.x, y: pp.y, r: kind === "pic" ? pp.r : 0, nw: 0, nh: 0 };
    crop.start = { z: crop.z, x: crop.x, y: crop.y, r: crop.r };
    const fr = $("pe-frame");
    fr.classList.toggle("wide", kind === "banner");
    $("pe-rot").hidden = kind === "banner";
    const st = $("pe-stage"); st.textContent = "";
    const im = document.createElement("img");
    im.alt = ""; im.draggable = false; im.className = "pe-img";
    im.addEventListener("load", () => { crop.nw = im.naturalWidth; crop.nh = im.naturalHeight; fr.classList.remove("loading"); });
    im.addEventListener("error", () => { fr.classList.remove("loading"); toast("that picture didn't load, try another"); peView("pick"); });
    fr.classList.add("loading");
    im.src = RC.picUrl(id, true);
    st.appendChild(im);
    paintCrop();
    peView("crop");
  }
  function paintCrop() {
    const im = $("pe-stage").querySelector("img");
    if (im) RC.framePic(im, { z: crop.z / 100, x: crop.x, y: crop.y, r: crop.r });
    $("pe-zoom").value = crop.z;
    $("pe-zoom").style.setProperty("--fill", ((crop.z - 100) / 2) + "%");
    $("pe-reset").disabled = crop.z === crop.start.z && crop.x === crop.start.x && crop.y === crop.start.y && crop.r === crop.start.r;
  }
  const clampP = (v) => Math.max(0, Math.min(100, v));
  function cropPan(dx, dy) {
    const fr = $("pe-stage"), W = fr.clientWidth, H = fr.clientHeight, z = crop.z / 100;
    // turned pictures move the way your finger does
    for (let i = 0; i < crop.r; i++) { const t = dx; dx = dy; dy = -t; }
    let ex = 0, ey = 0;
    if (crop.nw && crop.nh) { const s = Math.max(W / crop.nw, H / crop.nh); ex = crop.nw * s - W; ey = crop.nh * s - H; }
    const kx = W * (z - 1) + z * ex, ky = H * (z - 1) + z * ey;
    if (kx > 0.5) crop.x = clampP(crop.x - dx * 100 / kx);
    if (ky > 0.5) crop.y = clampP(crop.y - dy * 100 / ky);
    paintCrop();
  }
  function cropZoom(z) { crop.z = Math.max(100, Math.min(300, Math.round(z))); paintCrop(); }
  const ptrs = new Map();
  let pinch0 = 0, pinchZ = 100;
  const fr = $("pe-frame");
  fr.addEventListener("pointerdown", (e) => {
    if (!crop) return;
    fr.setPointerCapture(e.pointerId);
    ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (ptrs.size === 2) { const [a, b] = [...ptrs.values()]; pinch0 = Math.hypot(a.x - b.x, a.y - b.y); pinchZ = crop.z; }
    fr.classList.add("dragging");
    e.preventDefault();
  });
  fr.addEventListener("pointermove", (e) => {
    const p = ptrs.get(e.pointerId);
    if (!p) return;
    if (ptrs.size === 1) cropPan(e.clientX - p.x, e.clientY - p.y);
    p.x = e.clientX; p.y = e.clientY;
    if (ptrs.size === 2 && pinch0) { const [a, b] = [...ptrs.values()]; cropZoom(pinchZ * Math.hypot(a.x - b.x, a.y - b.y) / pinch0); }
  });
  for (const ev of ["pointerup", "pointercancel"]) fr.addEventListener(ev, (e) => { ptrs.delete(e.pointerId); pinch0 = 0; if (!ptrs.size) fr.classList.remove("dragging"); });
  fr.addEventListener("wheel", (e) => { if (!crop) return; e.preventDefault(); cropZoom(crop.z * Math.exp(-e.deltaY * 0.0015)); }, { passive: false });
  fr.tabIndex = 0;
  fr.addEventListener("keydown", (e) => {
    const step = e.shiftKey ? 20 : 6, m = { ArrowLeft: [step, 0], ArrowRight: [-step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] }[e.key];
    if (m) { e.preventDefault(); cropPan(m[0], m[1]); }
    else if (e.key === "+" || e.key === "=") cropZoom(crop.z + 10);
    else if (e.key === "-") cropZoom(crop.z - 10);
  });
  $("pe-zoom").addEventListener("input", (e) => cropZoom(+e.target.value));
  $("pe-rot").addEventListener("click", () => { crop.r = (crop.r + 1) % 4; paintCrop(); });
  $("pe-reset").addEventListener("click", () => { Object.assign(crop, crop.start); paintCrop(); });
  $("pe-crop-cancel").addEventListener("click", () => peView("pick"));
  $("pe-crop-ok").addEventListener("click", () => {
    const n = RC.picName(crop.id, crop.z, crop.x, crop.y, crop.r);
    if (crop.kind === "banner") prof.banner = n; else prof.pic = n;
    crop = null;
    paintProf();
    peView("main");
  });

  function openProfile(focusBio) {
    prof = profKept || profSaved();
    profKept = null;
    $("profile-error").hidden = true;
    $("pe-ring-custom").hidden = !(prof.ring && !RC.RINGS.includes(prof.ring));
    ringSlot = 0;
    paintOwnColour();
    $("profile-name").value = prof.name;
    $("profile-bio").value = prof.bio;
    bioCount();
    paintProf();
    peView("main");
    $("profile-dialog").showModal();
    bioGrow();
    if (focusBio === true) $("profile-bio").focus();
    else document.activeElement && document.activeElement.blur && document.activeElement.blur();
  }
  // tapping outside or escape keeps what you changed for next time;
  // cancel is the way to throw it away
  $("profile-dialog").addEventListener("close", () => {
    const v = $("profile-dialog").returnValue;
    if (v !== "cancel" && v !== "saved" && profDirty()) { profKept = prof; toast("your changes are kept until you save or cancel"); }
    $("profile-dialog").returnValue = "";
    crop = null;
  });
  $("profile-dialog").addEventListener("cancel", (e) => {
    // escape steps back out of the chooser or framer first
    if ($("profile-dialog").dataset.view !== "main") { e.preventDefault(); peView($("profile-dialog").dataset.view === "crop" ? "pick" : "main"); }
  });
  $("profile-form").addEventListener("submit", (e) => {
    if (e.submitter && e.submitter.value === "cancel") { profKept = null; return; }
    e.preventDefault();
    const name = $("profile-name").value.trim();
    const bio = cleanBio($("profile-bio").value);
    const banner = RC.bannerOk(prof.banner) ? prof.banner : "";
    if (bio !== myBio() || banner !== myBanner()) {
      if (bio) localStorage.setItem("rc_bio", bio); else localStorage.removeItem("rc_bio");
      if (banner) localStorage.setItem("rc_banner", banner); else localStorage.removeItem("rc_banner");
      send({ t: "bioRes", to: "*", bio, banner });
    }
    const picNew = prof.pic !== (localStorage.getItem("rc_pic") || ""), ringNew = prof.ring !== myRing();
    if (picNew || ringNew) {
      if (prof.pic) localStorage.setItem("rc_pic", prof.pic); else localStorage.removeItem("rc_pic");
      if (prof.ring) localStorage.setItem("rc_ring", prof.ring); else localStorage.removeItem("rc_ring");
      const m = { t: "setPic" };
      if (picNew) m.pic = prof.pic;
      if (ringNew) m.ring = prof.ring;
      send(m);
    }
    if (name && name !== localStorage.getItem("rc_name")) return send({ t: "rename", name }); // closes once the server agrees
    $("profile-dialog").close("saved");
  });

  // ---------- browse channels with the channel still playing ----------
  // The directory opens inside this page, so the connection and the audio
  // never stop; the channel shrinks to a small player near the bottom.
  let browsing = false, browseReady = false, redrawRooms = null;
  function showBrowse(on) {
    browsing = on;
    document.body.classList.toggle("browsing", on);
    $("browse").hidden = !on;
    $("mini").hidden = !on;
    if (on) {
      closeMenu();
      if (!browseReady) {
        browseReady = true;
        redrawRooms = RC.renderRooms($("rooms-list"), $("cat-tabs"), { search: $("room-search"), sortEl: $("sort-tabs"), current: () => CODE, onCurrent: exitBrowse });
      } else if (redrawRooms) redrawRooms();
      document.title = "radiochan";
      paintMini();
    } else setTitle(nowTitle, nowFm);
  }
  function enterBrowse() {
    if (browsing || !me) return;
    history.pushState({ rcBrowse: true }, "", "/channels/");
    showBrowse(true);
  }
  function exitBrowse() {
    if (!browsing) return;
    if (history.state && history.state.rcBrowse) history.back(); // popstate does the rest
    else showBrowse(false);
  }
  window.addEventListener("popstate", () => showBrowse(!!(history.state && history.state.rcBrowse) && !!me));
  $("browse-btn").addEventListener("click", enterBrowse);
  $("logo-link").addEventListener("click", (e) => {
    if (!me) return; // not tuned in: the link just goes to the directory
    e.preventDefault();
    if (!browsing) enterBrowse();
  });
  $("mini-open").addEventListener("click", exitBrowse);
  $("mini-expand").addEventListener("click", exitBrowse);
  $("mini-leave").addEventListener("click", () => {
    leaving = true;
    wantJoin = false;
    if (ws) ws.close(1000, "bye");
    teardownMedia();
    location.replace("/channels/");
  });
  $("mini-mute").addEventListener("click", () => $("mute-btn").click());

  function paintMini() {
    if (!browsing) return;
    $("mini-fm").textContent = curFm ? `${curFm} fm` : "";
    $("mini-name").textContent = ""; if (nowTitle) RC.emojify($("mini-name"), `\u201c${nowTitle}\u201d`);
    const stage = users.filter((u) => u.stage).sort((a, b) => (b.host - a.host) || (a.since - b.since));
    const cast = $("mini-cast");
    const want = stage.map((u) => u.id + ":" + u.name + ":" + (u.pic || "")).join("|");
    if (cast.dataset.k !== want) {
      cast.dataset.k = want;
      cast.textContent = "";
      for (const u of stage) {
        const a = avatar(u.name, "mini-pfp", u.pic);
        a.dataset.uid = u.id;
        a.title = u.name;
        cast.appendChild(a);
      }
    }
    paintMiniSub();
    const mine = myUser();
    const mm = $("mini-mute");
    mm.hidden = !(mine && mine.stage);
    if (!mm.hidden) {
      const off = selfMuted || mine.hostMuted;
      mm.textContent = "";
      mm.appendChild(icon(off ? "micOff" : "mic", 17));
      mm.classList.toggle("off", !!off);
      mm.disabled = !!mine.hostMuted;
      mm.title = mine.hostMuted ? "muted by host" : off ? "unmute" : "mute";
    }
  }
  let miniTalker = "";
  function paintMiniSub() {
    const u = miniTalker && users.find((x) => x.id === miniTalker);
    const n = users.filter((x) => !x.host).length;
    $("mini-sub").textContent = u ? `${u.name} is talking` : `${n} listening`;
  }
  // Called every frame while browsing: each speaker's picture swells with
  // their voice and whoever leads the room grows, on the same spring as the stage.
  function stepMini(levels) {
    let top = "", topP = 0.12;
    for (const el of $("mini-cast").children) {
      const uid = el.dataset.uid;
      const f = focus.get(uid);
      const L = levels.get(uid) || 0;
      const fx = f ? f.x : 0;
      const size = 30 + 7 * fx + 5 * L;
      el.style.width = el.style.height = size.toFixed(1) + "px";
      el.style.fontSize = (size * 0.42).toFixed(1) + "px";
      // their ring hugs the picture while they talk, and nothing shows while they don't
      if (L > 0.03) { const [ca, cb] = ringFor(uid); el.style.boxShadow = `0 0 0 ${(1.5 + L * 1.5).toFixed(1)}px ${ca}, 0 0 ${(4 + L * 12).toFixed(0)}px ${hexA(cb, 0.25 + L * 0.5)}`; }
      else el.style.boxShadow = "";
      el.style.opacity = (0.72 + 0.28 * Math.max(0, Math.min(1, fx + 1))).toFixed(2);
      if (f && f.pres > topP) { topP = f.pres; top = uid; }
    }
    if (top !== miniTalker) { miniTalker = top; paintMiniSub(); }
  }

  $("leave-room").addEventListener("click", () => {
    leaving = true;
    wantJoin = false;
    if (ws) ws.close(1000, "bye");
    teardownMedia();
    location.href = "/channels/";
  });
  $("sound-btn").addEventListener("click", () => {
    audioCtx && audioCtx.resume();
    for (const p of pulled.values()) p.audio.play().catch(() => {});
    $("sound-btn").hidden = true;
  });

  let toastTimer;
  function toast(text) {
    const t = $("toast");
    t.textContent = text;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (t.hidden = true), 3500);
  }

  // ---------- publishing (on stage) ----------
  // The mic goes through the on-device voice chain (assets/voice.js): noise
  // removal, auto level, tone, de-esser, compressor, limiter. What comes out
  // is what gets sent.
  async function getMic() {
    const cap = await RCVoice.capture();
    cap.onVad = (on) => { if (selfMuted) mutedVoice(on); else setTalking(on); };
    cap.onMeter = (m) => { if (soundOpen) paintMeter(m); };
    cap.onClip = micClipped;
    return cap;
  }

  // Quiet seats free themselves: a minute without a word mutes your mic, and
  // five minutes without one takes you off the stage (hosts and co-hosts stay).
  const IDLE_MUTE_MS = 60000, IDLE_SEAT_MS = 300000;
  let heardAt = 0, openAt = 0, idleSeat = false, idleOpen = false;
  setInterval(() => {
    const mine = myUser();
    const seated = !!(mine && mine.stage);
    const now = Date.now();
    const open = seated && !selfMuted && !mine.hostMuted;
    if (seated && !idleSeat) heardAt = now;      // just seated
    if (open && !idleOpen) openAt = now;         // just unmuted
    idleSeat = seated; idleOpen = open;
    if (!seated) return;
    if (talking) { heardAt = openAt = now; return; }
    if (!amHost && now - heardAt > IDLE_SEAT_MS) {
      idleSeat = false;
      send({ t: "leaveStage" });
      return toast("you left the stage after five quiet minutes. raise your hand to come back");
    }
    if (open && now - Math.max(heardAt, openAt) > IDLE_MUTE_MS) {
      idleOpen = false;
      $("mute-btn").click();
      toast("muted after a quiet minute. unmute when you want to talk");
    }
  }, 2000);

  let lastTalkPing = 0, talkOffTimer = 0;
  function setTalking(on) {
    talking = on;
    if (on) heardAt = openAt = Date.now();
    clearInterval(talkTimer);
    clearTimeout(talkOffTimer);
    if (oneVoice) send({ t: "vad", on });
    // Tell the directory when you've gone quiet (after a short pause, so the
    // gaps between words don't flicker the ring), instead of leaving it on
    // for the next 13 seconds.
    if (!on && lastTalkPing) talkOffTimer = setTimeout(() => {
      if (talking || !lastTalkPing) return;
      lastTalkPing = 0;
      send({ t: "talk", on: false });
    }, 1500);
    // A light "someone is talking here" ping, for the directory's buzzing
    // order and the free-data meter, every 10 s while you talk.
    const ping = () => { if (Date.now() - lastTalkPing > 9500) { lastTalkPing = Date.now(); send({ t: "talk" }); } };
    if (on) {
      ping();
      talkTimer = setInterval(() => {
        if (!talking) return;
        if (oneVoice) send({ t: "vad", on: true }); // keep-alive while a long sentence runs
        ping();
      }, 10000);
    }
    renderGap();
  }

  function closeCap() {
    if (micCap) micCap.stop();
    micCap = null;
    if (talking) setTalking(false);
    clearTimeout(mutedTimer); clearTimeout(mutedSpeech);
    mutedTimer = mutedSpeech = 0;
  }

  // "you're muted": after you mute, the mic can stay open on this device for
  // up to five minutes, sending nothing, so that if you start talking you get
  // a quiet hint instead of talking to no one. Only real speech counts (the
  // voice detector, not noise), and the hint comes at most every 20 seconds.
  // Off in the sound settings, and never while listening is paused.
  const MUTED_KEEP_MS = 5 * 60000, MUTED_SPEECH_MS = 700, MUTED_GAP_MS = 20000;
  let mutedTimer = 0, mutedSpeech = 0, mutedHintAt = 0;
  const mutedHintOn = () => localStorage.getItem("rc_muted_hint") !== "0";
  function mutedListen() {
    if (!micCap || !mutedHintOn() || listenPaused || !canTalk()) return releaseMic();
    clearTimeout(mutedTimer);
    mutedTimer = setTimeout(() => { if (selfMuted) releaseMic(); }, MUTED_KEEP_MS);
  }
  function mutedVoice(on) {
    clearTimeout(mutedSpeech);
    mutedSpeech = 0;
    if (on) mutedSpeech = setTimeout(() => {
      mutedSpeech = 0;
      if (!selfMuted || !micCap || listenPaused || !canTalk() || Date.now() - mutedHintAt < MUTED_GAP_MS) return;
      mutedHintAt = Date.now();
      showMutedHint();
    }, MUTED_SPEECH_MS);
  }
  let mutedTip = null;
  function showMutedHint(note) {
    const btn = $("mute-btn");
    if (!btn || btn.hidden) return;
    const ico = btn.querySelector(".ico") || btn;
    const r = ico.getBoundingClientRect();
    if (!r.width) return;
    if (!mutedTip) {
      mutedTip = document.createElement("div");
      mutedTip.className = "muted-tip";
      mutedTip.setAttribute("role", "status");
      mutedTip.addEventListener("click", () => { const unmute = !mutedTip.note; hideMutedHint(); if (unmute && selfMuted) btn.click(); });
      document.body.appendChild(mutedTip);
    }
    const fine = matchMedia("(pointer: fine)").matches;
    mutedTip.note = !!note;
    mutedTip.classList.toggle("wrap", !!note);
    mutedTip.textContent = note ? note : fine && RCVoice.settings.ptt ? "you're muted. hold space to talk" : fine ? "you're muted. press m to talk" : "you're muted. tap to talk";
    mutedTip.style.left = r.left + r.width / 2 + "px";
    mutedTip.style.top = r.top - 10 + "px";
    mutedTip.classList.remove("show");
    void mutedTip.offsetWidth;
    mutedTip.classList.add("show");
    btn.classList.remove("nudge");
    void btn.offsetWidth;
    if (!note) btn.classList.add("nudge");
    clearTimeout(mutedTip.t);
    mutedTip.t = setTimeout(hideMutedHint, note ? 7000 : 3500);
  }
  // A mic turned up so far that its loudest moments are cut flat. Short cuts
  // are redrawn on the device (see voice.js); when they come too often or
  // too long to redraw, the speaker gets one quiet tip, at most every 10 min.
  const CLIP_TIP_GAP_MS = 10 * 60000;
  let clipBad = [], clipTipAt = 0;
  function micClipped(c) {
    if (selfMuted || !(c.long >= 3 || c.fixed >= 100)) return;
    const now = Date.now();
    clipBad = clipBad.filter((t) => now - t < 10000);
    clipBad.push(now);
    if (clipBad.length < 3 || now - clipTipAt < CLIP_TIP_GAP_MS) return;
    clipTipAt = now; clipBad = [];
    showMutedHint("your mic is too loud and crackles. turn its input down a little");
  }
  function hideMutedHint() {
    if (mutedTip) mutedTip.classList.remove("show");
    const btn = $("mute-btn");
    if (btn) btn.classList.remove("nudge");
  }

  // A silent stand-in for the mic. While you're muted (and when you first
  // take a seat) this is what your connection carries: a trickle of empty
  // packets, so the voice server never drops your seat's audio for being idle
  // (it does after 30 quiet seconds), and unmuting is an instant swap with no
  // reconnect. The real mic stays fully closed meanwhile.
  let hush = null;
  function silentTrack() {
    if (hush && hush.readyState === "live") return hush;
    hush = null;
    try {
      audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
      const src = audioCtx.createConstantSource();
      src.offset.value = 0;
      const dest = audioCtx.createMediaStreamDestination();
      dest.channelCount = 1;
      src.connect(dest);
      src.start();
      hush = dest.stream.getAudioTracks()[0];
    } catch (e) { console.warn("no silent track", e); }
    return hush;
  }

  function releaseMic() {
    if (pubSender) pubSender.replaceTrack(silentTrack()).catch(() => {});
    closeCap();
    meters.delete(me);
  }

  // Reopen the mic after a setting that changes how it is captured.
  async function reopenMic() {
    if (!pubSender || selfMuted || !micCap) return;
    try {
      const next = await getMic();
      if (selfMuted || !pubSender) { next.stop(); return; }
      const old = micCap;
      micCap = next;
      await pubSender.replaceTrack(next.stream.getAudioTracks()[0]);
      old.stop();
      watchLevel(me, next.stream);
    } catch (err) { console.warn("mic reopen failed", err); }
  }

  // Opus tuning: speech-optimised full-band mono with forward error correction,
  // DTX (near-zero traffic in silence) and a 64 kbps target. `ptime` (only on
  // the answer to what you send) sets the packet length your browser uses.
  function tuneOpus(sdp, ptime) {
    const m = sdp.match(/a=rtpmap:(\d+) opus\/48000/i);
    if (!m) return sdp;
    const pt = m[1];
    const want = { minptime: 10, useinbandfec: 1, usedtx: 1, stereo: 0, "sprop-stereo": 0, maxplaybackrate: 48000, "sprop-maxcapturerate": 48000, maxaveragebitrate: AUDIO_KBPS * 1000, cbr: 0 };
    let out = sdp.replace(new RegExp(`a=fmtp:${pt} ([^\\r\\n]*)`), (line, params) => {
      const kv = {};
      params.split(";").forEach((p) => { const [k, v] = p.trim().split("="); if (k) kv[k] = v; });
      Object.assign(kv, want);
      return `a=fmtp:${pt} ` + Object.entries(kv).map(([k, v]) => `${k}=${v}`).join(";");
    });
    if (ptime) {
      const nl = out.includes("\r\n") ? "\r\n" : "\n";
      out = out.split(/(?=\r?\nm=)/).map((sec) => {
        if (!new RegExp(`a=rtpmap:${pt} opus/48000`, "i").test(sec)) return sec;
        sec = sec.replace(/\r?\na=(?:max)?ptime:\d+/g, "");
        return sec.replace(new RegExp(`(a=fmtp:${pt} [^\\r\\n]*)`), `$1${nl}a=ptime:${ptime}`);
      }).join("");
    }
    return out;
  }

  // `reuse` is a mic that is already open (when a dropped connection is being
  // rebuilt), so the rebuild never closes and reopens your mic.
  async function startPublishing(reuse) {
    if (publishing) { if (reuse && reuse !== micCap) reuse.stop(); return; }
    const mine = myUser();
    if (mine && mine.hostMuted) { if (reuse) reuse.stop(); return; }
    publishing = true;
    try {
      let track = silentTrack() || "audio";
      if (!selfMuted) {
        micCap = reuse || await getMic();
        if (!publishing) { closeCap(); return; }
        track = micCap.stream.getAudioTracks()[0];
        try { track.contentHint = "speech"; } catch {}
        watchLevel(me, micCap.stream);
      } else if (reuse) reuse.stop();
      if (isPrivate) await setupE2ee();
      const pc = new RTCPeerConnection(pcConfig());
      pubPC = pc;
      const tr = pc.addTransceiver(track, {
        direction: "sendonly",
        sendEncodings: [{ maxBitrate: AUDIO_KBPS * 1000, priority: "high", networkPriority: "high" }],
      });
      pubSender = tr.sender;
      protect(tr.sender, "enc");
      watchConnection(pc, healPub);
      await pc.setLocalDescription(await pc.createOffer());
      const res = await rtc("push", { sdp: { type: "offer", sdp: pc.localDescription.sdp }, mid: tr.mid });
      if (pubPC !== pc) return;
      // 40 ms packets; if a browser refuses that answer, the plain one still works
      try { await pc.setRemoteDescription({ type: "answer", sdp: tuneOpus(res.sdp.sdp, SEND_PTIME) }); }
      catch (e) { console.warn("40 ms packets refused", e); await pc.setRemoteDescription({ type: "answer", sdp: tuneOpus(res.sdp.sdp) }); }
    } catch (err) {
      console.warn("publish failed", err);
      const denied = err && (err.name === "NotAllowedError" || err.name === "NotFoundError");
      toast(denied ? "No microphone access, so you can't speak. Check your browser's mic permission." : "Couldn't start your mic: " + err.message);
      stopPublishing();
      if (denied) send({ t: "leaveStage" });
    }
  }

  function stopPublishing() {
    publishing = false;
    closeCap();
    if (pubPC) pubPC.close();
    pubPC = null;
    pubSender = null;
    meters.delete(me);
  }

  // ---------- self-healing connections ----------
  // A voice connection that stalls (wifi to mobile data, a router hiccup, a
  // laptop waking up) is rebuilt after 2.5 seconds instead of waiting the
  // browser's 30 seconds to call it failed. Your mic stays open through it.
  function watchConnection(pc, heal) {
    let timer = 0;
    const check = () => {
      clearTimeout(timer);
      const s = pc.connectionState || pc.iceConnectionState;
      if (s === "failed") heal(pc);
      else if (s === "disconnected") timer = setTimeout(() => {
        const n = pc.connectionState || pc.iceConnectionState;
        if (n === "disconnected" || n === "failed") heal(pc);
      }, 2500);
    };
    pc.addEventListener("connectionstatechange", check);
    pc.addEventListener("iceconnectionstatechange", check);
  }
  // no more than four rebuilds a minute, so a dead network can't spin
  const heals = [];
  function mayHeal() {
    const now = Date.now();
    while (heals.length && now - heals[0] > 60000) heals.shift();
    if (heals.length >= 4) return false;
    heals.push(now);
    return true;
  }
  let healingPub = false;
  async function healPub(pc) {
    if (pc !== pubPC || healingPub || !publishing || !ws || ws.readyState !== 1) return;
    if (!mayHeal()) return;
    healingPub = true;
    const keep = micCap;
    micCap = null; // carried over, not closed
    stopPublishing();
    try {
      const mine = myUser();
      if (mine && mine.stage && !mine.hostMuted) await startPublishing(keep);
      else if (keep) keep.stop();
      rerouteAll();
    } finally { healingPub = false; }
  }
  function healSub(pc) {
    if (pc !== subPC || !ws || ws.readyState !== 1) return;
    if (!mayHeal()) return;
    resetSub();
    syncSubscriptions();
  }
  // the network itself changed: let any stalled connection heal at once
  window.addEventListener("online", () => {
    for (const [pc, heal] of [[pubPC, healPub], [subPC, healSub]]) {
      if (pc && /disconnected|failed/.test(pc.connectionState || pc.iceConnectionState)) heal(pc);
    }
  });

  // ---------- listening ----------
  // The SFU session is created right before the first pull, because an SFU
  // session with no connected PeerConnection expires.
  function startListening() {
    resetSub();
    syncSubscriptions();
  }

  function resetSub() {
    if (subPC) subPC.close();
    subPC = null;
    subReady = null;
    for (const p of pulled.values()) { unroute(p); p.audio.remove(); }
    pulled.clear();
    midToTrack.clear();
  }

  // A floor under the jitter buffer. Voices arrive in 40 ms packets, and a
  // lost packet can be rebuilt from the copy carried in the next one, but
  // only if the next one has arrived before the gap is played. Listeners get
  // room for that (a dropped packet becomes a clean repair instead of a
  // glitch) and hear the channel about a tenth of a second later, which
  // nobody in the audience notices. On stage, where people talk back and
  // forth, the floor stays short.
  const jitterMs = () => { const m = myUser(); return m && m.stage ? 60 : 140; };
  let jitterNow = 0;
  function setJitter(r, ms) {
    try { if ("jitterBufferTarget" in r) r.jitterBufferTarget = ms; else r.playoutDelayHint = ms / 1000; } catch {}
  }
  function syncJitter() {
    const ms = jitterMs();
    if (ms === jitterNow || !subPC) return;
    jitterNow = ms;
    for (const r of subPC.getReceivers()) setJitter(r, ms);
  }

  function ensureSub() {
    if (subReady) return subReady;
    subPC = new RTCPeerConnection(pcConfig());
    subPC.ontrack = (ev) => {
      try { protect(ev.receiver, "dec"); } catch (e) { console.warn("decrypt setup failed", e); return; }
      const name = midToTrack.get(ev.transceiver.mid);
      const p = name && pulled.get(name);
      if (!p) return;
      setJitter(ev.receiver, jitterMs());
      const stream = new MediaStream([ev.track]);
      p.stream = stream;
      p.audio.srcObject = stream;
      sinkTo(p.audio);
      p.audio.play().catch(() => { $("sound-btn").hidden = false; });
      applyVolume(p);
      watchLevel(p.speaker, stream);
    };
    watchConnection(subPC, healSub);
    subReady = rtc("subSession", {});
    return subReady;
  }

  // ---------- forgotten tabs ----------
  // Every voice you hear is data the channel pays for. After two hours with
  // no tap, key or look at the page, a listener (not someone on stage) is
  // asked whether they're still there; five minutes later, with no answer,
  // the sound pauses until they tap. Chat and everything else stay live.
  const STILL_ASK_MS = 2 * 3600 * 1000, STILL_PAUSE_MS = 5 * 60 * 1000;
  let activeAt = Date.now(), stillAskedAt = 0, soundPaused = false;
  const baseTitle = () => document.title.replace(/^still listening\? · /, "");
  function stillHere() {
    activeAt = Date.now();
    if (stillAskedAt) { stillAskedAt = 0; $("still-btn").hidden = true; document.title = baseTitle(); }
    if (soundPaused) {
      soundPaused = false;
      $("still-btn").hidden = true;
      document.title = baseTitle();
      if (me) startListening();
    }
  }
  for (const ev of ["pointerdown", "keydown", "wheel", "touchstart"]) document.addEventListener(ev, stillHere, { capture: true, passive: true });
  document.addEventListener("visibilitychange", () => { if (!document.hidden) stillHere(); });
  setInterval(() => {
    const mine = myUser();
    if (!me || (mine && mine.stage) || soundPaused) { if (mine && mine.stage) activeAt = Date.now(); return; }
    const now = Date.now();
    if (!stillAskedAt && now - activeAt > STILL_ASK_MS) {
      stillAskedAt = now;
      const b = $("still-btn");
      b.lastChild.textContent = " still listening? tap to keep the sound on";
      b.hidden = false;
      document.title = "still listening? · " + baseTitle();
    } else if (stillAskedAt && now - stillAskedAt > STILL_PAUSE_MS) {
      stillAskedAt = 0;
      soundPaused = true;
      resetSub();
      const b = $("still-btn");
      b.lastChild.textContent = " sound paused while you were away. tap to listen";
      b.hidden = false;
    }
  }, 15000);
  $("still-btn").addEventListener("click", stillHere);

  let syncRetry = 0;
  function syncSubscriptions() {
    if (!me || soundPaused) return;
    subChain = subChain.then(doSync).then(
      () => { syncRetry = 0; },
      (e) => {
        console.warn("sync failed, retrying", e);
        resetSub();
        if (syncRetry++ < 5) setTimeout(syncSubscriptions, 1000 * syncRetry);
      }
    );
  }

  // A voice you've turned all the way down, or every voice while you've
  // paused listening, isn't fetched at all: no data is spent on sound
  // nobody hears. The voice server only stops sending when the connection
  // closes, so dropping one means rebuilding the rest (a moment's gap).
  const heard = (u) => !listenPaused && !(vols.has(u.id) && vols.get(u.id) === 0);
  async function doSync() {
    if (!me) return;
    const live = users.filter((u) => u.stage && u.track && u.id !== me && heard(u));
    if ([...pulled.values()].some((p) => { const u = users.find((x) => x.id === p.speaker); return u && u.stage && !heard(u); })) resetSub();
    const liveNames = new Set(live.map((u) => u.track));
    for (const [name, p] of pulled) {
      if (!liveNames.has(name)) {
        unroute(p);
        p.audio.srcObject = null;
        p.audio.remove();
        pulled.delete(name);
        if (meters.get(p.speaker) && meters.get(p.speaker).stream === p.stream) meters.delete(p.speaker);
      }
    }
    if (midToTrack.size > 40) resetSub();

    const need = live.filter((u) => !pulled.has(u.track));
    if (!need.length) return;
    await ensureSub();
    const res = await rtc("pull", { speakers: need.map((u) => u.id) });
    for (const t of res.tracks || []) {
      if (t.error || !t.mid) continue;
      const spk = need.find((u) => u.track === t.trackName);
      if (!spk) continue;
      const audio = document.createElement("audio");
      audio.autoplay = true;
      $("audio-sink").appendChild(audio);
      pulled.set(t.trackName, { mid: t.mid, speaker: spk.id, audio, stream: null });
      midToTrack.set(t.mid, t.trackName);
    }
    if (res.renegotiate && res.sdp) {
      await subPC.setRemoteDescription(res.sdp);
      const answer = await subPC.createAnswer();
      // Our answer asks for the same full-band 64 kbps Opus settings.
      await subPC.setLocalDescription({ type: "answer", sdp: tuneOpus(answer.sdp) });
      await rtc("renegotiate", { sdp: { type: "answer", sdp: subPC.localDescription.sdp } });
    }
  }

  // ---------- how you hear others (only on this device) ----------
  // Each voice normally plays through a plain audio element, so the browser's
  // echo cancellation keeps working; its volume carries your per-person
  // slider and the "one voice at a time" turn-down. Voices go through WebAudio
  // only for more than 100% volume, or for clarity boost / night mode (which
  // are held back while you're on stage unless you're wearing headphones).
  const vols = new Map();
  const DUCK = 0.2; // about -14 dB
  let bus = null;

  // While you're on stage without headphones, voices stay on the plain path
  // so the browser's echo cancellation can hear them.
  function safeForFx() {
    const mine = myUser();
    return !(mine && mine.stage) || RCVoice.settings.headphones;
  }
  function fxOn() {
    const s = RCVoice.settings;
    return (s.clarity || s.night) && safeForFx();
  }

  function ducked(uid) {
    if (!oneVoice) return false;
    const u = users.find((x) => x.id === uid);
    if (!u || u.host) return false;
    return floor.host || (!!floor.uid && floor.uid !== uid);
  }

  function buildBus() {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    if (bus) { for (const n of bus.nodes) { try { n.disconnect(); } catch {} } }
    else bus = { input: audioCtx.createGain(), nodes: [] };
    const s = RCVoice.settings;
    bus.nodes = [];
    let tail = bus.input;
    try { tail.disconnect(); } catch {}
    const add = (n) => { tail.connect(n); bus.nodes.push(n); tail = n; };
    if (s.clarity) {
      const mud = audioCtx.createBiquadFilter(); mud.type = "peaking"; mud.frequency.value = 280; mud.Q.value = 0.9; mud.gain.value = -2.5;
      const pres = audioCtx.createBiquadFilter(); pres.type = "highshelf"; pres.frequency.value = 3200; pres.gain.value = 4;
      add(mud); add(pres);
    }
    if (s.night) {
      const c = audioCtx.createDynamicsCompressor();
      c.threshold.value = -34; c.knee.value = 14; c.ratio.value = 6; c.attack.value = 0.004; c.release.value = 0.22;
      const up = audioCtx.createGain(); up.gain.value = 1.6;
      add(c); add(up);
    }
    tail.connect(audioCtx.destination);
  }

  function unroute(p) {
    clearInterval(p.ramp);
    if (p.gain) { try { p.gain.disconnect(); } catch {} p.gain = null; }
    if (p.src) { try { p.src.disconnect(); } catch {} p.src = null; }
    p.out = null;
  }

  function applyVolume(p) {
    const v = listenPaused ? 0 : (vols.has(p.speaker) ? vols.get(p.speaker) : 1) * (ducked(p.speaker) ? DUCK : 1);
    const fx = fxOn();
    clearInterval(p.ramp);
    if (!fx && v <= 1) {
      if (p.gain) unroute(p);
      p.audio.muted = false;
      // glide over ~150 ms so a turn-down never clicks
      const from = p.audio.volume;
      let i = 0;
      if (Math.abs(from - v) < 0.02) { p.audio.volume = v; return; }
      p.ramp = setInterval(() => {
        i++;
        p.audio.volume = Math.max(0, Math.min(1, from + (v - from) * (i / 8)));
        if (i >= 8) clearInterval(p.ramp);
      }, 19);
      return;
    }
    if (!p.stream) return;
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    if (fx && !bus) buildBus();
    if (!p.gain) {
      p.src = audioCtx.createMediaStreamSource(p.stream);
      p.gain = audioCtx.createGain();
      p.gain.gain.value = v;
      p.src.connect(p.gain);
      p.out = null;
    }
    const out = fx ? bus.input : audioCtx.destination;
    if (p.out !== out) { try { p.gain.disconnect(); } catch {} p.gain.connect(out); p.out = out; }
    p.gain.gain.setTargetAtTime(v, audioCtx.currentTime, 0.05);
    p.audio.muted = true;
  }
  function rerouteAll() {
    for (const p of pulled.values()) applyVolume(p);
  }
  let volSync = 0;
  function setVolume(uid, v) {
    const was = vols.has(uid) ? vols.get(uid) : 1;
    vols.set(uid, v);
    for (const p of pulled.values()) if (p.speaker === uid) applyVolume(p);
    // to or from silent: fetch that voice or stop fetching it, once the slider rests
    if ((was === 0) !== (v === 0) || v === 0) { clearTimeout(volSync); volSync = setTimeout(syncSubscriptions, 1500); }
  }

  function teardownMedia() {
    if (leaving) stopBackground();
    stopPublishing();
    resetSub();
    subChain = Promise.resolve();
    meters.clear();
  }

  // ---------- where sound comes out ----------
  function sinkTo(el) {
    const id = RCVoice.settings.outId || "";
    if (el && el.setSinkId && el.sinkId !== id) el.setSinkId(id).catch(() => {});
  }
  function applySink() {
    for (const p of pulled.values()) sinkTo(p.audio);
    try { if (checkAudio) sinkTo(checkAudio); } catch {} // not set up yet on first load
    const id = RCVoice.settings.outId || "";
    if (audioCtx && audioCtx.setSinkId && audioCtx.sinkId !== id) audioCtx.setSinkId(id).catch(() => {});
  }
  const canPickOut = typeof HTMLMediaElement !== "undefined" && "setSinkId" in HTMLMediaElement.prototype;

  // Plugging in a headset mid-talk: if you haven't picked a mic, yours moves
  // to the new default device by itself, the way a phone call does.
  let defaultMic = "";
  async function defaultMicKey() {
    try {
      const all = await navigator.mediaDevices.enumerateDevices();
      const d = all.find((x) => x.kind === "audioinput" && x.deviceId === "default");
      return d ? d.groupId + d.label : "";
    } catch { return ""; }
  }
  if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
    defaultMicKey().then((k) => (defaultMic = k));
    navigator.mediaDevices.addEventListener("devicechange", async () => {
      const k = await defaultMicKey();
      const moved = k && defaultMic && k !== defaultMic;
      defaultMic = k;
      if (moved && !RCVoice.settings.micId && micCap) { reopenMic(); toast("switched to your new mic"); }
      if (soundOpen) renderSound();
    });
  }

  // ---------- connection quality ----------
  // Read from the browser's own counters for your voice connections: round
  // trip to the voice server, packets lost on the way in and on the way out,
  // and the jitter the network adds.
  const statPrev = new WeakMap();
  let net = null;
  let upBad = 0, upWarnedAt = 0;
  async function readNet() {
    const o = { rtt: 0, loss: null, jitter: null, up: null };
    for (const [kind, pc] of [["sub", subPC], ["pub", pubPC]]) {
      if (!pc) continue;
      let rep;
      try { rep = await pc.getStats(); } catch { continue; }
      let lost = 0, recv = 0, jit = 0, nj = 0;
      rep.forEach((r) => {
        if (r.type === "candidate-pair" && r.state === "succeeded" && (r.nominated || r.selected) && r.currentRoundTripTime) o.rtt = Math.max(o.rtt, r.currentRoundTripTime * 1000);
        if (kind === "sub" && r.type === "inbound-rtp" && (r.kind || r.mediaType) === "audio") {
          lost += Math.max(0, r.packetsLost || 0); recv += r.packetsReceived || 0;
          if (r.jitter != null) { jit = Math.max(jit, r.jitter); nj++; }
        }
        if (kind === "pub" && r.type === "remote-inbound-rtp" && (r.kind || r.mediaType) === "audio") {
          if (r.fractionLost != null) o.up = r.fractionLost;
          if (r.roundTripTime) o.rtt = Math.max(o.rtt, r.roundTripTime * 1000);
        }
      });
      if (kind === "sub") {
        const pv = statPrev.get(pc) || { lost: 0, recv: 0 };
        const dl = lost - pv.lost, dr = recv - pv.recv;
        statPrev.set(pc, { lost, recv });
        if (dl + dr >= 20) o.loss = dl / (dl + dr);
        if (nj) o.jitter = jit * 1000;
      }
    }
    return o;
  }
  function gradeNet(o) {
    const loss = Math.max(o.loss || 0, o.up || 0);
    if (loss > 0.06 || o.rtt > 400 || (o.jitter || 0) > 60) return "poor";
    if (loss > 0.02 || o.rtt > 180 || (o.jitter || 0) > 30) return "fair";
    return "good";
  }
  function paintNet() {
    const el = $("net-line");
    if (!el) return;
    if (!net || (!subPC && !pubPC)) { el.textContent = "connection: waiting for voices"; el.dataset.grade = ""; return; }
    const loss = Math.max(net.loss || 0, net.up || 0);
    const bits = [`connection ${net.grade}`];
    if (net.rtt) bits.push(`${Math.round(net.rtt)} ms to the voice server`);
    bits.push(loss < 0.001 ? "no audio lost" : `${(loss * 100).toFixed(loss < 0.1 ? 1 : 0)}% audio lost`);
    el.textContent = bits.join(" · ");
    el.dataset.grade = net.grade;
  }
  // Everyone else sees a small mark on a speaker whose outgoing audio is
  // breaking up, so listeners know it's that speaker's connection, not
  // theirs. It comes on after 6 bad seconds and goes off after 10 good ones.
  let weakSent = false, upGood = 0, weakAt = 0;
  function sendWeak(on) {
    if (on === weakSent) return;
    if (on && Date.now() - weakAt < 10000) return;
    weakSent = on; weakAt = Date.now();
    send({ t: "net", weak: on });
  }
  setInterval(async () => {
    const speaking = publishing && !selfMuted;
    if (!speaking && weakSent) sendWeak(false);
    if (!me || (!soundOpen && !speaking)) return;
    const o = await readNet();
    o.grade = gradeNet(o);
    net = o;
    if (soundOpen) paintNet();
    // your voice is breaking up on its way out: say so once, with the fix
    if (speaking && o.up != null && o.up > 0.08) { upBad++; upGood = 0; } else { upBad = 0; upGood++; }
    if (upBad >= 3) sendWeak(true);
    if (upGood >= 5) sendWeak(false);
    if (upBad >= 3 && Date.now() - upWarnedAt > 180000) {
      upWarnedAt = Date.now();
      toast("your connection is dropping some of your voice. a wired connection or moving closer to the wifi will help");
    }
  }, 2000);

  // ---------- sound panel ----------
  // Always one tap away at the top: switches for your own voice, for how you
  // hear others, a mic check, and (hosts) one voice at a time.
  let soundOpen = false;
  const MINE = [
    ["ns", "noise removal", "fans, keyboards and street noise are removed on your device"],
    ["level", "auto level", "quiet or loud, everyone lands at the same volume"],
    ["polish", "voice polish", "smooths tone, harsh s sounds, mic pops and sudden peaks"],
    ["whisper", "whisper mode", "for soft, close voices: whispers come through at full level with their detail kept"],
    ["echo", "echo cancellation", "turn this off only if you wear headphones"],
  ];
  const HEAR = [
    ["clarity", "clarity boost", "lifts consonants so words are easier to follow"],
    ["night", "night mode", "evens out loud and quiet moments"],
    ["headphones", "i'm wearing headphones", "keeps the two above on while you're on stage"],
  ];

  function switchRow(label, desc, on, fn) {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "sw-row";
    row.setAttribute("role", "switch");
    row.setAttribute("aria-checked", on ? "true" : "false");
    const txt = document.createElement("span");
    txt.className = "sw-text";
    const a = document.createElement("span"); a.className = "sw-label"; a.textContent = label;
    const b = document.createElement("span"); b.className = "sw-desc"; b.textContent = desc;
    txt.append(a, b);
    const knob = document.createElement("span");
    knob.className = "sw";
    row.append(txt, knob);
    // the switch moves the moment it's pressed; the server's answer only confirms it
    row.addEventListener("click", (e) => {
      e.stopPropagation();
      const next = row.getAttribute("aria-checked") !== "true";
      row.setAttribute("aria-checked", next ? "true" : "false");
      fn(next);
    });
    return row;
  }

  // Panels share one look: a row of tabs at the top, then each section as a
  // card with its rows separated by hairlines.
  function segTabs(body, tabs, cur, pick) {
    const bar = document.createElement("div");
    bar.className = "seg-tabs";
    bar.setAttribute("role", "tablist");
    tabs.forEach(([id, label]) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "seg-tab" + (id === cur ? " on" : "");
      b.setAttribute("role", "tab");
      b.setAttribute("aria-selected", id === cur ? "true" : "false");
      b.textContent = label;
      b.addEventListener("click", (e) => { e.stopPropagation(); if (id !== cur) { freshCards = true; pick(id); } });
      bar.appendChild(b);
    });
    const i = Math.max(0, tabs.findIndex((t) => t[0] === cur));
    bar.style.setProperty("--n", tabs.length);
    bar.style.setProperty("--i", i);
    body.appendChild(bar);
  }
  let freshCards = false;
  function cardify(body) {
    const anim = freshCards; freshCards = false;
    let card = null;
    for (const el of [...body.children]) {
      if (el.matches(".sound-sec, .set-sec")) { card = document.createElement("div"); card.className = "set-card" + (anim ? " anim" : ""); el.after(card); continue; }
      if (el.matches(".seg-tabs, .net-line, .end-channel, .no-card") || !card) { if (el.matches(".seg-tabs, .end-channel, .no-card")) card = null; continue; }
      card.appendChild(el);
    }
    for (const c of body.querySelectorAll(".set-card")) if (!c.children.length) c.remove();
  }
  let soundTab = "voice", chanTab = "channel";

  function renderSound() {
    if (!soundOpen) return;
    const body = $("sound-body");
    const keep = $("mic-check");
    const scroll = body.scrollTop;
    body.textContent = "";
    const sec = (title) => { const h = document.createElement("div"); h.className = "sound-sec"; h.textContent = title; body.appendChild(h); };
    const S = RCVoice.settings;

    const nl = document.createElement("div");
    nl.className = "net-line";
    nl.id = "net-line";
    body.appendChild(nl);
    paintNet();
    const tab = soundTab;
    segTabs(body, [["voice", "your voice"], ["hear", "listening"], ["devices", "devices"]], tab, (t) => { soundTab = t; body.scrollTop = 0; renderSound(); });

    if (tab === "devices") sec("devices");
    const pick = (label, kind, key) => {
      const sel = document.createElement("select");
      sel.className = "dev-select";
      const def = document.createElement("option");
      def.value = ""; def.textContent = "system default";
      sel.appendChild(def);
      sel.value = "";
      field(label, sel);
      navigator.mediaDevices.enumerateDevices().then((all) => {
        let n = 0;
        for (const d of all) {
          if (d.kind !== kind || d.deviceId === "default" || d.deviceId === "communications" || !d.deviceId) continue;
          const o = document.createElement("option");
          o.value = d.deviceId;
          o.textContent = (d.label || `${kind === "audioinput" ? "microphone" : "speaker"} ${++n}`).toLowerCase();
          sel.appendChild(o);
        }
        sel.value = S[key] && [...sel.options].some((o) => o.value === S[key]) ? S[key] : "";
      }).catch(() => {});
      sel.addEventListener("click", (e) => e.stopPropagation());
      sel.addEventListener("change", () => {
        RCVoice.set(key, sel.value);
        if (key === "micId") reopenMic(); else applySink();
      });
    };
    const field = (label, el) => { const l = document.createElement("label"); l.className = "set-field"; const sp = document.createElement("span"); sp.textContent = label; l.append(sp, el); body.appendChild(l); };
    if (tab === "devices" && navigator.mediaDevices && navigator.mediaDevices.enumerateDevices) {
      pick("microphone", "audioinput", "micId");
      if (canPickOut) pick("speakers or headphones", "audiooutput", "outId");
    }
    if (tab === "devices" && matchMedia("(pointer: fine)").matches) {
      sec("keyboard");
      const k = document.createElement("div");
      k.className = "sound-tip";
      k.textContent = "m mutes or unmutes, h raises your hand, / starts a command, number keys play the soundboard";
      body.appendChild(k);
      body.appendChild(switchRow("push to talk", "while you're muted on stage, hold space to talk", !!S.ptt, (v) => { RCVoice.set("ptt", v); renderSound(); }));
    }

    if (tab === "voice") {
    sec("your voice");
    const meter = document.createElement("div");
    meter.className = "voice-meter";
    meter.id = "voice-meter";
    meter.innerHTML = '<span class="vm-bar"><i></i></span><span class="vm-text"></span>';
    meter.hidden = !micCap;
    body.appendChild(meter);
    for (const [k, label, desc] of MINE) {
      body.appendChild(switchRow(label, desc, !!S[k], (v) => {
        RCVoice.set(k, v);
        if (RCVoice.needsReopen(k) || (micCap && !micCap.chain)) reopenMic();
        renderSound();
      }));
    }
    body.appendChild(switchRow("tell me when i talk while muted", "after you mute, your mic stays open on this device for up to five minutes to notice you talking. nothing is sent, but your browser's mic light stays on", localStorage.getItem("rc_muted_hint") !== "0", (v) => {
      localStorage.setItem("rc_muted_hint", v ? "1" : "0");
      if (!v && selfMuted && micCap) releaseMic();
      renderSound();
    }));
    sec("voice changer");
    if (!RCVoice.policy.anon) {
      const off = switchRow("anonymous voice", "the host turned voice changers off in this channel", false, () => toast("voice changers are off in this channel"));
      off.classList.add("locked");
      body.appendChild(off);
    } else body.appendChild(switchRow("anonymous voice", "rebuilds your voice on your device as someone else: a new pitch level and range and a reshaped voice, different every visit. it can't be undone by shifting it back, but it's a disguise, not a guarantee: your accent and wording still sound like you", !!S.anon, (v) => { RCVoice.set("anon", v); renderSound(); }));
    if (S.anon && RCVoice.policy.anon) {
      const nb = document.createElement("button");
      nb.type = "button";
      nb.className = "btn slim ghost new-voice";
      nb.textContent = "new voice";
      nb.addEventListener("click", (e) => { e.stopPropagation(); RCVoice.roll(); toast("new voice set. try the mic check"); });
      body.appendChild(nb);
    }
    sec("mic check");
    }
    body.appendChild(keep);
    keep.hidden = tab !== "voice";

    if (tab === "hear") {
    sec("how you hear others");
    for (const [k, label, desc] of HEAR) {
      body.appendChild(switchRow(label, desc, !!S[k], (v) => {
        RCVoice.set(k, v);
        if (bus) buildBus();
        rerouteAll();
        renderSound();
      }));
    }
    const mine = myUser();
    if ((S.clarity || S.night) && mine && mine.stage && !S.headphones) {
      const n = document.createElement("div");
      n.className = "sound-note";
      n.textContent = "paused while you're on stage so your mic doesn't pick up an echo. tick headphones to keep them on";
      body.appendChild(n);
    }
    }
    cardify(body);
    body.scrollTop = scroll;
  }

  // ---------- channel settings (host and co-hosts) ----------
  let channelOpen = false;
  // host settings rebuild only when something they show has changed, so a
  // switch that was just pressed isn't redrawn under the pointer
  let chanKey = "";
  function renderChannel(force) {
    if (!channelOpen) { chanKey = ""; return; }
    const body = $("channel-body");
    const typing = document.activeElement && (document.activeElement.id === "set-title" || document.activeElement.closest(".theme-picker") || (roleEdit && document.activeElement.closest(".role-editor")));
    if (typing && !force) return;
    const key = JSON.stringify([chanTab, roleEdit, packOpen, themePick, amOwner, settings, users.map((u) => [u.id, u.name, u.tag, u.host, u.mod])]);
    if (!force && key === chanKey && body.firstChild) return;
    chanKey = key;
    const scroll = body.scrollTop;
    body.textContent = "";
    const set = (patch) => send({ t: "host", action: "settings", ...patch });
    const field = (label, el) => { const l = document.createElement("label"); l.className = "set-field"; const sp = document.createElement("span"); sp.textContent = label; l.append(sp, el); body.appendChild(l); };
    const sec = (t) => { const h = document.createElement("div"); h.className = "set-sec"; h.textContent = t; body.appendChild(h); };
    if (roleEdit) chanTab = "roles";
    const tab = chanTab;
    segTabs(body, [["channel", "channel"], ["roles", "roles"], ["stage", "stage and sound"]], tab, (t) => { chanTab = t; themePick = false; roleEdit = null; body.scrollTop = 0; renderChannel(true); });
    if (tab === "channel") {
    sec("about");
    const title = document.createElement("input");
    title.id = "set-title"; title.maxLength = 60; title.value = settings.title;
    const save = () => { const v = title.value.trim(); if (v && v !== settings.title) set({ title: v }); };
    title.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); title.blur(); } });
    title.addEventListener("blur", save);
    field("channel name", title);
    const cat = document.createElement("select");
    for (const [v, t] of [["", "none"], ["Just Chatting", "just chatting"], ["Debate", "debate"]]) { const o = document.createElement("option"); o.value = v; o.textContent = t; cat.appendChild(o); }
    cat.value = settings.category;
    cat.addEventListener("change", () => set({ category: cat.value }));
    field("category", cat);
    sec("look");
    const theme = document.createElement("select");
    for (const [v, t] of [["", "none"], ["curtain", "curtain"], ["rome", "fallen rome"], ["nyc", "new york city"], ["custom", "custom theme"]]) { const o = document.createElement("option"); o.value = v; o.textContent = t; theme.appendChild(o); }
    const custom = RC.isOv(settings.theme);
    theme.value = custom || themePick ? "custom" : settings.theme || "";
    theme.addEventListener("change", () => { themePick = theme.value === "custom"; if (themePick) renderChannel(); else set({ theme: theme.value }); });
    field("theme", theme);
    if (themePick || custom) {
      // a custom theme is any picture from the web search; it gets the same
      // darkening, blur, grain and fade as the built-in ones
      const box = document.createElement("div"); box.className = "theme-picker";
      const panel = picPanel((n) => { themePick = false; set({ theme: n }); }, { onlineOnly: true });
      box.appendChild(panel); body.appendChild(box);
      panel.reset();
    }
    }
    if (tab === "roles") rolesSection(body, set);
    if (tab === "stage") {
    sec("voices");
    body.appendChild(switchRow("one voice at a time", "when people talk over each other, the first voice stays clear and the rest are turned down until there's a gap. hosts are never turned down", settings.oneVoice, (v) => set({ oneVoice: v })));
    body.appendChild(switchRow("voice changers", "let speakers use anonymous voice. off means everyone speaks in their own voice", settings.allowChangers, (v) => set({ allowChangers: v })));
    const sb = document.createElement("select");
    for (const [v, t] of [["stage", "everyone on stage"], ["hosts", "hosts and mods only"], ["off", "off"]]) { const o = document.createElement("option"); o.value = v; o.textContent = t; sb.appendChild(o); }
    sb.value = settings.soundboard || "stage";
    sb.addEventListener("change", () => set({ soundboard: sb.value }));
    sec("soundboard");
    field("who can play the soundboard", sb);
    if (amOwner) {
      const end = document.createElement("button");
      end.type = "button";
      end.className = "btn danger end-channel";
      end.append(icon("power", 16), document.createTextNode(" end channel"));
      end.addEventListener("click", (e) => { e.stopPropagation(); if (confirmInline("end the channel for everyone?", "end channel")) send({ t: "host", action: "end" }); });
      body.appendChild(end);
    }
    }
    cardify(body);
    body.scrollTop = scroll;
  }
  // ---------- roles: made by hosts, a name and a colour each ----------
  const ROLE_SWATCHES = ["#c81d25", "#e5484d", "#f76b15", "#ffb224", "#f5d90a", "#46a758", "#12a594", "#05a2c2", "#3e63dd", "#6e56cf", "#ab4aba", "#e93d82", "#ffffff", "#8b8d98"];
  const ROLES_MAX = 6;
  // Ready-made sets of roles a host can add in one tap.
  const ROLE_PACKS = [
    { id: "proposition", name: "proposition", roles: [["agree", "#46a758"], ["disagree", "#e5484d"], ["undecided", "#8b8d98"]] },
    { id: "debate", name: "debate", roles: [["for", "#46a758"], ["against", "#e5484d"], ["moderator", "#ffffff", 1], ["timekeeper", "#ffb224", 1]] },
    { id: "courtroom", name: "courtroom", roles: [["judge", "#ffffff", 1], ["prosecutor", "#e5484d"], ["defense", "#3e63dd"], ["witness", "#ffb224"], ["jury", "#6e56cf"]] },
    { id: "podcast", name: "podcast", roles: [["guest", "#05a2c2"], ["regular", "#f76b15"], ["producer", "#6e56cf", 1], ["caller", "#ffb224"]] },
    { id: "music", name: "music", roles: [["dj", "#e93d82", 1], ["vocalist", "#ffb224"], ["producer", "#6e56cf"], ["request line", "#05a2c2"]] },
    { id: "game", name: "game night", roles: [["player", "#46a758"], ["spectator", "#8b8d98"], ["game master", "#f76b15", 1], ["team red", "#e5484d"], ["team blue", "#3e63dd"]] },
  ];
  const andList = (a) => a.length < 2 ? a.join("") : a.length === 2 ? a.join(" and ") : a.slice(0, -1).join(", ") + ", and " + a[a.length - 1];
  let packOpen = "";
  let roleEdit = null; // { id, name, color, modOnly, forUser } while the editor is open
  function rolesSection(body, set) {
    const h = document.createElement("div");
    h.className = "set-sec";
    h.textContent = "roles";
    body.appendChild(h);
    const defs = settings.roles || [];
    const list = document.createElement("div");
    list.className = "role-list";
    for (const r of defs) {
      const row = document.createElement("div");
      row.className = "role-row";
      const n = users.filter((u) => u.tag === r.id).length;
      const cnt = document.createElement("span");
      cnt.className = "role-count";
      cnt.textContent = n ? (n === 1 ? "1 person" : n + " people") : "";
      const ed = document.createElement("button");
      ed.type = "button"; ed.className = "icon-btn"; ed.title = "edit"; ed.appendChild(icon("pencil", 14));
      ed.addEventListener("click", (e) => { e.stopPropagation(); roleEdit = { id: r.id, name: r.name, color: r.color, modOnly: !!r.modOnly }; renderChannel(true); });
      const del = document.createElement("button");
      del.type = "button"; del.className = "icon-btn"; del.title = "delete"; del.appendChild(icon("trash", 14));
      del.addEventListener("click", (e) => { e.stopPropagation(); if (confirmInline(`delete the role ${r.name}?`, "delete")) send({ t: "host", action: "roleDel", id: r.id }); });
      const how = document.createElement("span");
      how.className = "role-how";
      if (r.modOnly) { how.append(icon("lock", 11), document.createTextNode("mod assign only")); how.title = "only hosts and mods can give this role"; }
      else how.textContent = "anyone can pick";
      row.append(rolePill(r.name, r.color, "custom"), how, cnt, ed, del);
      list.appendChild(row);
    }
    if (!defs.length && !roleEdit) {
      const e = document.createElement("div");
      e.className = "set-hint";
      e.textContent = "make up to 6 roles like guest, judge, or dj. they show on the bottom of a person's picture";
      list.appendChild(e);
    }
    body.appendChild(list);
    if (!roleEdit) {
      const add = document.createElement("button");
      add.type = "button";
      add.className = "btn slim ghost role-add";
      add.append(icon("plus", 14), document.createTextNode(" new role"));
      add.disabled = defs.length >= ROLES_MAX;
      if (add.disabled) add.title = `a channel can have up to ${ROLES_MAX} roles`;
      add.addEventListener("click", (e) => { e.stopPropagation(); roleEdit = { id: "", name: "", color: ROLE_SWATCHES[(defs.length) % ROLE_SWATCHES.length], modOnly: false }; renderChannel(true); });
      body.appendChild(add);
      if (defs.some((r) => !r.modOnly)) body.appendChild(switchRow("ask new people to pick a role", "when someone tunes in, they're asked which role they'd like. they can skip it", settings.rolePrompt !== false, (v) => set({ rolePrompt: v })));
      const ph = document.createElement("div");
      ph.className = "set-sec";
      ph.textContent = "role packs";
      body.append(ph, packsRow(defs));
      return;
    }
    // the editor: a name, a live preview on a picture, and the colour picker
    const box = document.createElement("div");
    box.className = "role-editor";
    const top = document.createElement("div");
    top.className = "role-ed-top";
    const prev = document.createElement("div");
    prev.className = "role-preview";
    const pv = avatar((myUser() || {}).name || "you", "", (myUser() || {}).pic);
    const pill = rolePill(roleEdit.name || "role", roleEdit.color, "custom");
    pv.appendChild(pill);
    prev.appendChild(pv);
    const name = document.createElement("input");
    name.className = "role-name";
    name.maxLength = 18;
    name.placeholder = "role name";
    name.value = roleEdit.name;
    name.autocomplete = "off";
    name.addEventListener("input", () => { roleEdit.name = name.value.toLowerCase(); pill.textContent = roleEdit.name || "role"; });
    name.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); save(); } });
    top.append(prev, name);
    box.appendChild(top);
    box.appendChild(colorPicker(roleEdit.color, (c) => {
      roleEdit.color = c;
      pill.style.setProperty("--role", c);
      pill.style.setProperty("--role-ink", inkFor(c));
    }, { compact: true }));
    const mo = switchRow("mod assign only", "only hosts and mods can give it", !!roleEdit.modOnly, (v) => { roleEdit.modOnly = v; });
    mo.classList.add("role-ed-sw");
    box.appendChild(mo);
    const acts = document.createElement("div");
    acts.className = "role-ed-acts";
    const cancel = document.createElement("button");
    cancel.type = "button"; cancel.className = "btn slim ghost"; cancel.textContent = "cancel";
    cancel.addEventListener("click", (e) => { e.stopPropagation(); roleEdit = null; renderChannel(true); });
    const ok = document.createElement("button");
    ok.type = "button"; ok.className = "btn slim primary"; ok.textContent = roleEdit.id ? "save" : "make role";
    ok.addEventListener("click", (e) => { e.stopPropagation(); save(); });
    acts.append(cancel, ok);
    box.appendChild(acts);
    body.appendChild(box);
    function save() {
      const nm = roleEdit.name.trim();
      if (!nm) { name.focus(); name.classList.remove("shake"); void name.offsetWidth; name.classList.add("shake"); return; }
      send({ t: "host", action: "roleSave", id: roleEdit.id, name: nm, color: roleEdit.color, modOnly: !!roleEdit.modOnly });
      // made from someone's menu: they get it as soon as it exists
      if (!roleEdit.id && roleEdit.forUser) pendingRole = { name: nm, user: roleEdit.forUser, until: Date.now() + 8000 };
      roleEdit = null;
      renderChannel(true);
    }
    if (!roleEdit.id && !roleEdit.name) setTimeout(() => name.focus());
  }
  // packs: one chip each; tapping one shows its roles and exactly what adding
  // it does to the roles already here
  function packsRow(defs) {
    const wrap = document.createElement("div");
    wrap.className = "role-packs";
    const lab = document.createElement("div");
    lab.className = "role-packs-h";
    lab.textContent = "ready-made sets of roles. add one in a tap";
    const row = document.createElement("div");
    row.className = "role-pack-row";
    for (const p of ROLE_PACKS) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "role-pack" + (packOpen === p.id ? " on" : "");
      const dots = document.createElement("span");
      dots.className = "role-pack-dots";
      for (const [, c] of p.roles.slice(0, 4)) { const d = document.createElement("i"); d.style.background = c; dots.appendChild(d); }
      b.append(dots, document.createTextNode(p.name));
      b.setAttribute("aria-expanded", String(packOpen === p.id));
      b.addEventListener("click", (e) => { e.stopPropagation(); packOpen = packOpen === p.id ? "" : p.id; renderChannel(true); });
      row.appendChild(b);
    }
    wrap.append(lab, row);
    const p = ROLE_PACKS.find((x) => x.id === packOpen);
    if (!p) return wrap;
    const have = new Set(defs.map((d) => d.name));
    const fresh = p.roles.filter(([n]) => !have.has(n));
    const replace = defs.length + fresh.length > ROLES_MAX;
    const card = document.createElement("div");
    card.className = "role-pack-card";
    const pills = document.createElement("div");
    pills.className = "role-pack-pills";
    for (const [n, c, mod] of p.roles) {
      const pl = rolePill(n, c, "custom");
      if (mod) pl.title = "mod assign only";
      pills.appendChild(pl);
    }
    const note = document.createElement("div");
    note.className = "role-pack-note";
    const names = (replace ? p.roles : fresh).map(([n]) => n);
    if (!replace && !fresh.length) note.textContent = "these roles are already here";
    else if (replace) note.textContent = `replaces your ${defs.length === 1 ? "role" : defs.length + " roles"} (${andList(defs.map((d) => d.name))}) with ${andList(names)}. people lose the roles they had`;
    else note.textContent = `adds ${andList(names)}` + (defs.length ? `, next to your ${defs.length === 1 ? "role" : defs.length + " roles"}` : "");
    const acts = document.createElement("div");
    acts.className = "role-ed-acts";
    const no = document.createElement("button");
    no.type = "button"; no.className = "btn slim ghost"; no.textContent = "cancel";
    no.addEventListener("click", (e) => { e.stopPropagation(); packOpen = ""; renderChannel(true); });
    const go = document.createElement("button");
    go.type = "button"; go.className = "btn slim " + (replace ? "danger" : "primary");
    go.textContent = replace ? "replace roles" : "add " + (fresh.length === 1 ? "role" : fresh.length + " roles");
    go.disabled = !replace && !fresh.length;
    go.addEventListener("click", (e) => {
      e.stopPropagation();
      send({ t: "host", action: "rolePack", pack: p.name, mode: replace ? "replace" : "add", roles: p.roles.map(([name, color, mod]) => ({ name, color, modOnly: !!mod })) });
      packOpen = "";
      renderChannel(true);
    });
    acts.append(no, go);
    card.append(pills, note, acts);
    wrap.appendChild(card);
    return wrap;
  }

  // Tuning in to a channel with roles people can pick: ask once which one
  // they'd like. The host can switch this off in the roles settings.
  function rolePrompt() {
    const mine = myUser();
    const picks = (settings.roles || []).filter((r) => !r.modOnly);
    const key = "rc_rp_" + CODE;
    if (!mine || mine.tag || !picks.length || settings.rolePrompt === false || localStorage.getItem(key)) return;
    localStorage.setItem(key, "1");
    const card = document.createElement("div");
    card.className = "role-ask";
    card.setAttribute("role", "dialog");
    card.setAttribute("aria-label", "pick a role");
    const h = document.createElement("div");
    h.className = "role-ask-h";
    h.textContent = "pick a role";
    const sub = document.createElement("div");
    sub.className = "role-ask-sub";
    sub.textContent = "it shows on your picture. you can change it any time from your own menu";
    const row = document.createElement("div");
    row.className = "role-ask-row";
    const close = () => { card.classList.add("out"); setTimeout(() => card.remove(), 260); };
    for (const r of picks) {
      const b = rolePill(r.name, r.color, "custom pick");
      b.setAttribute("role", "button");
      b.tabIndex = 0;
      const go = (e) => { e.stopPropagation(); send({ t: "myRole", role: r.id }); close(); };
      b.addEventListener("click", go);
      b.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") go(e); });
      row.appendChild(b);
    }
    const skip = document.createElement("button");
    skip.type = "button";
    skip.className = "role-ask-skip";
    skip.textContent = "not now";
    skip.addEventListener("click", (e) => { e.stopPropagation(); close(); });
    card.append(h, sub, row, skip);
    card.addEventListener("click", (e) => e.stopPropagation());
    document.body.appendChild(card);
  }

  let pendingRole = null;
  function givePendingRole() {
    if (!pendingRole || Date.now() > pendingRole.until) { pendingRole = null; return; }
    const def = (settings.roles || []).find((r) => r.name === pendingRole.name);
    if (!def) return;
    send({ t: "host", action: "tag", target: pendingRole.user, role: def.id });
    pendingRole = null;
  }

  // A colour picker: tone and brightness on a square, hue on a strip, a set of
  // swatches that look good under white or dark words, and a hex box.
  function colorPicker(start, onChange, opt = {}) {
    const hexToHsv = (hex) => {
      const n = parseInt(hex.slice(1), 16), r = (n >> 16) / 255, g = ((n >> 8) & 255) / 255, b = (n & 255) / 255;
      const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
      let h = 0;
      if (d) h = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
      return { h: ((h * 60) + 360) % 360, s: mx ? d / mx : 0, v: mx };
    };
    const hsvToHex = ({ h, s, v }) => {
      const f = (n) => { const k = (n + h / 60) % 6; return v - v * s * Math.max(0, Math.min(k, 4 - k, 1)); };
      return "#" + [f(5), f(3), f(1)].map((x) => Math.round(x * 255).toString(16).padStart(2, "0")).join("");
    };
    let hsv = hexToHsv(/^#[0-9a-f]{6}$/i.test(start) ? start.toLowerCase() : "#c81d25");
    const el = document.createElement("div");
    el.className = "cpick";
    const sv = document.createElement("div"); sv.className = "cp-sv";
    const svDot = document.createElement("span"); svDot.className = "cp-dot"; sv.appendChild(svDot);
    const hue = document.createElement("div"); hue.className = "cp-hue";
    const hueDot = document.createElement("span"); hueDot.className = "cp-dot"; hue.appendChild(hueDot);
    const sw = document.createElement("div"); sw.className = "cp-swatches";
    const hexRow = document.createElement("label"); hexRow.className = "cp-hex";
    const chip = document.createElement("span"); chip.className = "cp-chip";
    const hex = document.createElement("input"); hex.maxLength = 12; hex.spellcheck = false; hex.autocomplete = "off"; hex.setAttribute("aria-label", "colour code");
    hexRow.append(chip, hex);
    const swBtns = ROLE_SWATCHES.map((c) => {
      const b = document.createElement("button");
      b.type = "button"; b.className = "cp-sw"; b.style.background = c; b.title = c; b.dataset.c = c;
      b.addEventListener("click", (e) => { e.stopPropagation(); hsv = hexToHsv(c); paint(true); });
      sw.appendChild(b);
      return b;
    });
    if (opt.compact) {
      // swatches and a hex box first; the full picker opens on demand
      el.classList.add("compact");
      const more = document.createElement("button");
      more.type = "button"; more.className = "cp-more"; more.title = "any colour"; more.setAttribute("aria-expanded", "false");
      more.appendChild(icon("plus", 13));
      more.addEventListener("click", (e) => { e.stopPropagation(); const o = el.classList.toggle("open"); more.setAttribute("aria-expanded", String(o)); });
      const line = document.createElement("div"); line.className = "cp-line";
      line.append(hexRow, more);
      const full = document.createElement("div"); full.className = "cp-full";
      full.append(sv, hue);
      el.append(sw, line, full);
      if (opt.open) { el.classList.add("open"); more.setAttribute("aria-expanded", "true"); }
    } else el.append(sv, hue, sw, hexRow);
    function paint(emit, fromHex) {
      const c = hsvToHex(hsv);
      sv.style.setProperty("--hue", `hsl(${hsv.h} 100% 50%)`);
      svDot.style.left = hsv.s * 100 + "%"; svDot.style.top = (1 - hsv.v) * 100 + "%";
      svDot.style.background = c;
      hueDot.style.left = (hsv.h / 360) * 100 + "%";
      hueDot.style.background = `hsl(${hsv.h} 100% 50%)`;
      chip.style.background = c;
      if (!fromHex) hex.value = c;
      for (const b of swBtns) b.classList.toggle("on", b.dataset.c === c);
      if (emit) onChange(c);
    }
    const drag = (area, fn) => {
      area.addEventListener("pointerdown", (e) => {
        e.preventDefault(); e.stopPropagation();
        area.setPointerCapture(e.pointerId);
        const move = (ev) => { const r = area.getBoundingClientRect(); fn(Math.min(1, Math.max(0, (ev.clientX - r.left) / r.width)), Math.min(1, Math.max(0, (ev.clientY - r.top) / r.height))); paint(true); };
        move(e);
        const up = () => { area.removeEventListener("pointermove", move); area.removeEventListener("pointerup", up); area.removeEventListener("pointercancel", up); };
        area.addEventListener("pointermove", move);
        area.addEventListener("pointerup", up);
        area.addEventListener("pointercancel", up);
      });
    };
    drag(sv, (x, y) => { hsv.s = x; hsv.v = 1 - y; });
    drag(hue, (x) => { hsv.h = Math.min(359.9, x * 360); });
    // arrow keys nudge, for people who don't drag
    sv.tabIndex = 0; hue.tabIndex = 0;
    sv.addEventListener("keydown", (e) => {
      const d = e.shiftKey ? 0.1 : 0.02;
      if (e.key === "ArrowLeft") hsv.s = Math.max(0, hsv.s - d); else if (e.key === "ArrowRight") hsv.s = Math.min(1, hsv.s + d);
      else if (e.key === "ArrowUp") hsv.v = Math.min(1, hsv.v + d); else if (e.key === "ArrowDown") hsv.v = Math.max(0, hsv.v - d); else return;
      e.preventDefault(); paint(true);
    });
    hue.addEventListener("keydown", (e) => {
      const d = e.shiftKey ? 20 : 4;
      if (e.key === "ArrowLeft") hsv.h = (hsv.h - d + 360) % 360; else if (e.key === "ArrowRight") hsv.h = (hsv.h + d) % 360; else return;
      e.preventDefault(); paint(true);
    });
    hex.placeholder = "#hex";
    hex.addEventListener("input", () => {
      let v = hex.value.trim().toLowerCase().replace(/[^#0-9a-f]/g, "").replace(/(?!^)#/g, "");
      if (!v.startsWith("#")) v = "#" + v;
      if (/^#[0-9a-f]{3}$/.test(v)) v = "#" + [...v.slice(1)].map((x) => x + x).join("");
      if (/^#[0-9a-f]{6}$/.test(v)) { hsv = hexToHsv(v); paint(true, true); }
    });
    hex.addEventListener("blur", () => paint(false));
    hex.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); hex.blur(); } });
    hex.addEventListener("paste", () => setTimeout(() => hex.dispatchEvent(new Event("input"))));
    el.addEventListener("click", (e) => e.stopPropagation());
    paint(false);
    return el;
  }

  // ---------- soundboard ----------
  // Built-in sounds: only the name travels, and every listener's browser makes
  // the sound itself, so it's crisp and free. Your own clips stay in this
  // browser and play through your mic, so only people on stage can use them.
  const SB_RESERVED = new Set([" ", "h", "/", "escape", "enter", "tab"]);
  const sbPrefs = Object.assign({ vol: 0.6, hear: true }, (() => { try { return JSON.parse(localStorage.getItem("rc_sb") || "{}"); } catch { return {}; } })());
  // keys saved for sounds that were taken off the board are dropped, and the
  // keys they held go back to the defaults
  const SB_GONE = ["airhorn", "crickets", "drumroll", "record scratch", "whoosh"];
  let sbKeys = (() => {
    try {
      const k = JSON.parse(localStorage.getItem("rc_sb_keys") || "null");
      if (k && typeof k === "object") {
        for (const n of SB_GONE) delete k[n];
        const used = new Set(Object.values(k));
        // a sound new to the board takes its usual key if it's free, or the next free one
        for (const [n, key] of Object.entries(RCSB.DEFAULT_KEYS)) {
          if (n in k) continue;
          const free = !used.has(key) ? key : [..."1234567890"].find((x) => !used.has(x));
          if (free) { k[n] = free; used.add(free); }
        }
        return k;
      }
    } catch {}
    return { ...RCSB.DEFAULT_KEYS };
  })();
  const saveSbPrefs = () => { try { localStorage.setItem("rc_sb", JSON.stringify(sbPrefs)); localStorage.setItem("rc_sb_keys", JSON.stringify(sbKeys)); } catch {} };
  let boardOpen = false, sbEditKeys = false, sbWaitKey = "", sbPreviewTold = false;
  let sbBus = null;
  const clips = []; // { id, name, buf }
  const clipBufs = new Map();
  function sbOut() {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === "suspended") audioCtx.resume().catch(() => {});
    if (!sbBus || sbBus.context !== audioCtx) {
      sbBus = audioCtx.createGain();
      const lim = audioCtx.createDynamicsCompressor();
      lim.threshold.value = -3; lim.knee.value = 0; lim.ratio.value = 20; lim.attack.value = 0.002; lim.release.value = 0.15;
      sbBus.connect(lim); lim.connect(audioCtx.destination);
    }
    sbBus.gain.value = sbPrefs.vol;
    return sbBus;
  }
  function sbPlayBuf(buf) {
    const out = sbOut();
    const s = audioCtx.createBufferSource();
    s.buffer = buf; s.connect(out); s.start();
    return s;
  }
  async function sbPlayLocal(name) {
    try { const buf = await RCSB.render(name); sbPlayBuf(buf); sbFlash(name, buf.duration); } catch {}
  }
  const sbCanPlay = () => {
    const who = settings.soundboard || "stage";
    if (!me || who === "off") return false;
    if (amHost || amMod) return true;
    const mine = myUser();
    return who !== "hosts" && !!(mine && mine.stage);
  };
  function sbWhy() {
    const who = settings.soundboard || "stage";
    if (!me) return "tune in to use the soundboard";
    if (who === "off") return "the host turned the soundboard off";
    if (who === "hosts" && !(amHost || amMod)) return "only hosts and mods can play sounds here";
    if (!sbCanPlay()) return "join the stage to play sounds for everyone";
    return "";
  }
  function sbPreviewNote() {
    if (sbPreviewTold) return;
    sbPreviewTold = true;
    toast("only you heard that. " + sbWhy());
  }
  function sbPlay(id) {
    if (id.startsWith("c:")) return sbPlayClip(id.slice(2));
    if (!RCSB.has(id)) return;
    if (sbCanPlay()) { send({ t: "sb", s: id }); sbFlash(id, 0.4); }
    else { sbPlayLocal(id); sbPreviewNote(); }
  }
  function sbPlayClip(cid) {
    const buf = clipBufs.get(cid);
    if (!buf) return;
    const mine = myUser();
    let stopMix = null;
    if (sbCanPlay() && mine && mine.stage && !selfMuted && !mine.hostMuted) stopMix = RCVoice.mix(buf);
    sbPlayBuf(buf);
    sbFlash("c:" + cid, buf.duration);
    if (!stopMix) {
      if (sbCanPlay() && mine && mine.stage) toast("your own clips play through your mic. unmute to play them for everyone");
      else sbPreviewNote();
    }
  }
  function sbFlash(id, dur) {
    const pad = document.querySelector(`.sb-pad[data-id="${CSS.escape(id)}"]`);
    if (!pad) return;
    pad.style.setProperty("--dur", Math.max(0.3, dur || 0.4) + "s");
    pad.classList.remove("hit"); void pad.offsetWidth; pad.classList.add("hit");
  }
  // someone played a sound: a small label rises off their picture
  function sbChip(from, name) {
    const p = document.querySelector(`#stage .pfp[data-uid="${CSS.escape(from || "")}"], #hands .pfp[data-uid="${CSS.escape(from || "")}"], #audience .pfp[data-uid="${CSS.escape(from || "")}"]`);
    const person = p && p.closest(".person");
    if (!person) return;
    const chip = document.createElement("span");
    chip.className = "sb-chip";
    chip.append(icon("pads", 11), document.createTextNode(name));
    person.appendChild(chip);
    setTimeout(() => chip.remove(), 1900);
  }
  function onSb(m) {
    sbChip(m.from, m.s);
    if (sbPrefs.hear && RCSB.has(m.s)) sbPlayLocal(m.s);
  }

  // your own clips live in this browser (IndexedDB), never on a server
  const CLIP_MAX = 12, CLIP_SECS = 6, CLIP_BYTES = 3 * 1024 * 1024;
  let sbDb = null;
  function sbStore(mode) {
    if (!sbDb) sbDb = new Promise((res, rej) => {
      const r = indexedDB.open("radiochan", 1);
      r.onupgradeneeded = () => { if (!r.result.objectStoreNames.contains("clips")) r.result.createObjectStore("clips", { keyPath: "id" }); };
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    return sbDb.then((db) => db.transaction("clips", mode).objectStore("clips"));
  }
  const idb = (req) => new Promise((res, rej) => { req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error); });
  async function decodeClip(bytes) {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    let buf = await audioCtx.decodeAudioData(bytes.slice(0));
    const max = Math.floor(CLIP_SECS * buf.sampleRate);
    if (buf.length > max) {
      // longer clips are cut to six seconds with a short fade
      const out = audioCtx.createBuffer(buf.numberOfChannels, max, buf.sampleRate), fade = Math.floor(buf.sampleRate * 0.08);
      for (let k = 0; k < buf.numberOfChannels; k++) {
        const d = buf.getChannelData(k).subarray(0, max), o = out.getChannelData(k);
        o.set(d);
        for (let i = 0; i < fade; i++) o[max - 1 - i] *= i / fade;
      }
      buf = out;
    }
    // same loudness as every other sound on the board
    return window.RCSB && RCSB.level ? RCSB.level(buf) : buf;
  }
  async function loadClips() {
    try {
      const all = await idb((await sbStore("readonly")).getAll());
      clips.length = 0;
      for (const c of all.sort((a, b) => a.at - b.at)) {
        try { clipBufs.set(c.id, await decodeClip(c.bytes)); clips.push({ id: c.id, name: c.name }); } catch {}
      }
    } catch {}
    renderBoard();
  }
  async function addClip(file) {
    if (!file) return;
    if (clips.length >= CLIP_MAX) return toast(`you can keep up to ${CLIP_MAX} clips`);
    if (file.size > CLIP_BYTES) return toast("that file is too big. pick a short clip, under 3 mb");
    try {
      const bytes = await file.arrayBuffer();
      const buf = await decodeClip(bytes);
      const id = Math.random().toString(36).slice(2, 10);
      const name = (file.name.replace(/\.[^.]+$/, "").replace(/[_-]+/g, " ").trim().toLowerCase() || "clip").slice(0, 20);
      await idb((await sbStore("readwrite")).put({ id, name, bytes, at: Date.now() }));
      clipBufs.set(id, buf);
      clips.push({ id, name });
      renderBoard();
      if (buf.duration >= CLIP_SECS - 0.01) toast(`saved. clips are cut to ${CLIP_SECS} seconds`);
    } catch { toast("couldn't read that audio file"); }
  }
  async function removeClip(id) {
    try { await idb((await sbStore("readwrite")).delete(id)); } catch {}
    const i = clips.findIndex((c) => c.id === id);
    if (i >= 0) clips.splice(i, 1);
    clipBufs.delete(id);
    delete sbKeys["c:" + id];
    saveSbPrefs();
    renderBoard();
  }

  const keyLabel = (k) => (k ? (k.length === 1 ? k : k.replace(/^arrow/, "")).toLowerCase() : "");
  function sbPad(id, label, removable) {
    const pad = document.createElement("button");
    pad.type = "button";
    pad.className = "sb-pad" + (sbWaitKey === id ? " waiting" : "");
    pad.dataset.id = id;
    const n = document.createElement("span");
    n.className = "sb-name";
    n.textContent = sbWaitKey === id ? "press a key" : label;
    const k = document.createElement("span");
    k.className = "sb-key";
    k.textContent = keyLabel(sbKeys[id]) || (sbEditKeys ? "+" : "");
    k.hidden = !k.textContent;
    const bar = document.createElement("span");
    bar.className = "sb-bar";
    pad.append(n, k, bar);
    pad.title = sbEditKeys ? "tap, then press the key you want. backspace clears it" : label + (sbKeys[id] ? ` (key ${keyLabel(sbKeys[id])})` : "");
    pad.addEventListener("click", (e) => {
      e.stopPropagation();
      if (sbEditKeys) { sbWaitKey = sbWaitKey === id ? "" : id; renderBoard(); return; }
      sbPlay(id);
    });
    if (removable) {
      const x = document.createElement("span");
      x.className = "sb-del";
      x.setAttribute("role", "button");
      x.title = "remove this clip";
      x.appendChild(icon("x", 11));
      x.addEventListener("click", (e) => { e.stopPropagation(); removeClip(id.slice(2)); });
      pad.appendChild(x);
    }
    return pad;
  }
  function renderBoard() {
    if (!boardOpen) return;
    const body = $("board-body");
    body.textContent = "";
    const why = sbWhy();
    const note = document.createElement("div");
    note.className = "sb-note" + (why ? "" : " ok");
    note.textContent = why ? why + ". tapping a sound plays it just for you" : "everyone here hears what you play. number keys play sounds too, except while you're typing";
    body.appendChild(note);
    const grid = document.createElement("div");
    grid.className = "sb-grid";
    for (const n of RCSB.NAMES) grid.appendChild(sbPad(n, n, false));
    body.appendChild(grid);

    const h = document.createElement("div");
    h.className = "set-sec";
    h.textContent = "your clips";
    body.appendChild(h);
    const mine = document.createElement("div");
    mine.className = "sb-grid";
    for (const c of clips) mine.appendChild(sbPad("c:" + c.id, c.name, true));
    if (clips.length < CLIP_MAX) {
      const add = document.createElement("label");
      add.className = "sb-pad sb-add";
      const f = document.createElement("input");
      f.type = "file"; f.accept = "audio/*"; f.hidden = true;
      f.addEventListener("change", () => { addClip(f.files && f.files[0]); f.value = ""; });
      add.append(icon("plus", 16), document.createTextNode("add a clip"), f);
      add.addEventListener("click", (e) => e.stopPropagation());
      mine.appendChild(add);
    }
    body.appendChild(mine);
    const hint = document.createElement("div");
    hint.className = "set-hint";
    hint.textContent = `up to ${CLIP_SECS} seconds each, saved only in this browser. they play through your mic, so you need to be on stage and unmuted`;
    body.appendChild(hint);

    const vol = document.createElement("div");
    vol.className = "sb-vol";
    const vl = document.createElement("span"); vl.textContent = "volume";
    const r = document.createElement("input");
    r.type = "range"; r.min = "0"; r.max = "100"; r.value = String(Math.round(sbPrefs.vol * 100));
    r.setAttribute("aria-label", "Soundboard volume");
    r.addEventListener("input", () => { sbPrefs.vol = Number(r.value) / 100; if (sbBus) sbBus.gain.value = sbPrefs.vol; saveSbPrefs(); });
    r.addEventListener("click", (e) => e.stopPropagation());
    vol.append(icon("volume", 15), vl, r);
    body.appendChild(vol);
    body.appendChild(switchRow("hear soundboards", "off means sounds others play stay silent for you", sbPrefs.hear, (v) => { sbPrefs.hear = v; saveSbPrefs(); renderBoard(); }));
    const ek = document.createElement("button");
    ek.type = "button";
    ek.className = "btn slim ghost sb-keys-btn" + (sbEditKeys ? " on" : "");
    ek.append(icon("pencil", 13), document.createTextNode(sbEditKeys ? " done with keys" : " change keys"));
    ek.addEventListener("click", (e) => { e.stopPropagation(); sbEditKeys = !sbEditKeys; sbWaitKey = ""; renderBoard(); });
    body.appendChild(ek);
  }
  function openBoard(open) {
    boardOpen = open;
    $("board-panel").hidden = !open;
    $("board-btn").classList.toggle("on", open);
    document.body.classList.toggle("sound-open", open || soundOpen || channelOpen);
    if (!open) { sbEditKeys = false; sbWaitKey = ""; }
    if (open) { renderBoard(); if (!clips.length) loadClips(); }
  }
  $("board-btn").addEventListener("click", (e) => { e.stopPropagation(); closeMenu(); setChat(false); openSound(false); openChannel(false); openBoard(!boardOpen); });
  $("board-close").addEventListener("click", () => openBoard(false));
  $("board-panel").addEventListener("click", (e) => e.stopPropagation());
  document.addEventListener("click", () => { if (boardOpen) openBoard(false); });
  document.addEventListener("keydown", (e) => {
    const t = e.target;
    const typing = t && (t.isContentEditable || /^(input|textarea|select)$/i.test(t.tagName));
    if (sbWaitKey) {
      if (typing && t.type !== "range") return;
      e.preventDefault();
      const k = e.key.toLowerCase();
      if (k === "escape") { sbWaitKey = ""; return renderBoard(); }
      if (k === "backspace" || k === "delete") delete sbKeys[sbWaitKey];
      else if (k.length !== 1 || SB_RESERVED.has(k)) { toast(k === "h" ? "h raises your hand, pick another key" : k === "/" ? "/ starts a command, pick another key" : k === " " ? "space is push to talk, pick another key" : "pick a letter, number or symbol key"); return; }
      else { for (const id of Object.keys(sbKeys)) if (sbKeys[id] === k) delete sbKeys[id]; sbKeys[sbWaitKey] = k; }
      sbWaitKey = "";
      saveSbPrefs();
      return renderBoard();
    }
    if (typing || e.ctrlKey || e.metaKey || e.altKey || e.repeat || !me) return;
    const k = e.key.toLowerCase();
    for (const [id, key] of Object.entries(sbKeys)) {
      if (key !== k) continue;
      if (id.startsWith("c:") && !clipBufs.has(id.slice(2))) { loadClips(); return; }
      e.preventDefault();
      sbPlay(id);
      return;
    }
  });
  // clips load in the background once you're in, so their keys work right away
  setTimeout(() => { if (Object.keys(sbKeys).some((k) => k.startsWith("c:"))) loadClips(); }, 3000);

  function openChannel(open) {
    channelOpen = open && amHost;
    $("channel-panel").hidden = !channelOpen;
    document.body.classList.toggle("sound-open", channelOpen || soundOpen || boardOpen);
    $("channel-btn").classList.toggle("on", channelOpen);
    chanKey = "";
    if (channelOpen) renderChannel(true);
  }
  $("channel-btn").addEventListener("click", (e) => { e.stopPropagation(); closeMenu(); setChat(false); openSound(false); openBoard(false); openChannel(!channelOpen); });
  $("channel-close").addEventListener("click", () => openChannel(false));
  $("channel-panel").addEventListener("click", (e) => e.stopPropagation());
  document.addEventListener("click", () => { if (channelOpen) openChannel(false); });

  function openSound(open) {
    soundOpen = open;
    $("sound-panel").hidden = !open;
    document.body.classList.toggle("sound-open", open || channelOpen || boardOpen);
    $("voice-btn").classList.toggle("on", open);
    if (open) renderSound();
  }
  $("voice-btn").addEventListener("click", (e) => { e.stopPropagation(); closeMenu(); setChat(false); openChannel(false); openBoard(false); openSound(!soundOpen); });
  $("sound-close").addEventListener("click", () => openSound(false));
  $("sound-panel").addEventListener("click", (e) => e.stopPropagation());
  document.addEventListener("click", () => { if (soundOpen) openSound(false); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !document.querySelector("dialog[open]")) { openSound(false); openChannel(false); openBoard(false); setChat(false); } });

  // mic check: five seconds, then hear the plain mic against the radiochan voice
  let checkAudio = null;
  let checkBusy = false;
  function checkPlay(url, btn) {
    if (checkAudio) { checkAudio.pause(); checkAudio = null; }
    for (const b of $("mic-check").querySelectorAll(".btn")) b.classList.remove("on");
    checkAudio = new Audio(url);
    sinkTo(checkAudio);
    btn.classList.add("on");
    checkAudio.onended = () => btn.classList.remove("on");
    checkAudio.play().catch(() => {});
  }
  $("check-btn").addEventListener("click", async (e) => {
    e.stopPropagation();
    if (checkBusy) return;
    if (typeof MediaRecorder === "undefined") return toast("this browser can't record a mic check");
    checkBusy = true;
    const btn = $("check-btn"), out = $("check-out"), note = $("check-note");
    out.hidden = true;
    let cap = null;
    try {
      cap = await RCVoice.capture();
      const rec = (stream) => new Promise((resolve) => {
        const chunks = [];
        const r = new MediaRecorder(stream);
        r.ondataavailable = (ev) => { if (ev.data.size) chunks.push(ev.data); };
        r.onstop = () => resolve(URL.createObjectURL(new Blob(chunks, { type: r.mimeType })));
        r.start();
        setTimeout(() => { try { r.stop(); } catch { resolve(""); } }, 5000);
      });
      btn.classList.add("recording");
      note.textContent = "recording, say a few sentences";
      let left = 5;
      btn.lastChild.textContent = ` ${left}`;
      const tick = setInterval(() => { left--; if (left > 0) btn.lastChild.textContent = ` ${left}`; }, 1000);
      const [raw, done] = await Promise.all([rec(cap.raw), cap.chain ? rec(cap.stream) : Promise.resolve("")]);
      clearInterval(tick);
      $("check-raw").onclick = (ev) => { ev.stopPropagation(); checkPlay(raw, $("check-raw")); };
      $("check-done").onclick = (ev) => { ev.stopPropagation(); checkPlay(done || raw, $("check-done")); };
      $("check-done").hidden = !done;
      out.hidden = false;
      note.textContent = done ? "compare your plain mic with what the channel hears" : "this is what the channel hears";
      if (done) checkPlay(done, $("check-done"));
    } catch (err) {
      note.textContent = "couldn't open your mic. check the browser's mic permission";
    } finally {
      if (cap) cap.stop();
      btn.classList.remove("recording");
      btn.lastChild.textContent = " mic check";
      checkBusy = false;
    }
  });

  // "waiting for a gap": shown while you talk but someone else has the floor
  function renderGap() {
    $("gap-hint").hidden = !(me && oneVoice && talking && ducked(me));
  }

  // ---------- phone layout: chat as a sheet ----------
  function renderUnread() {
    const b = $("chat-unread");
    b.hidden = !unread;
    b.textContent = unread > 99 ? "99+" : String(unread);
  }
  function setChat(open) {
    document.body.classList.toggle("chat-open", open);
    if (!open && pickAnchor && pickAnchor.closest(".chat")) closePicker();
    if (open) {
      unread = 0;
      renderUnread();
      const log = $("chat-log");
      log.scrollTop = log.scrollHeight;
    } else if (document.activeElement === $("chat-input")) $("chat-input").blur();
  }
  $("chat-toggle").addEventListener("click", (e) => { e.stopPropagation(); uiSound("tick"); closeMenu(); openSound(false); setChat(!document.body.classList.contains("chat-open")); });
  $("chat-close").addEventListener("click", () => setChat(false));
  $("backdrop").addEventListener("click", () => { setChat(false); openSound(false); openChannel(false); closeMenu(); });
  // Keep sheets above the on-screen keyboard.
  if (window.visualViewport) {
    const vv = window.visualViewport;
    const fit = () => {
      const kb = Math.max(0, window.innerHeight - vv.height - vv.offsetTop);
      document.documentElement.style.setProperty("--kb", kb + "px");
      document.documentElement.style.setProperty("--vvh", vv.height + "px");
      requestAnimationFrame(placePicker);
    };
    vv.addEventListener("resize", fit);
    vv.addEventListener("scroll", fit);
    fit();
  }

  // ---------- speaking visuals ----------
  // Each speaker's level is measured from their audio, normalised against an
  // adaptive noise floor, then smoothed (fast attack, slow release). It drives
  // a glow ring that warms from deep red to bright rose, white sound-wave bars
  // and ripples drawn behind the avatar, and a small green "talking" dot.
  function watchLevel(uid, stream) {
    if (!audioCtx) return;
    try {
      const src = audioCtx.createMediaStreamSource(stream);
      const an = audioCtx.createAnalyser();
      an.fftSize = 512;
      an.smoothingTimeConstant = 0.6;
      src.connect(an);
      meters.set(uid, {
        an, stream,
        time: new Uint8Array(an.fftSize),
        freq: new Uint8Array(an.frequencyBinCount),
        floor: 2, peak: 20, level: 0,
      });
    } catch (e) {
      console.warn("meter failed", e);
    }
  }

  function measure(uid, m) {
    const u = users.find((x) => x.id === uid);
    const silent = !u || !u.stage || u.muted || u.hostMuted || (uid === me && selfMuted);
    m.an.getByteTimeDomainData(m.time);
    let sum = 0;
    for (const v of m.time) sum += (v - 128) * (v - 128);
    const rms = Math.sqrt(sum / m.time.length);
    // noise floor follows quiet quickly and loud very slowly; peak decays slowly
    m.floor = rms < m.floor ? m.floor + (rms - m.floor) * 0.2 : m.floor + (rms - m.floor) * 0.002;
    m.peak = Math.max(rms, m.peak * 0.997, m.floor + 12);
    let target = silent ? 0 : Math.min(1, Math.max(0, (rms - m.floor - 1.2) / (m.peak - m.floor)));
    target = Math.pow(target, 0.7);
    m.level += (target - m.level) * (target > m.level ? 0.45 : 0.08);
    if (m.level < 0.004) m.level = 0;
    return m.level;
  }

  // Who has the room's attention: a slow "presence" follows each voice, the
  // strongest one grows and the others ease back, on a soft spring so changes
  // of speaker glide and settle instead of snapping.
  const focus = new Map(); // uid -> { x, v, pres }
  let lastT = 0;
  function stepFocus(t, levels) {
    const dt = Math.min(0.05, lastT ? (t - lastT) / 1000 : 0.016);
    lastT = t;
    let top = null, topP = 0.12, talkers = 0;
    for (const u of users) {
      if (!u.stage) { focus.delete(u.id); continue; }
      let f = focus.get(u.id);
      if (!f) { f = { x: 0, v: 0, pres: 0 }; focus.set(u.id, f); }
      const L = levels.get(u.id) || 0;
      f.pres += (L - f.pres) * (L > f.pres ? 6 : 1.4) * dt;
      if (f.pres > 0.12) talkers++;
      if (f.pres > topP) { topP = f.pres; top = u.id; }
    }
    const many = users.filter((u) => u.stage).length > 1;
    for (const [uid, f] of focus) {
      // +1 = leading voice, -1 = eased back while someone else leads
      const target = !many || !top ? 0 : uid === top ? 1 : f.pres > 0.12 ? 0.25 : -1;
      const a = (target - f.x) * 90 - f.v * 15;
      f.v += a * dt;
      f.x += f.v * dt;
    }
  }

  const DPR = Math.min(window.devicePixelRatio || 1, 2);

  // One sound wave for the whole channel: everyone's voices folded into a
  // single row of bars, tallest in the middle, resting as a line of dots.
  const WAVE_N = 25;
  const waveH = new Float32Array(WAVE_N);
  // The wave takes the colour of whoever is loudest: their ring colour (or
  // gradient), blended in slowly and flowing along the bars. Green when the
  // speaker has none, and back to green a moment after the room goes quiet.
  const rgbOf = (h) => { const n = parseInt(h.slice(1), 16); return [n >> 16 & 255, n >> 8 & 255, n & 255]; };
  const waveCol = [rgbOf(RC.RING_DEFAULT), rgbOf(RC.RING_DEFAULT)];
  let waveWho = "", waveWhoL = 0, waveQuiet = 0, waveT = 0;
  const calmWave = matchMedia("(prefers-reduced-motion: reduce)");
  function drawWave(levels) {
    const cv = $("room-wave");
    if (!cv) return;
    const W = cv.clientWidth, H = cv.clientHeight;
    if (!W) return;
    if (cv.width !== W * DPR) { cv.width = W * DPR; cv.height = H * DPR; }
    const target = new Float32Array(WAVE_N);
    let loud = 0, loudId = "";
    for (const [uid, m] of meters) {
      const L = levels.get(uid) || 0;
      if (L <= 0.02 || !m.freq) continue;
      if (L > loud) { loud = L; loudId = uid; }
      m.an.getByteFrequencyData(m.freq);
      const half = (WAVE_N - 1) / 2;
      for (let i = 0; i < WAVE_N; i++) {
        const k = Math.abs(i - half) / half; // 0 in the middle, 1 at the edges
        const v = m.freq[2 + Math.floor(k * 36)] / 255;
        target[i] = Math.max(target[i], Math.min(1, v * v * (0.55 + 0.75 * L) * (1 - k * 0.35)));
      }
    }
    // who the wave follows: the loudest voice, with a little stickiness so
    // two people talking over each other don't flicker it
    const now = performance.now();
    if (loudId) {
      waveQuiet = now;
      if (loudId !== waveWho && (!waveWho || loud > waveWhoL * 1.35 || !(levels.get(waveWho) > 0.02))) waveWho = loudId;
      waveWhoL = levels.get(waveWho) || loud;
    } else if (waveWho && now - waveQuiet > 900) waveWho = "";
    const want = waveWho ? ringFor(waveWho).map(rgbOf) : [rgbOf(RC.RING_DEFAULT), rgbOf(RC.RING_DEFAULT)];
    const calm = calmWave.matches, ease = calm ? 0.25 : 0.045;
    for (let c = 0; c < 2; c++) for (let k = 0; k < 3; k++) waveCol[c][k] += (want[c][k] - waveCol[c][k]) * ease;
    if (!calm) waveT += 0.018;
    const ctx = cv.getContext("2d");
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    ctx.clearRect(0, 0, W, H);
    const step = W / WAVE_N, bw = Math.max(2, Math.min(3, step * 0.42));
    const [ca, cb] = waveCol;
    for (let i = 0; i < WAVE_N; i++) {
      waveH[i] += (target[i] - waveH[i]) * (target[i] > waveH[i] ? 0.5 : 0.14);
      const h = Math.max(bw, waveH[i] * H);
      const x = i * step + (step - bw) / 2, y = (H - h) / 2;
      if (waveH[i] > 0.03) {
        // a gradient drifts slowly along the bars; taller bars run a little lighter
        const f = 0.5 + 0.5 * Math.sin(i / (WAVE_N - 1) * Math.PI * 2 - waveT * 2.2);
        const lift = Math.min(0.3, waveH[i] * 0.3);
        const col = (k) => Math.round(ca[k] + (cb[k] - ca[k]) * f + (255 - ca[k] - (cb[k] - ca[k]) * f) * lift);
        ctx.fillStyle = `rgb(${col(0)},${col(1)},${col(2)})`;
      } else ctx.fillStyle = "rgba(255,255,255,.16)";
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(x, y, bw, h, bw / 2); else ctx.rect(x, y, bw, h);
      ctx.fill();
    }
  }
  // a person's speaking ring colours, read from who's in the channel
  function ringFor(uid) { const u = users.find((x) => x.id === uid); return RC.ringColors(u && u.ring); }
  const hexA = (h, a) => { const n = parseInt(h.slice(1), 16); return `rgba(${n >> 16 & 255},${n >> 8 & 255},${n & 255},${Math.max(0, Math.min(1, a)).toFixed(2)})`; };
  function drawViz(cv, pfp, dot, m, t) {
    const L = m ? m.level : 0;
    const fo = focus.get(cv.dataset.uid);
    const fx = fo ? fo.x : 0;
    const size = pfp.offsetWidth;
    const pad = Math.round(size * 0.42);
    const W = size + pad * 2;
    if (cv.width !== W * DPR) {
      cv.width = cv.height = W * DPR;
      cv.style.width = cv.style.height = W + "px";
      cv.style.left = cv.style.top = -pad + "px";
    }
    const ctx = cv.getContext("2d");
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    ctx.clearRect(0, 0, W, W);
    // The avatar, its ring and the waves all live in one wrapper and scale together.
    const person = pfp.parentElement.parentElement;
    const sc = (1 + L * 0.05) * (1 + (fx > 0 ? fx * 0.13 : fx * 0.07));
    pfp.parentElement.style.transform = `scale(${sc})`;
    if (person) {
      person.style.opacity = String(1 + Math.min(0, fx) * 0.28);
      // a grown picture pushes its name and role down by as much as it grew,
      // so it never covers them
      person.style.setProperty("--push", (Math.max(0, sc - 1) * size / 2 + (L > 0 ? 3 : 0)).toFixed(1) + "px");
    }
    if (L <= 0) return;
    const c = W / 2;
    const r = size / 2;

    // speaking ring: their own colour (green unless they picked one),
    // thicker and glowing more the louder the voice
    const [ca, cb] = ringFor(cv.dataset.uid);
    ctx.beginPath();
    ctx.arc(c, c, r + 1.5, 0, Math.PI * 2);
    if (ca === cb) ctx.strokeStyle = ca;
    else { const g = ctx.createLinearGradient(c - r, c - r, c + r, c + r); g.addColorStop(0, ca); g.addColorStop(1, cb); ctx.strokeStyle = g; }
    ctx.globalAlpha = 0.85 + L * 0.15;
    ctx.lineWidth = 2 + L * 1.5;
    ctx.shadowColor = cb;
    ctx.shadowBlur = 6 + L * 18;
    ctx.stroke();
    ctx.shadowBlur = 0;
    ctx.globalAlpha = 1;
  }

  function vizLoop(t) {
    const levels = new Map();
    for (const [uid, m] of meters) levels.set(uid, measure(uid, m));
    stepFocus(t, levels);
    if (!browsing) drawWave(levels);
    if (browsing) { stepMini(levels); requestAnimationFrame(vizLoop); return; }
    // everywhere else a speaker's picture shows (chat, pinned message, typing
    // line, @ suggestions) it glows green with their voice as it happens
    for (const el of document.querySelectorAll(".chat-pfp[data-uid], .sug-pfp[data-uid], .typing-pfp[data-uid]")) {
      const L = levels.get(el.dataset.uid) || 0;
      if (L > 0.03) {
        const [ca, cb] = ringFor(el.dataset.uid);
        el.style.boxShadow = `0 0 0 ${(1.5 + L * 1.5).toFixed(1)}px ${ca}, 0 0 ${(4 + L * 14).toFixed(0)}px ${hexA(cb, 0.25 + L * 0.5)}`;
        el.style.transform = `scale(${(1 + L * 0.06).toFixed(3)})`;
      } else if (el.style.boxShadow) { el.style.boxShadow = ""; el.style.transform = ""; }
    }
    for (const cv of document.querySelectorAll("canvas.viz")) {
      const pfp = cv.nextElementSibling;
      const dot = pfp && pfp.nextElementSibling;
      if (!pfp || !dot) continue;
      const m = meters.get(cv.dataset.uid);
      drawViz(cv, pfp, dot, m && levels.has(cv.dataset.uid) ? m : null, t);
    }
    requestAnimationFrame(vizLoop);
  }
  requestAnimationFrame(vizLoop);
  function paintSpeaking() {}
})();
