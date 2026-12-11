// radiochan room page. Plain JS, no build step.
// Voice goes browser -> Cloudflare Realtime SFU -> browsers. The room server
// (a Cloudflare Worker) only handles room state, chat, moderation and signalling.
(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const { icon, avatar, nameLine, flagEl, countryName, FLAGS } = RC;
  const ICE = [{ urls: "stun:stun.cloudflare.com:3478" }];
  const STAGE_MAX = 6;
  // Audio: mono Opus at 64 kbps with in-band FEC, DTX for silence, full 48 kHz band.
  const AUDIO_KBPS = 64;

  const CODE = ((location.pathname.match(/^\/(?:room|channel)\/([a-z0-9]{3,12})/) || [])[1] || "main").toLowerCase();
  // Private channels: the key is the #k=... part of the invite link.
  const KEY_B64 = (location.hash.match(/[#&]k=([A-Za-z0-9_-]{43})/) || [])[1] || "";
  const LINK = `${location.origin}/channel/${CODE}/${KEY_B64 ? "#k=" + KEY_B64 : ""}`;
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

  let pubPC = null;
  let pubSender = null;
  let micCap = null;      // open mic + voice chain (RCVoice.capture)
  let oneVoice = false;   // channel setting: one voice at a time
  let floor = { uid: "", host: false };
  let talking = false;
  let talkTimer = 0;
  let unread = 0;
  let selfMuted = false;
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
    const worker = new Worker("/assets/e2ee-worker.js?v=1");
    worker.postMessage({ t: "key", raw: audio });
    e2ee = { worker, chatKey };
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
  async function sealText(text) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, e2ee.chatKey, new TextEncoder().encode(text)));
    const out = new Uint8Array(12 + ct.length);
    out.set(iv); out.set(ct, 12);
    return b64u(out);
  }
  // Decrypt a chat entry in place, then fill in what the server couldn't see.
  async function openChat(c, fresh) {
    if (!c.enc || c.opened) return;
    c.opened = true;
    try {
      const d = unb64u(c.enc);
      c.text = new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: d.slice(0, 12) }, e2ee.chatKey, d.slice(12)));
    } catch { c.text = "(couldn't decrypt this message)"; }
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
    $("enc-voice").lastChild.textContent = isPrivate ? " voice aes-256-gcm end-to-end encrypted" : " voice dtls-srtp aes-gcm encrypted in transit";
    $("enc-chat").lastChild.textContent = isPrivate ? " chat aes-256-gcm end-to-end encrypted" : " chat tls 1.3 encrypted in transit";
    $("enc-voice").classList.toggle("e2e", isPrivate);
    $("enc-chat").classList.toggle("e2e", isPrivate);
    if (!isPrivate) return true;
    let why = "";
    if (!KEY_B64) why = "this channel is private. open it with the full invite link from someone inside";
    else if (!canE2ee()) why = "this browser can't do end-to-end encryption, so it can't join a private channel";
    if (why) { showJoinError(why); $("join-btn").disabled = true; return false; }
    setupE2ee().then(() => { for (const c of chat) openChat(c, false); });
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
        artwork: [{ src: "/assets/icon-192.png", sizes: "192x192", type: "image/png" }, { src: "/assets/icon-512.png", sizes: "512x512", type: "image/png" }],
      });
      navigator.mediaSession.playbackState = listenPaused ? "paused" : "playing";
    } catch {}
  }
  function setListenPaused(p) {
    listenPaused = p;
    if (keepAlive) { if (p) keepAlive.pause(); else keepAlive.play().catch(() => {}); }
    rerouteAll();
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
    send({ t: "join", name: localStorage.getItem("rc_name"), pic: localStorage.getItem("rc_pic") || "", deviceId, hostToken });
  }

  function showJoinError(text) {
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
    ws = new WebSocket(RC.WS + "/ws?room=" + encodeURIComponent(CODE));
    const sock = ws;
    ws.onopen = () => { opened = true; reconnectDelay = 1000; if (wantJoin) sendJoin(); setTimeout(sendPing, 400); setTimeout(sendPing, 1500); };
    ws.onmessage = (ev) => {
      if (ws !== sock) return;
      let m;
      try { m = JSON.parse(ev.data); } catch { return; }
      handle(m);
    };
    ws.onclose = (ev) => {
      if (ws !== sock) return;
      for (const [, p] of pending) p.reject(new Error("disconnected"));
      pending.clear();
      teardownMedia();
      if (leaving || ev.code === 4001 || ev.code === 4003) return;
      if (ev.code === 4004 || (!opened && !me)) {
        me = null;
        document.body.classList.remove("tuned");
        openTuneIn();
        $("join-name").textContent = "channel closed";
        $("join-name").classList.remove("quoted");
        $("join-fm").hidden = true;
        showJoinError(closeReason || "this channel doesn't exist anymore. channels close once everyone leaves, so start a new one from the channels page");
        $("join-btn").disabled = true;
        // nothing to tune in to: no name field, just the way back
        $("join-view").classList.add("closed");
        $("closed-go").hidden = false;
        if (browsing) showBrowse(false);
        return;
      }
      if (me) sysMsg("connection lost, reconnecting…");
      setTimeout(connect, reconnectDelay);
      reconnectDelay = Math.min(reconnectDelay * 2, 15000);
    };
  }
  connect();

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
    nowTitle = t; nowFm = fm || nowFm;
    paintMediaSession();
    $("join-name").textContent = t;
    $("join-name").classList.add("quoted");
    $("room-title").textContent = t;
    $("room-title").title = t;
    const f = fm ? `${fm} FM` : "";
    $("join-fm").textContent = f;
    $("room-fm").textContent = f;
    $("join-fm").hidden = $("room-fm").hidden = !f;
    document.title = `${f ? f + " · " : ""}${t} · radiochan`;
  }

  function applySettings(st) {
    if (!st) return;
    settings = st;
    if (st.title) setTitle(st.title, curFm);
    category = st.category || "";
    const was = oneVoice;
    oneVoice = !!st.oneVoice;
    if (oneVoice && !was && talking) send({ t: "vad", on: true });
    RCVoice.setPolicy("anon", st.allowChangers !== false);
    rerouteAll();
    renderSound();
    renderChannel();
    renderDesc();
    render();
  }

  function handle(m) {
    switch (m.t) {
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
      case "reacts": {
        const c = chat.find((x) => x.id === m.id);
        if (c) { c.reactions = m.reactions; queueChatRender(); }
        if (m.added) floatEmoji(m.emoji, m.by);
        break;
      }
      case "del": {
        const c = chat.find((x) => x.id === m.id);
        if (c) { c.deleted = true; c.text = ""; delete c.enc; delete c.reactions; c.mentions = []; queueChatRender(); }
        break;
      }
      case "typing":
        onTyping(m.id);
        break;
      case "pin":
        setPin(m.pin);
        setPoll(m.poll);
        setTimer(m.timer);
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
        }
        break;
      case "welcome":
        me = m.you;
        amHost = m.host;
        amOwner = m.owner;
        amMod = !!m.mod;
        devKey = m.devKey || "";
        if (audioCtx && audioCtx.state === "running") uiSound("tunein");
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
        setState(m);
        startListening();
        break;
      case "state":
        setState(m);
        break;
      case "category":
        category = m.category || "";
        render();
        break;
      case "chat":
        chatMsg(m.msg);
        typing.delete(m.msg.from); paintTyping();
        if (m.msg.enc && e2ee) openChat(m.msg, true);
        if ((m.msg.mentions || []).includes(me)) playPing();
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
        selfMuted = true; // you arrive muted; the mic opens only when you unmute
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
        if ($("profile-dialog").open) { $("profile-error").textContent = m.text; $("profile-error").hidden = false; }
        break;
      case "renamed":
        localStorage.setItem("rc_name", m.name);
        $("name").value = m.name;
        if ($("profile-dialog").open) $("profile-dialog").close();
        break;
      case "error":
        showJoinError(m.text);
        break;
      case "kicked":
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
  function setState(m) {
    users = m.users || [];
    const pk = users.map((u) => u.id + (u.pic || "")).join();
    if (pk !== picsKey) { picsKey = pk; queueChatRender(); }
    hostOnline = !!m.hostOnline;
    liveSince = m.liveSince || 0;
    render();
    if (me && (subReady || users.some((u) => u.stage && u.track && u.id !== me))) syncSubscriptions();
  }

  let picsKey = "";
  function person(u) {
    const d = document.createElement("div");
    d.className = "person" + (u.id === me ? " me" : "") + (u.owner ? " is-owner" : "");
    const p = avatar(u.name, u.owner ? "owner" : "", u.pic);
    p.dataset.uid = u.id;
    if (u.stage && (u.muted || u.hostMuted || !u.track)) {
      const b = document.createElement("span");
      b.className = "badge muted";
      b.title = u.hostMuted ? "Muted by host" : u.track ? "Muted" : "Connecting mic";
      b.appendChild(icon("micOff", 15));
      p.appendChild(b);
    }
    else {
      // host, co-host or mod: a small mark where the muted mark would sit
      const role = u.owner ? "host" : u.host ? "co-host" : u.mod ? "mod" : "";
      if (role) {
        const b = document.createElement("span");
        b.className = "badge role-badge " + (u.owner ? "r-host" : u.host ? "r-cohost" : "r-mod");
        b.title = role;
        b.appendChild(icon(u.mod && !u.host ? "hammer" : "crown", 15));
        p.appendChild(b);
      }
    }
    if (!u.stage && u.hand) {
      p.classList.add("hand-up");
      const b = document.createElement("span");
      b.className = "badge hand";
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
    if (u.chatMuted) d.classList.add("chat-muted");
    d.addEventListener("click", (e) => openMenu(u, e));
    return d;
  }

  // ---------- theme: the meeting table ----------
  // Speakers sit around the far side of a table, their pictures as heads. It is
  // all flat layers (wall, people, table, dust) that slide by different amounts
  // as the "camera" drifts, which is what gives it depth without real 3D.
  const SC_W = 760, SC_H = 400;
  const SC_BACK = `<svg viewBox="0 0 760 400" preserveAspectRatio="none" aria-hidden="true">
    <defs>
      <linearGradient id="scWall" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#171113"/><stop offset=".7" stop-color="#0f0b0c"/><stop offset="1" stop-color="#0b0a0b"/></linearGradient>
      <radialGradient id="scLamp" cx=".5" cy="0" r=".85"><stop offset="0" stop-color="#fff" stop-opacity=".16"/><stop offset=".35" stop-color="#ffd9d0" stop-opacity=".06"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></radialGradient>
      <radialGradient id="scFloor" cx=".5" cy=".5" r=".5"><stop offset="0" stop-color="#000" stop-opacity=".55"/><stop offset="1" stop-color="#000" stop-opacity="0"/></radialGradient>
      <linearGradient id="scPanel" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#fff" stop-opacity=".035"/><stop offset=".5" stop-color="#fff" stop-opacity="0"/><stop offset="1" stop-color="#000" stop-opacity=".12"/></linearGradient>
    </defs>
    <rect x="-80" y="0" width="920" height="400" fill="url(#scWall)"/>
    ${[...Array(11)].map((_, i) => `<rect x="${-80 + i * 84}" y="14" width="78" height="250" rx="3" fill="url(#scPanel)"/>`).join("")}
    <rect x="-80" y="268" width="920" height="2" fill="#fff" opacity=".05"/>
    <g transform="translate(380 58)">
      <rect x="-62" y="-19" width="124" height="38" rx="9" fill="#1a0a0b" stroke="#c81d25" stroke-opacity=".7" stroke-width="1.5"/>
      <rect x="-62" y="-19" width="124" height="38" rx="9" fill="#c81d25" opacity=".1"/>
      <text x="0" y="6" text-anchor="middle" font-family="Inter Variable, system-ui, sans-serif" font-size="16" font-weight="600" letter-spacing="3" fill="#ff5a60">on air</text>
    </g>
    <ellipse cx="380" cy="60" rx="150" ry="46" fill="#c81d25" opacity=".07"/>
    <rect x="-80" y="0" width="920" height="400" fill="url(#scLamp)"/>
    <ellipse cx="380" cy="372" rx="430" ry="46" fill="url(#scFloor)"/>
  </svg>`;
  const SC_TABLE = `<svg viewBox="0 0 760 400" aria-hidden="true">
    <defs>
      <radialGradient id="scTop" cx=".5" cy=".2" r=".9"><stop offset="0" stop-color="#4a1c20"/><stop offset=".45" stop-color="#2a1013"/><stop offset="1" stop-color="#150809"/></radialGradient>
      <linearGradient id="scApron" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#1d0b0d"/><stop offset="1" stop-color="#0c0607"/></linearGradient>
      <radialGradient id="scGloss" cx=".5" cy=".5" r=".5"><stop offset="0" stop-color="#fff" stop-opacity=".17"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></radialGradient>
      <linearGradient id="scMetal" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#55505a"/><stop offset=".5" stop-color="#d9d5dc"/><stop offset="1" stop-color="#4a454d"/></linearGradient>
    </defs>
    <path d="M50 300 A330 78 0 0 0 710 300 L710 326 A330 78 0 0 1 50 326 Z" fill="url(#scApron)"/>
    <ellipse cx="380" cy="300" rx="330" ry="78" fill="url(#scTop)"/>
    <ellipse cx="380" cy="300" rx="330" ry="78" fill="none" stroke="#fff" stroke-opacity=".13" stroke-width="1.4"/>
    <ellipse cx="380" cy="300" rx="308" ry="68" fill="none" stroke="#000" stroke-opacity=".28" stroke-width="1"/>
    <ellipse cx="380" cy="282" rx="210" ry="34" fill="url(#scGloss)"/>
    <path d="M70 326 A330 78 0 0 0 690 326" fill="none" stroke="#fff" stroke-opacity=".05" stroke-width="1"/>
    <g>
      <ellipse cx="380" cy="318" rx="34" ry="8" fill="#000" opacity=".45"/>
      <ellipse cx="380" cy="314" rx="26" ry="6.5" fill="#1b181c" stroke="#fff" stroke-opacity=".18"/>
      <rect x="377.5" y="274" width="5" height="40" rx="2" fill="url(#scMetal)"/>
      <rect x="366" y="238" width="28" height="42" rx="14" fill="#121013" stroke="url(#scMetal)" stroke-width="2"/>
      <path d="M368 252h24M368 259h24M368 266h24" stroke="#fff" stroke-opacity=".22" stroke-width="1"/>
      <circle cx="380" cy="244" r="1.8" fill="#ff5a60"/>
    </g>
    ${[[170, 300], [590, 300], [275, 330], [485, 330]].map(([x, y]) => `<g><ellipse cx="${x}" cy="${y + 9}" rx="15" ry="4" fill="#000" opacity=".4"/><path d="M${x - 9} ${y - 8}h18l-2 16a7 3 0 0 1-14 0z" fill="#e9e5e7" opacity=".9"/><ellipse cx="${x}" cy="${y - 8}" rx="9" ry="3" fill="#fff"/><ellipse cx="${x}" cy="${y - 8}" rx="7" ry="2.1" fill="#2b1512"/></g>`).join("")}
  </svg>`;
  let scene = null;
  function buildScene(st, stage) {
    const wrap = document.createElement("div"); wrap.className = "scene";
    const inner = document.createElement("div"); inner.className = "scene-in";
    const back = document.createElement("div"); back.className = "sc-layer sc-back"; back.innerHTML = SC_BACK;
    const seats = document.createElement("div"); seats.className = "sc-layer sc-seats";
    const table = document.createElement("div"); table.className = "sc-layer sc-table"; table.innerHTML = SC_TABLE;
    const dust = document.createElement("canvas"); dust.className = "sc-layer sc-dust"; dust.width = SC_W; dust.height = SC_H;
    // the host takes the middle seat, everyone else alternates outward from there
    const order = [];
    stage.forEach((u, i) => (i % 2 ? order.push(u) : order.unshift(u)));
    const mid = order.indexOf(stage[0]);
    if (stage.length > 2 && mid !== Math.floor((order.length - 1) / 2)) { order.splice(mid, 1); order.splice(Math.floor(order.length / 2), 0, stage[0]); }
    const n = order.length, step = n > 1 ? Math.min(150, 540 / (n - 1)) : 0;
    const pos = new Map();
    order.forEach((u, i) => {
      const dx = (i - (n - 1) / 2) * step;
      const edge = 300 - 78 * Math.sqrt(1 - (dx / 330) ** 2); // the far rim of the table at this seat
      const ss = 0.86 + 0.16 * Math.abs(dx) / 270;
      const el = person(u);
      el.classList.add("seat");
      el.style.left = 380 + dx + "px";
      el.style.bottom = SC_H - edge + 26 + "px";
      el.style.setProperty("--ss", ss.toFixed(3));
      el.style.zIndex = String(10 + Math.round(Math.abs(dx)));
      seats.appendChild(el);
      pos.set(u.id, { x: 380 + dx, y: edge - 26 - 50 * ss, sx: dx / 270 });
    });
    if (!n) { const e = document.createElement("div"); e.className = "sc-empty"; e.textContent = "no one at the table"; seats.appendChild(e); }
    inner.append(back, seats, table, dust);
    wrap.appendChild(inner);
    st.appendChild(wrap);
    const keep = scene || {};
    scene = { wrap, inner, dust, pos, cam: keep.cam || 0, camY: keep.camY || 0, zoom: keep.zoom || 0, dots: keep.dots || null };
    fitScene();
  }
  function fitScene() {
    if (!scene || !scene.wrap.isConnected) return;
    const k = Math.min(1, scene.wrap.clientWidth / SC_W);
    scene.k = k;
    scene.wrap.style.height = SC_H * k + "px";
  }
  addEventListener("resize", fitScene);
  // the camera never quite sits still, and it leans toward whoever is talking;
  // the dust in the lamp light drifts toward them too
  function sceneStep(t, levels) {
    if (!scene || !scene.wrap.isConnected) return;
    let who = null, top = 0.05;
    for (const [uid, p] of scene.pos) { const L = levels.get(uid) || 0; if (L > top) { top = L; who = p; } }
    const sway = Math.sin(t / 4300) * 9 + Math.sin(t / 2700 + 1) * 4;
    const swayY = Math.sin(t / 5100 + 2) * 3;
    scene.cam += ((who ? -who.sx * 26 : 0) + sway - scene.cam) * 0.03;
    scene.camY += (swayY - scene.camY) * 0.03;
    scene.zoom += ((who ? 0.035 : 0) - scene.zoom) * 0.02;
    const s = scene.inner.style;
    s.setProperty("--cam", scene.cam.toFixed(2) + "px");
    s.setProperty("--camy", scene.camY.toFixed(2) + "px");
    s.transform = `scale(${(scene.k * (1 + scene.zoom)).toFixed(4)})`;
    if (!scene.dots) scene.dots = [...Array(38)].map(() => ({ x: Math.random() * SC_W, y: Math.random() * 300, vx: 0, vy: 0, r: 0.7 + Math.random() * 1.5, a: 0.12 + Math.random() * 0.4, ph: Math.random() * 6.28 }));
    const g = scene.dust.getContext("2d");
    g.clearRect(0, 0, SC_W, SC_H);
    g.fillStyle = "#fff";
    for (const d of scene.dots) {
      // a lazy wander, plus a pull toward the speaker that grows with their voice
      d.vx += Math.sin(t / 1900 + d.ph) * 0.004; d.vy += Math.cos(t / 2300 + d.ph * 1.7) * 0.004 - 0.0015;
      if (who) { const dx = who.x - d.x, dy = who.y - d.y, dist = Math.hypot(dx, dy) + 40; d.vx += (dx / dist) * 0.035 * top * 3; d.vy += (dy / dist) * 0.035 * top * 3; }
      d.vx *= 0.97; d.vy *= 0.97;
      d.x += d.vx; d.y += d.vy;
      if (d.y < -6) { d.y = 300; d.x = Math.random() * SC_W; }
      if (d.x < -6) d.x = SC_W + 5; else if (d.x > SC_W + 6) d.x = -5;
      if (d.y > 320) d.vy -= 0.03;
      g.globalAlpha = d.a * (0.7 + 0.3 * Math.sin(t / 900 + d.ph));
      g.beginPath(); g.arc(d.x + scene.cam * 0.6, d.y, d.r, 0, 6.283); g.fill();
    }
    g.globalAlpha = 1;
  }

  function render() {
    const stage = users.filter((u) => u.stage).sort((a, b) => (b.host - a.host) || (a.since - b.since));
    const audience = users.filter((u) => !u.stage).sort((a, b) => (b.hand - a.hand) || (b.host - a.host) || (a.since - b.since));

    const st = $("stage");
    st.textContent = "";
    const themed = settings.theme === "table";
    st.classList.toggle("theme-table", themed);
    if (themed) buildScene(st, stage);
    else if (!stage.length) {
      const e = document.createElement("div");
      e.className = "empty-stage";
      e.textContent = "no one on stage";
      st.appendChild(e);
    } else stage.forEach((u) => st.appendChild(person(u)));

    const au = $("audience");
    au.textContent = "";
    if (!audience.length) {
      const e = document.createElement("div");
      e.className = "muted";
      e.textContent = "everyone here is on stage";
      au.appendChild(e);
    } else audience.forEach((u) => au.appendChild(person(u)));
    paintSpeaking();

    // channel info: speakers' flags, uptime, headcount
    const fl = $("info-flags");
    fl.textContent = "";
    const flags = [...new Set(stage.map((u) => u.flag).filter(Boolean))];
    flags.forEach((c) => { const f = flagEl(c); if (f) fl.appendChild(f); });
    $("info-flags-wrap").hidden = !flags.length;
    const up = $("info-uptime");
    if (liveSince) { up.dataset.since = liveSince; up.textContent = RC.uptime(liveSince); }
    RC.roll($("info-count"), users.length);
    const chip = $("cat-chip");
    chip.textContent = "";
    if (category) chip.appendChild(RC.catChip(category));
    $("cat-wrap").hidden = !category;
    $("channel-btn").hidden = !me || !amHost;

    const mine = myUser();
    const onStage = !!(mine && mine.stage);
    $("hand-btn").hidden = !me || onStage || amHost || amMod;
    $("hand-btn").querySelector(".dock-label").textContent = mine && mine.hand ? "lower hand" : "raise hand";
    $("hand-btn").classList.toggle("raised", !!(mine && mine.hand));
    $("code-btn").hidden = !me;
    $("stage-btn").hidden = !me || onStage || !(amHost || amMod) || stage.length >= STAGE_MAX;
    $("mute-btn").hidden = !onStage;
    $("leave-stage-btn").hidden = !onStage;
    const hm = mine && mine.hostMuted;
    const mb = $("mute-btn");
    mb.textContent = "";
    const ml = document.createElement("span");
    ml.className = "dock-label";
    ml.textContent = hm ? "muted by host" : selfMuted ? "unmute" : "mute";
    mb.append(icon(selfMuted || hm ? "micOff" : "mic", 22), ml);
    mb.classList.toggle("live", !selfMuted && !hm);
    mb.disabled = !!hm;
    mb.classList.toggle("on", selfMuted || !!hm);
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
    const title = document.createElement("div");
    title.className = "title";
    title.appendChild(nameLine(u));
    menu.appendChild(title);
    const add = (ic, label, fn, bad) => {
      const b = document.createElement("button");
      b.append(icon(ic, 16), document.createTextNode(label));
      if (bad) b.className = "bad";
      b.addEventListener("click", (e) => { e.stopPropagation(); closeMenu(); fn(e); });
      menu.appendChild(b);
    };
    const host = (action) => () => send({ t: "host", action, target: u.id });

    if (u.id === me) {
      add("user", "Profile", openProfile);
      if (u.stage) add("down", "Leave stage", () => send({ t: "leaveStage" }));
      else if (amHost || amMod) add("up", "Join stage", () => send({ t: "joinStage" }));
      else add("hand", u.hand ? "Lower hand" : "Raise hand", () => send({ t: "hand", up: !u.hand }));
    } else {
      const row = document.createElement("div");
      row.className = "vol-row";
      const cur = vols.has(u.id) ? vols.get(u.id) : 1;
      const lbl = document.createElement("span");
      lbl.className = "vol-val";
      lbl.textContent = Math.round(cur * 100) + "%";
      const range = document.createElement("input");
      range.type = "range"; range.min = "0"; range.max = "200"; range.step = "5";
      range.value = String(Math.round(cur * 100));
      range.setAttribute("aria-label", `Volume for ${u.name}`);
      range.addEventListener("input", () => { lbl.textContent = range.value + "%"; setVolume(u.id, Number(range.value) / 100); });
      row.append(icon("volume", 16), range, lbl);
      row.addEventListener("click", (e) => e.stopPropagation());
      menu.appendChild(row);
      const hint = document.createElement("div");
      hint.className = "vol-hint";
      hint.textContent = "only changes it for you";
      menu.appendChild(hint);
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
        if (amOwner && u.mod) add("star", "Make co-host", host("cohost"));
        if (amOwner && u.host) add("star", "Remove co-host", host("uncohost"));
        if (amOwner) add("key", "Make host", () => { if (confirmInline(`Hand the channel to ${u.name}?`, "Make host")) host("transfer")(); });
        add("kick", "Kick from channel", host("kick"), true);
        if (amHost) add("ban", "Ban for 7 days", () => { if (confirmInline(`Ban ${u.name} for 7 days?`, "Ban")) host("ban")(); }, true);
      }
      add("flag", "Report", () => openReport(u), true);
    }
    menu.hidden = false;
    document.body.classList.add("menu-open");
    const r = menu.getBoundingClientRect();
    menu.style.left = Math.max(8, Math.min(ev.clientX, innerWidth - r.width - 8)) + "px";
    menu.style.top = Math.max(8, Math.min(ev.clientY, innerHeight - r.height - 8)) + "px";
  }

  let armed = null;
  function confirmInline(text, again = "Ban") {
    if (armed === text) { armed = null; return true; }
    armed = text;
    toast(`${text} choose ${again.toLowerCase()} again to confirm`);
    setTimeout(() => { if (armed === text) armed = null; }, 4000);
    return false;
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
    try { await navigator.clipboard.writeText(LINK); toast("channel link copied"); }
    catch { toast(LINK); }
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
  const EMO = window.RC_EMOJI || { cats: [], list: [] };
  const EMO_BY_NAME = new Map();
  for (const e of EMO.list) for (const n of e[1].split(" ")) EMO_BY_NAME.set(n, e[0]);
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
    requestAnimationFrame(() => { renderQueued = false; renderChat(); });
  }
  const isMine = (c) => !!c && (c.from === me || (devKey && c.dev === devKey));

  function renderChat() {
    const log = $("chat-log");
    const stick = log.scrollHeight - log.scrollTop - log.clientHeight < 60;
    const byId = new Map(chat.map((c) => [c.id, c]));
    log.textContent = "";
    for (const c of chat) log.appendChild(chatRow(c, byId));
    if (stick) log.scrollTop = log.scrollHeight;
    renderPin();
  }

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
      b.addEventListener("click", (e) => { e.stopPropagation(); fn(e); });
      acts.appendChild(b);
    };
    act("smile", "React", (e) => { if (!me) return openTuneIn(); openPicker(e.currentTarget, (em) => send({ t: "react", id: c.id, emoji: em })); });
    act("reply", "Reply", () => startReply(c));
    if (!isMine(c)) act("flag", "Report", () => { if (!me) return openTuneIn(); if (confirmInline("report this message to the hosts?", "report")) send({ t: "reportMsg", id: c.id }); });
    if (amHost || amMod) act("pin", pin && pin.id === c.id ? "Unpin" : "Pin", () => send({ t: "pin", id: pin && pin.id === c.id ? null : c.id }));
    if (isMine(c) || amHost || amMod) act("trash", "Delete", () => { if (confirmInline("delete this message?", "delete")) send({ t: "del", id: c.id }); }, true);
    head.appendChild(acts);

    if (c.replyTo) {
      const q = document.createElement("button");
      q.type = "button";
      q.className = "quote";
      let src = parent && !parent.deleted ? withEmoji(parent.text || "") : c.replySnippet || "";
      if (stickerOf(src)) src = "sticker";
      q.append(icon("reply", 12));
      RC.emojify(q, ` ${parent ? parent.name : c.replyName || "someone"}${src ? ": " + [...src].slice(0, 90).join("") : parent && parent.deleted ? ": message deleted" : ""}`);
      q.addEventListener("click", (e) => { e.stopPropagation(); jumpTo(c.replyTo); });
      body.appendChild(q);
    }
    const t = document.createElement("div");
    t.className = "text";
    const stick = !c.deleted && stickerOf(c.text);
    if (c.enc && c.text === "") t.textContent = e2ee ? "…" : "encrypted message";
    else if (stick) { t.classList.add("sticker-line"); t.appendChild(stickerImg(stick)); }
    else {
      const shown = withEmoji(c.text);
      const one = shown.trim().match(RC.EMOJI_RE);
      if (one && one.length === 1 && one[0] === shown.trim()) t.classList.add("jumbo");
      renderRich(t, shown);
    }
    body.appendChild(t);

    const rx = c.reactions ? Object.entries(c.reactions) : [];
    if (rx.length) {
      const bar = document.createElement("div");
      bar.className = "reacts";
      for (const [em, who2] of rx) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "react" + (who2.includes(devKey) ? " mine" : "");
        const e1 = document.createElement("span"); e1.className = "emo"; e1.appendChild(RC.emojiImg(em));
        const n1 = document.createElement("span"); n1.textContent = who2.length;
        b.append(e1, n1);
        b.addEventListener("click", (e) => { e.stopPropagation(); if (!me) return openTuneIn(); send({ t: "react", id: c.id, emoji: em }); });
        bar.appendChild(b);
      }
      body.appendChild(bar);
    }
    row.append(pf, body);
    row.addEventListener("click", () => {
      for (const o of document.querySelectorAll(".msg.show-acts")) if (o !== row) o.classList.remove("show-acts");
      row.classList.toggle("show-acts");
    });
    return row;
  }

  // **bold**, *italic* or _italic_, __underline__, ~~strike~~, plus @mentions.
  const MD = [
    [/\*\*([^\n]+?)\*\*/, "b"], [/__([^\n]+?)__/, "u"], [/~~([^\n]+?)~~/, "s"],
    [/\*([^\s*][^\n*]*?)\*/, "i"], [/(?<![A-Za-z0-9])_([^\s_][^\n_]*?)_(?![A-Za-z0-9])/, "i"],
  ];
  function renderRich(el, text, depth = 0) {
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
    const names = [...new Set([...users.map((u) => u.name), ...chat.filter((c) => !c.sys).map((c) => c.name), "host", "hosts"])]
      .sort((a, b) => b.length - a.length)
      .map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    const re = new RegExp(`@(${names.join("|")})`, "gi");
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
  const PICS = window.RC_PICS || { cats: [], list: [] };
  const PIC_NAMES = new Set(PICS.list.map((p) => p[0]));
  const stickerOf = (text) => { const m = /^\[sticker:([a-z0-9-]{1,60})\]$/.exec(text || ""); return m && PIC_NAMES.has(m[1]) ? m[1] : ""; };
  function stickerImg(name) {
    const im = document.createElement("img");
    im.className = "sticker"; im.alt = name.replace(/-\d+$/, "").replace(/-/g, " "); im.title = im.alt; im.draggable = false; im.loading = "lazy";
    im.src = RC.picUrl(name);
    return im;
  }
  // a searchable grid of the library; it only draws what you scroll to
  function picPanel(onPick) {
    const wrap = document.createElement("div"); wrap.className = "pic-panel";
    const search = document.createElement("input");
    search.type = "search"; search.placeholder = "search pictures"; search.autocomplete = "off"; search.setAttribute("aria-label", "Search pictures");
    const tabs = document.createElement("div"); tabs.className = "pic-tabs";
    const grid = document.createElement("div"); grid.className = "pic-grid";
    wrap.append(search, tabs, grid);
    let cat = -1, items = [], shown = 0;
    function more() {
      const frag = document.createDocumentFragment();
      for (const [n] of items.slice(shown, shown + 96)) {
        const b = document.createElement("button");
        b.type = "button"; b.className = "pic"; b.dataset.n = n; b.title = n.replace(/-\d+$/, "").replace(/-/g, " ");
        const im = document.createElement("img"); im.alt = b.title; im.loading = "lazy"; im.draggable = false; im.src = RC.picUrl(n);
        b.appendChild(im);
        frag.appendChild(b);
      }
      shown += 96;
      grid.appendChild(frag);
    }
    // "all" deals the photos out one subject at a time so the first screen is a mix
    let mix = null;
    function mixed() {
      if (mix) return mix;
      const by = new Map();
      for (const e of PICS.list) { const k = e[0].replace(/-\d+$/, ""); if (!by.has(k)) by.set(k, []); by.get(k).push(e); }
      mix = [];
      for (let i = 0, more = true; more; i++) { more = false; for (const l of by.values()) if (l[i]) { mix.push(l[i]); more = true; } }
      return mix;
    }
    function build() {
      const words = search.value.toLowerCase().trim().split(/[\s-]+/).filter(Boolean);
      items = PICS.list.filter(([n, c, k]) => (words.length || cat < 0 || c === cat) && words.every((w) => k.includes(w) || PICS.cats[c].startsWith(w)));
      // what the photo is of comes before photos that merely contain it
      if (words.length) items.sort((a, b) => (b[2].startsWith(words[0]) - a[2].startsWith(words[0])));
      else if (cat < 0) items = mixed();
      grid.textContent = ""; shown = 0; grid.scrollTop = 0;
      if (!items.length) { const e = document.createElement("div"); e.className = "pic-empty"; e.textContent = "nothing matches that"; grid.appendChild(e); }
      else more();
      for (const t of tabs.children) t.classList.toggle("active", Number(t.dataset.c) === cat && !words.length);
    }
    ["all", ...PICS.cats].forEach((name, i) => {
      const t = document.createElement("button");
      t.type = "button"; t.className = "pic-tab"; t.dataset.c = i - 1; t.textContent = name;
      t.addEventListener("click", () => { cat = i - 1; search.value = ""; build(); });
      tabs.appendChild(t);
    });
    search.addEventListener("input", build);
    search.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); const f = grid.querySelector(".pic"); if (f) f.click(); } });
    grid.addEventListener("scroll", () => { if (shown < items.length && grid.scrollTop + grid.clientHeight > grid.scrollHeight - 200) more(); });
    grid.addEventListener("click", (e) => { const b = e.target.closest(".pic"); if (b) onPick(b.dataset.n); });
    wrap.reset = () => { cat = -1; search.value = ""; build(); };
    wrap.search = search;
    return wrap;
  }
  // stickers: the same pictures, sent large in chat
  const stickerPop = document.createElement("div");
  stickerPop.className = "sticker-pop"; stickerPop.hidden = true;
  document.body.appendChild(stickerPop);
  let stickerPanel = null;
  function closeStickers() { stickerPop.hidden = true; }
  function sendSticker(name) {
    closeStickers();
    if (!me) return openTuneIn();
    const v = `[sticker:${name}]`;
    const rid = replyTo ? replyTo.id : undefined;
    if (isPrivate) { if (e2ee) sealText(v).then((enc) => send({ t: "chat", enc, replyTo: rid })); }
    else send({ t: "chat", text: v, replyTo: rid });
    cancelReply();
  }
  $("sticker-btn").addEventListener("click", (e) => {
    e.stopPropagation();
    if (!stickerPop.hidden) return closeStickers();
    if (!stickerPanel) { stickerPanel = picPanel(sendSticker); stickerPop.appendChild(stickerPanel); }
    stickerPanel.reset();
    closePicker();
    stickerPop.hidden = false;
    const r = e.currentTarget.getBoundingClientRect(), w = stickerPop.offsetWidth, h = stickerPop.offsetHeight;
    stickerPop.style.left = Math.max(8, Math.min(r.left, innerWidth - w - 8)) + "px";
    stickerPop.style.top = Math.max(8, r.top - h - 8) + "px";
    if (matchMedia("(hover: hover)").matches) stickerPanel.search.focus();
  });
  stickerPop.addEventListener("click", (e) => e.stopPropagation());
  document.addEventListener("click", closeStickers);
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeStickers(); });

  // ---------- pictures lean away from the pointer ----------
  let tiltEl = null;
  function untilt() { if (!tiltEl) return; tiltEl.classList.remove("tilting"); tiltEl.style.removeProperty("--rx"); tiltEl.style.removeProperty("--ry"); tiltEl.style.removeProperty("--tx"); tiltEl.style.removeProperty("--ty"); tiltEl = null; }
  if (matchMedia("(hover: hover)").matches && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
    document.addEventListener("pointermove", (e) => {
      const p = e.target.closest && e.target.closest(".person .pfp");
      if (p !== tiltEl) untilt();
      if (!p) return;
      tiltEl = p;
      const r = p.getBoundingClientRect();
      const dx = Math.max(-1, Math.min(1, (e.clientX - (r.left + r.width / 2)) / (r.width / 2)));
      const dy = Math.max(-1, Math.min(1, (e.clientY - (r.top + r.height / 2)) / (r.height / 2)));
      p.classList.add("tilting");
      // the side under the pointer sinks back and the picture slides a touch the other way
      p.style.setProperty("--ry", (dx * 20).toFixed(1) + "deg");
      p.style.setProperty("--rx", (-dy * 20).toFixed(1) + "deg");
      p.style.setProperty("--tx", (-dx * 3).toFixed(1) + "px");
      p.style.setProperty("--ty", (-dy * 3).toFixed(1) + "px");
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
    txt.before(avatar(pin.name, "chat-pfp pin-pfp", pu ? pu.pic : pin.pic));
    const who = document.createElement("div");
    who.className = "pin-who";
    const b = document.createElement("b"); b.textContent = pin.name; who.appendChild(b);
    const f = flagEl(pin.flag); if (f) who.appendChild(f);
    const tag = document.createElement("span"); tag.className = "pin-tag"; tag.append(icon("pin", 11), document.createTextNode(" pinned"));
    who.appendChild(tag);
    txt.appendChild(who);
    const span = document.createElement("div");
    span.className = "pin-body";
    if (pin.enc && !pin.text) span.textContent = e2ee ? "…" : "encrypted message";
    else if (stickerOf(pin.text)) { const im = stickerImg(stickerOf(pin.text)); im.classList.add("small"); span.appendChild(im); }
    else renderRich(span, withEmoji(pin.text || ""));
    txt.appendChild(span);
    $("pin-x").hidden = !(amHost || amMod);
  }
  async function setPin(p) {
    pin = p;
    pinOpen = false;
    if (pin && pin.enc && e2ee) {
      try {
        const d = unb64u(pin.enc);
        pin.text = new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: d.slice(0, 12) }, e2ee.chatKey, d.slice(12)));
      } catch { pin.text = "(couldn't decrypt this message)"; }
    }
    queueChatRender();
  }
  $("pin-bar").addEventListener("click", () => { pinOpen = !pinOpen; renderPin(); });
  $("pin-x").addEventListener("click", (e) => { e.stopPropagation(); send({ t: "pin", id: null }); });

  // ---------- emoji picker ----------
  let pickCb = null;
  function buildPicker(q) {
    const grid = $("emoji-grid");
    grid.textContent = "";
    const ql = q.trim().toLowerCase().replace(/:/g, "");
    let lastCat = -1, shown = 0;
    for (const [em, names, words, cat] of EMO.list) {
      if (ql ? !names.includes(ql) && !words.includes(ql) : cat < 0) continue;
      if (ql && cat < 0 && !names.includes(ql)) continue;
      if (!ql && cat !== lastCat) {
        lastCat = cat;
        const h = document.createElement("div");
        h.className = "emoji-cat";
        h.textContent = EMO.cats[cat];
        grid.appendChild(h);
      }
      const b = document.createElement("button");
      b.type = "button";
      b.className = "emo";
      b.appendChild(RC.emojiImg(em));
      b.title = ":" + names.split(" ")[0] + ":";
      b.dataset.e = em;
      grid.appendChild(b);
      if (++shown >= (ql ? 240 : 2000)) break;
    }
    if (!shown) { const n = document.createElement("div"); n.className = "emoji-cat"; n.textContent = "nothing matches"; grid.appendChild(n); }
  }
  function openPicker(anchor, cb) {
    const pop = $("emoji-pop");
    pickCb = cb;
    $("emoji-search").value = "";
    buildPicker("");
    pop.hidden = false;
    document.body.classList.add("emoji-open");
    const r = anchor.getBoundingClientRect(), w = pop.offsetWidth, h = pop.offsetHeight;
    pop.style.left = Math.max(8, Math.min(r.right - w, innerWidth - w - 8)) + "px";
    pop.style.top = (r.top - h - 8 > 8 ? r.top - h - 8 : Math.min(r.bottom + 8, innerHeight - h - 8)) + "px";
    if (matchMedia("(hover: hover)").matches) $("emoji-search").focus();
  }
  function closePicker() { $("emoji-pop").hidden = true; document.body.classList.remove("emoji-open"); pickCb = null; }
  $("emoji-grid").addEventListener("click", (e) => {
    const b = e.target.closest("button.emo");
    if (!b || !pickCb) return;
    const cb = pickCb;
    const keep = cb.keepOpen;
    cb(b.dataset.e);
    if (!keep) closePicker();
  });
  $("emoji-search").addEventListener("input", (e) => buildPicker(e.target.value));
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
    };
    cb.keepOpen = true;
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
    for (const el of document.querySelectorAll("#stage .pfp, #audience .pfp, .controls .btn.dock .ico")) {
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
      // tuning in: a slow, warm chord that opens gently
      case "tunein": tone(130.81, 0, 2.4, 0.75, 0.4); tone(196, 0.22, 2.3, 0.65, 0.4); tone(261.63, 0.44, 2.3, 0.6, 0.35); tone(329.63, 0.7, 2.6, 0.45, 0.35); break;
    }
  }

  function playPing() {
    const now = Date.now();
    if (now - lastPingSound < 6000 || !audioCtx) return;
    lastPingSound = now;
    const t0 = audioCtx.currentTime + 0.01;
    const out = audioCtx.createGain();
    out.gain.value = 0.16;
    out.connect(audioCtx.destination);
    [[659.25, 0], [987.77, 0.09]].forEach(([freq, delay]) => {
      const o = audioCtx.createOscillator();
      const g = audioCtx.createGain();
      o.type = "sine";
      o.frequency.value = freq;
      g.gain.setValueAtTime(0.0001, t0 + delay);
      g.gain.exponentialRampToValueAtTime(1, t0 + delay + 0.025);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + delay + 2.4);
      o.connect(g);
      g.connect(out);
      o.start(t0 + delay);
      o.stop(t0 + delay + 2.5);
    });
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
      run: (v) => send({ t: "poll", q: v.q, a: v.a || "yes", b: v.b || "no" }) },
    { name: "endpoll", staff: true, desc: "close the poll and post the result", run: () => send({ t: "poll", end: true }) },
    { name: "timer", staff: true, desc: "start a countdown everyone can see",
      args: [{ key: "min", ph: "minutes", max: 6, req: true, num: true }],
      run: (v) => { const n = parseFloat(String(v.min).replace(",", ".")); if (!(n > 0)) return localNote("give the timer a number of minutes, like /timer 5"); send({ t: "timer", op: "start", min: n }); } },
    { name: "pausetimer", staff: true, desc: "pause the countdown", run: () => send({ t: "timer", op: "pause" }) },
    { name: "resumetimer", staff: true, desc: "carry on from where it paused", run: () => send({ t: "timer", op: "resume" }) },
    { name: "cleartimer", staff: true, desc: "remove the timer", run: () => send({ t: "timer", op: "clear" }) },
    { name: "cmds", desc: "list the commands (only you see it)", run: () => { chat.push({ id: "sys" + Math.random(), sys: true, only: true, cmds: true, text: "", at: Date.now() }); queueChatRender(); } },
  ];
  const cmdsForMe = () => CMDS.filter((c) => !c.staff || isStaff());
  function localNote(text) { chat.push({ id: "sys" + Math.random(), sys: true, only: true, text, at: Date.now() }); queueChatRender(); }

  function tokenBefore() {
    const inp = $("chat-input");
    const before = inp.value.slice(0, inp.selectionStart);
    let m;
    if ((m = before.match(/^\/([a-z]*)$/i))) return { kind: "cmd", q: m[1].toLowerCase(), len: m[0].length };
    if ((m = before.match(/(?:^|\s):([a-z0-9_+-]{2,30})$/i))) return { kind: "emoji", q: m[1].toLowerCase(), len: m[1].length + 1 };
    if ((m = before.match(/@([^@]{0,24})$/))) return { kind: "mention", q: m[1].toLowerCase(), len: m[0].length };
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
      } else {
        sugItems = users.filter((u) => u.id !== me && u.name.toLowerCase().startsWith(q)).slice(0, 6);
        if ("host".startsWith(q) && users.some((u) => u.host && u.id !== me)) sugItems.push({ id: "host", name: "host" });
      }
    }
    if (!sugItems.length) { suggest.hidden = true; return; }
    sugIdx = Math.min(sugIdx, sugItems.length - 1);
    suggest.textContent = "";
    suggest.dataset.kind = sugTok.kind;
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
        b.append(RC.emojiImg(it.em), document.createTextNode(` :${it.name}:`));
      } else {
        b.appendChild(document.createTextNode(it.name));
        if (it.id !== "host") { const f = flagEl(it.flag); if (f) b.appendChild(f); }
      }
      b.addEventListener("mousedown", (e) => { e.preventDefault(); pickSuggest(i); });
      suggest.appendChild(b);
    });
    suggest.hidden = false;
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
  }
  // ---------- who is typing: their pictures bunched up, like a little crowd ----------
  const typing = new Map();
  let typingSent = 0;
  function onTyping(id) { typing.set(id, Date.now() + 5000); paintTyping(); }
  function paintTyping() {
    const now = Date.now();
    for (const [id, until] of typing) if (until < now) typing.delete(id);
    const who = [...typing.keys()].map((id) => users.find((u) => u.id === id)).filter(Boolean);
    const el = $("typing");
    el.hidden = !who.length;
    const key = who.map((u) => u.id + u.name + (u.pic || "")).join();
    if (el.dataset.k === key) return;
    el.dataset.k = key;
    el.textContent = "";
    if (!who.length) return;
    const pf = document.createElement("span"); pf.className = "typing-pfps";
    for (const u of who.slice(0, 4)) pf.appendChild(avatar(u.name, "typing-pfp", u.pic));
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
    if (!me) return;
    // you see yourself in the row too, for as long as there is something in the box
    if (!v.trim() || v.startsWith("/")) { if (typing.delete(me)) paintTyping(); return; }
    typing.set(me, Date.now() + 4000); paintTyping();
    if (Date.now() - typingSent < 2500) return;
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
    $("chat-input").focus();
  }
  function cancelReply() {
    replyTo = null;
    $("reply-bar").hidden = true;
  }
  $("reply-cancel").addEventListener("click", cancelReply);
  $("chat-input").addEventListener("keydown", (e) => { if (e.key === "Escape") cancelReply(); });

  $("chat-form").addEventListener("submit", (e) => {
    e.preventDefault();
    if (!me) return openTuneIn();
    if (cmdOn) return submitCmd();
    const v = $("chat-input").value.trim();
    if (!v) return;
    const done = () => { $("chat-input").value = ""; growInput(); paintCount(); suggest.hidden = true; };
    if (v.startsWith("/")) { done(); return runTyped(v); }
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
      const n = document.createElement("span"); n.className = "desc-n";
      const paint = () => { n.textContent = `${ta.value.length} / ${DESC_MAX}`; };
      ta.addEventListener("input", paint); paint();
      const row = document.createElement("div"); row.className = "desc-row";
      const save = document.createElement("button"); save.type = "button"; save.className = "btn slim primary"; save.textContent = "save";
      const cancel = document.createElement("button"); cancel.type = "button"; cancel.className = "btn slim ghost"; cancel.textContent = "cancel";
      const finish = () => { descEdit = false; renderDesc(); };
      save.addEventListener("click", () => { send({ t: "host", action: "settings", desc: ta.value }); finish(); });
      cancel.addEventListener("click", finish);
      ta.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); save.click(); } else if (e.key === "Escape") finish(); });
      row.append(n, cancel, save);
      card.append(ta, row);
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
  function setPoll(p) { poll = p || null; renderPoll(); }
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
    if (selfMuted || !pubSender) uiSound(selfMuted ? "mute" : "unmute");
    send({ t: "selfMute", muted: selfMuted });
    render();
    if (selfMuted) {
      // nothing is sent from this instant; the device itself is let go a moment
      // later, because closing it mid-sound makes the speakers hiccup
      if (pubSender) pubSender.replaceTrack(null).catch(() => {});
      meters.delete(me);
      setTimeout(() => { if (selfMuted) releaseMic(); }, 1800);
      return;
    }
    if (!pubSender) return;
    try {
      micCap = await getMic();
      if (selfMuted || !pubSender) { releaseMic(); return; }
      const track = micCap.stream.getAudioTracks()[0];
      try { track.contentHint = "speech"; } catch {}
      await pubSender.replaceTrack(track);
      watchLevel(me, micCap.stream);
      uiSound("unmute");
    } catch (err) {
      toast("Couldn't turn your mic back on: " + err.message);
      selfMuted = true;
      send({ t: "selfMute", muted: true });
      render();
    }
  });

  // ---------- profile: the display name lives in this browser ----------
  let profPic = "", profPanel = null, profZ = 100, profX = 50, profY = 50;
  // the chosen photo plus how far it is zoomed and where it is centred
  const profValue = () => (profPic && profZ > 100 ? `${profPic}-z${profZ}x${profX}y${profY}` : profPic);
  function paintProfPic() {
    const box = $("profile-pic");
    box.textContent = "";
    box.appendChild(avatar($("profile-name").value || localStorage.getItem("rc_name") || "?", "prof-pfp", profValue()));
    $("profile-nopic").hidden = !profPic;
    $("profile-zoom-row").hidden = !profPic;
    $("profile-zoom").value = profZ;
    box.classList.toggle("can-move", !!profPic && profZ > 100);
  }
  $("profile-nopic").addEventListener("click", () => { profPic = ""; paintProfPic(); });
  $("profile-zoom").addEventListener("input", (e) => { profZ = Math.round(Number(e.target.value) / 5) * 5; paintProfPic(); });
  // drag the preview to choose which part of the photo stays in the circle
  let profDrag = null;
  $("profile-pic").addEventListener("pointerdown", (e) => {
    if (!profPic || profZ <= 100) return;
    profDrag = { x: e.clientX, y: e.clientY, px: profX, py: profY };
    e.currentTarget.setPointerCapture(e.pointerId);
    e.preventDefault();
  });
  $("profile-pic").addEventListener("pointermove", (e) => {
    if (!profDrag) return;
    const size = e.currentTarget.offsetWidth, k = 100 / (size * (profZ / 100 - 1));
    profX = Math.round(Math.max(0, Math.min(100, profDrag.px - (e.clientX - profDrag.x) * k)));
    profY = Math.round(Math.max(0, Math.min(100, profDrag.py - (e.clientY - profDrag.y) * k)));
    const im = e.currentTarget.querySelector(".pfp-pic");
    if (im) im.style.transformOrigin = `${profX}% ${profY}%`;
  });
  for (const ev of ["pointerup", "pointercancel"]) $("profile-pic").addEventListener(ev, () => { profDrag = null; });
  $("profile-pic").addEventListener("wheel", (e) => {
    if (!profPic) return;
    e.preventDefault();
    profZ = Math.max(100, Math.min(300, profZ + (e.deltaY < 0 ? 10 : -10)));
    paintProfPic();
  }, { passive: false });
  // names are letters and numbers only, so anything else never lands in the box
  for (const id of ["name", "profile-name"]) $(id).addEventListener("input", (e) => { const v = e.target.value.replace(/[^A-Za-z0-9]/g, ""); if (v !== e.target.value) e.target.value = v; });
  $("profile-name").addEventListener("input", paintProfPic);
  function openProfile() {
    const pp = RC.picParts(localStorage.getItem("rc_pic") || "");
    profPic = pp.id; profZ = Math.round(pp.z * 100); profX = pp.x; profY = pp.y;
    if (!profPanel) { profPanel = picPanel((n) => { profPic = n; profZ = 100; profX = 50; profY = 50; paintProfPic(); }); $("profile-pics").appendChild(profPanel); }
    profPanel.reset();
    $("profile-error").hidden = true;
    $("profile-name").value = localStorage.getItem("rc_name") || "";
    paintProfPic();
    $("profile-dialog").showModal();
  }
  $("profile-form").addEventListener("submit", (e) => {
    if (e.submitter && e.submitter.value === "cancel") return;
    e.preventDefault();
    const name = $("profile-name").value.trim();
    const pv = profValue();
    if (pv !== (localStorage.getItem("rc_pic") || "")) {
      if (pv) localStorage.setItem("rc_pic", pv); else localStorage.removeItem("rc_pic");
      send({ t: "setPic", pic: pv });
    }
    if (name && name === localStorage.getItem("rc_name")) return $("profile-dialog").close();
    if (name) send({ t: "rename", name });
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
    $("mini-name").textContent = nowTitle ? `\u201c${nowTitle}\u201d` : "";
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
    const n = users.length;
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
      el.style.boxShadow = `0 0 0 ${(1 + L * 2).toFixed(1)}px rgba(200,29,37,${(0.25 + L * 0.75).toFixed(2)}), 0 0 ${(L * 16).toFixed(0)}px rgba(200,29,37,${(L * 0.6).toFixed(2)})`;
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
    cap.onVad = (on) => setTalking(on);
    cap.onMeter = (m) => { if (soundOpen) paintMeter(m); };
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

  let lastTalkPing = 0;
  function setTalking(on) {
    talking = on;
    if (on) heardAt = openAt = Date.now();
    clearInterval(talkTimer);
    if (oneVoice) {
      send({ t: "vad", on });
      // keep-alive while a long sentence runs
      if (on) talkTimer = setInterval(() => { if (talking && oneVoice) send({ t: "vad", on: true }); }, 10000);
    }
    // a light "someone is talking here" ping, for the directory's buzzing order
    if (on && Date.now() - lastTalkPing > 10000) { lastTalkPing = Date.now(); send({ t: "talk" }); }
    renderGap();
  }

  function closeCap() {
    if (micCap) micCap.stop();
    micCap = null;
    if (talking) setTalking(false);
  }

  function releaseMic() {
    if (pubSender) pubSender.replaceTrack(null).catch(() => {});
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
  // DTX (near-zero traffic in silence) and a 64 kbps target.
  function tuneOpus(sdp) {
    const m = sdp.match(/a=rtpmap:(\d+) opus\/48000/i);
    if (!m) return sdp;
    const pt = m[1];
    const want = { minptime: 10, useinbandfec: 1, usedtx: 1, stereo: 0, "sprop-stereo": 0, maxplaybackrate: 48000, "sprop-maxcapturerate": 48000, maxaveragebitrate: AUDIO_KBPS * 1000, cbr: 0 };
    return sdp.replace(new RegExp(`a=fmtp:${pt} ([^\\r\\n]*)`), (line, params) => {
      const kv = {};
      params.split(";").forEach((p) => { const [k, v] = p.trim().split("="); if (k) kv[k] = v; });
      Object.assign(kv, want);
      return `a=fmtp:${pt} ` + Object.entries(kv).map(([k, v]) => `${k}=${v}`).join(";");
    });
  }

  async function startPublishing() {
    if (publishing) return;
    const mine = myUser();
    if (mine && mine.hostMuted) return;
    publishing = true;
    try {
      let track = "audio";
      if (!selfMuted) {
        micCap = await getMic();
        if (!publishing) { closeCap(); return; }
        track = micCap.stream.getAudioTracks()[0];
        try { track.contentHint = "speech"; } catch {}
        watchLevel(me, micCap.stream);
      }
      if (isPrivate) await setupE2ee();
      pubPC = new RTCPeerConnection(pcConfig());
      const tr = pubPC.addTransceiver(track, {
        direction: "sendonly",
        sendEncodings: [{ maxBitrate: AUDIO_KBPS * 1000, priority: "high", networkPriority: "high" }],
      });
      pubSender = tr.sender;
      protect(tr.sender, "enc");
      if (selfMuted) releaseMic();
      await pubPC.setLocalDescription(await pubPC.createOffer());
      const res = await rtc("push", { sdp: { type: "offer", sdp: pubPC.localDescription.sdp }, mid: tr.mid });
      if (!pubPC) return;
      await pubPC.setRemoteDescription({ type: "answer", sdp: tuneOpus(res.sdp.sdp) });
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

  function ensureSub() {
    if (subReady) return subReady;
    subPC = new RTCPeerConnection(pcConfig());
    subPC.ontrack = (ev) => {
      try { protect(ev.receiver, "dec"); } catch (e) { console.warn("decrypt setup failed", e); return; }
      const name = midToTrack.get(ev.transceiver.mid);
      const p = name && pulled.get(name);
      if (!p) return;
      try { ev.receiver.playoutDelayHint = 0.05; } catch {}
      const stream = new MediaStream([ev.track]);
      p.stream = stream;
      p.audio.srcObject = stream;
      p.audio.play().catch(() => { $("sound-btn").hidden = false; });
      applyVolume(p);
      watchLevel(p.speaker, stream);
    };
    subPC.onconnectionstatechange = () => {
      if (subPC && subPC.connectionState === "failed") { resetSub(); syncSubscriptions(); }
    };
    subReady = rtc("subSession", {});
    return subReady;
  }

  let syncRetry = 0;
  function syncSubscriptions() {
    if (!me) return;
    subChain = subChain.then(doSync).then(
      () => { syncRetry = 0; },
      (e) => {
        console.warn("sync failed, retrying", e);
        resetSub();
        if (syncRetry++ < 5) setTimeout(syncSubscriptions, 1000 * syncRetry);
      }
    );
  }

  async function doSync() {
    if (!me) return;
    const live = users.filter((u) => u.stage && u.track && u.id !== me);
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

  function fxOn() {
    const s = RCVoice.settings;
    const mine = myUser();
    return (s.clarity || s.night) && (!(mine && mine.stage) || s.headphones);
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
  function setVolume(uid, v) {
    vols.set(uid, v);
    for (const p of pulled.values()) if (p.speaker === uid) applyVolume(p);
  }

  function teardownMedia() {
    if (leaving) stopBackground();
    stopPublishing();
    resetSub();
    subChain = Promise.resolve();
    meters.clear();
  }

  // ---------- sound panel ----------
  // Always one tap away at the top: switches for your own voice, for how you
  // hear others, a mic check, and (hosts) one voice at a time.
  let soundOpen = false;
  const MINE = [
    ["ns", "noise removal", "fans, keyboards and street noise are removed on your device"],
    ["level", "auto level", "quiet or loud, everyone lands at the same volume"],
    ["polish", "voice polish", "smooths tone, harsh s sounds and sudden peaks"],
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
    row.addEventListener("click", (e) => { e.stopPropagation(); fn(row.getAttribute("aria-checked") !== "true"); });
    return row;
  }

  function renderSound() {
    if (!soundOpen) return;
    const body = $("sound-body");
    const keep = $("mic-check");
    body.textContent = "";
    const sec = (title) => { const h = document.createElement("div"); h.className = "sound-sec"; h.textContent = title; body.appendChild(h); };
    const S = RCVoice.settings;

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
    if (!RCVoice.policy.anon) {
      const off = switchRow("anonymous voice", "the host turned voice changers off in this channel", false, () => toast("voice changers are off in this channel"));
      off.classList.add("locked");
      body.appendChild(off);
    } else body.appendChild(switchRow("anonymous voice", "changes your pitch and the shape of your voice on your device, with a new random voice each visit. a disguise, not a guarantee: your accent and wording still sound like you", !!S.anon, (v) => { RCVoice.set("anon", v); renderSound(); }));
    if (S.anon && RCVoice.policy.anon) {
      const nb = document.createElement("button");
      nb.type = "button";
      nb.className = "btn slim ghost new-voice";
      nb.textContent = "new voice";
      nb.addEventListener("click", (e) => { e.stopPropagation(); RCVoice.roll(); toast("new voice set. try the mic check"); });
      body.appendChild(nb);
    }
    body.appendChild(keep);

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

  // ---------- channel settings (host and co-hosts) ----------
  let channelOpen = false;
  function renderChannel() {
    if (!channelOpen) return;
    const body = $("channel-body");
    const typing = document.activeElement && document.activeElement.id === "set-title";
    if (typing) return;
    body.textContent = "";
    const set = (patch) => send({ t: "host", action: "settings", ...patch });
    const field = (label, el) => { const l = document.createElement("label"); l.className = "set-field"; const sp = document.createElement("span"); sp.textContent = label; l.append(sp, el); body.appendChild(l); };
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
    const theme = document.createElement("select");
    for (const [v, t] of [["", "classic"], ["table", "meeting table"]]) { const o = document.createElement("option"); o.value = v; o.textContent = t; theme.appendChild(o); }
    theme.value = settings.theme || "";
    theme.addEventListener("change", () => set({ theme: theme.value }));
    field("theme", theme);
    body.appendChild(switchRow("one voice at a time", "when people talk over each other, the first voice stays clear and the rest are turned down until there's a gap. hosts are never turned down", settings.oneVoice, (v) => set({ oneVoice: v })));
    body.appendChild(switchRow("voice changers", "let speakers use anonymous voice. off means everyone speaks in their own voice", settings.allowChangers, (v) => set({ allowChangers: v })));
    if (amOwner) {
      const end = document.createElement("button");
      end.type = "button";
      end.className = "btn danger end-channel";
      end.append(icon("power", 16), document.createTextNode(" end channel"));
      end.addEventListener("click", (e) => { e.stopPropagation(); if (confirmInline("end the channel for everyone?", "end channel")) send({ t: "host", action: "end" }); });
      body.appendChild(end);
    }
  }
  function openChannel(open) {
    channelOpen = open && amHost;
    $("channel-panel").hidden = !channelOpen;
    document.body.classList.toggle("sound-open", channelOpen || soundOpen);
    $("channel-btn").classList.toggle("on", channelOpen);
    if (channelOpen) renderChannel();
  }
  $("channel-btn").addEventListener("click", (e) => { e.stopPropagation(); closeMenu(); setChat(false); openSound(false); openChannel(!channelOpen); });
  $("channel-close").addEventListener("click", () => openChannel(false));
  $("channel-panel").addEventListener("click", (e) => e.stopPropagation());
  document.addEventListener("click", () => { if (channelOpen) openChannel(false); });

  function openSound(open) {
    soundOpen = open;
    $("sound-panel").hidden = !open;
    document.body.classList.toggle("sound-open", open || channelOpen);
    $("voice-btn").classList.toggle("on", open);
    if (open) renderSound();
  }
  $("voice-btn").addEventListener("click", (e) => { e.stopPropagation(); closeMenu(); setChat(false); openChannel(false); openSound(!soundOpen); });
  $("sound-close").addEventListener("click", () => openSound(false));
  $("sound-panel").addEventListener("click", (e) => e.stopPropagation());
  document.addEventListener("click", () => { if (soundOpen) openSound(false); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") { openSound(false); setChat(false); } });

  // mic check: five seconds, then hear the plain mic against the radiochan voice
  let checkAudio = null;
  let checkBusy = false;
  function checkPlay(url, btn) {
    if (checkAudio) { checkAudio.pause(); checkAudio = null; }
    for (const b of $("mic-check").querySelectorAll(".btn")) b.classList.remove("on");
    checkAudio = new Audio(url);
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
  function drawWave(levels) {
    const cv = $("room-wave");
    if (!cv) return;
    const W = cv.clientWidth, H = cv.clientHeight;
    if (!W) return;
    if (cv.width !== W * DPR) { cv.width = W * DPR; cv.height = H * DPR; }
    const target = new Float32Array(WAVE_N);
    let loud = 0;
    for (const [uid, m] of meters) {
      const L = levels.get(uid) || 0;
      if (L <= 0.02 || !m.freq) continue;
      loud = Math.max(loud, L);
      m.an.getByteFrequencyData(m.freq);
      const half = (WAVE_N - 1) / 2;
      for (let i = 0; i < WAVE_N; i++) {
        const k = Math.abs(i - half) / half; // 0 in the middle, 1 at the edges
        const v = m.freq[2 + Math.floor(k * 36)] / 255;
        target[i] = Math.max(target[i], Math.min(1, v * v * (0.55 + 0.75 * L) * (1 - k * 0.35)));
      }
    }
    const ctx = cv.getContext("2d");
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    ctx.clearRect(0, 0, W, H);
    const step = W / WAVE_N, bw = Math.max(2, Math.min(3, step * 0.42));
    for (let i = 0; i < WAVE_N; i++) {
      waveH[i] += (target[i] - waveH[i]) * (target[i] > waveH[i] ? 0.5 : 0.14);
      const h = Math.max(bw, waveH[i] * H);
      const x = i * step + (step - bw) / 2, y = (H - h) / 2;
      ctx.fillStyle = waveH[i] > 0.03 ? `hsl(${142 - waveH[i] * 8} 70% ${44 + waveH[i] * 20}%)` : "rgba(255,255,255,.16)";
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(x, y, bw, h, bw / 2); else ctx.rect(x, y, bw, h);
      ctx.fill();
    }
  }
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

    // speaking ring: soft green, brighter the louder the voice
    const hue = 142 - L * 6;
    const light = 40 + L * 18;
    ctx.beginPath();
    ctx.arc(c, c, r + 1.5, 0, Math.PI * 2);
    ctx.strokeStyle = `hsl(${hue % 360} 80% ${light}%)`;
    ctx.lineWidth = 2 + L * 1.5;
    ctx.shadowColor = `hsl(${hue % 360} 90% ${light}% / ${0.6 + L * 0.3})`;
    ctx.shadowBlur = 6 + L * 18;
    ctx.stroke();
    ctx.shadowBlur = 0;
  }

  function vizLoop(t) {
    const levels = new Map();
    for (const [uid, m] of meters) levels.set(uid, measure(uid, m));
    stepFocus(t, levels);
    if (!browsing) { drawWave(levels); if (settings.theme === "table") sceneStep(t, levels); }
    if (browsing) { stepMini(levels); requestAnimationFrame(vizLoop); return; }
    // in chat, a speaker's picture glows with their voice as it happens
    for (const el of document.querySelectorAll("#chat-log .chat-pfp[data-uid]")) {
      const L = levels.get(el.dataset.uid) || 0;
      if (L > 0.03) {
        el.style.boxShadow = `0 0 0 ${(1.5 + L * 1.5).toFixed(1)}px hsl(${142 - L * 6} 70% ${40 + L * 18}%), 0 0 ${(4 + L * 14).toFixed(0)}px hsl(140 80% 50% / ${(0.25 + L * 0.5).toFixed(2)})`;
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
