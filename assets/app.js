// radiochan client. Plain JS, no build step.
// Voice goes browser -> Cloudflare Realtime SFU -> browsers. The room server
// (a Cloudflare Worker) only handles room state, chat, moderation and signalling.
(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const ICE = [{ urls: "stun:stun.cloudflare.com:3478" }];
  const STAGE_MAX = 6;

  const params = new URLSearchParams(location.search);
  const ROOM = (location.pathname.match(/^\/room\/([a-z0-9-]{1,32})/) || [])[1] || "main";
  if ($("room-name")) $("room-name").textContent = ROOM;
  document.title = `radiochan · ${ROOM}`;
  let SERVER = (window.RADIOCHAN && window.RADIOCHAN.server) || "";
  // Local testing only: ?server=ws://localhost:8787
  const override = params.get("server");
  if (override && /^ws:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(override)) SERVER = override;

  const deviceId = (() => {
    let d = localStorage.getItem("rc_device");
    if (!d) {
      d = crypto.getRandomValues(new Uint32Array(4)).join("-");
      localStorage.setItem("rc_device", d);
    }
    return d;
  })();

  // ---------- state ----------
  let ws = null;
  let me = null; // my user id
  let amHost = false;
  let users = [];
  let hostOnline = false;
  let reports = [];
  let rtcSeq = 0;
  const pending = new Map();
  let leaving = false;
  let reconnectDelay = 1000;

  // publishing
  let pubPC = null;
  let micStream = null;
  let selfMuted = false;
  let publishing = false;
  let pubSender = null;

  // listening
  let subPC = null;
  let subReady = null;
  const pulled = new Map(); // trackName -> { mid, speaker, audio, stream }
  const midToTrack = new Map(); // mid -> trackName
  let subChain = Promise.resolve();
  let audioCtx = null;
  const meters = new Map(); // key (user id) -> analyser

  // ---------- join screen ----------
  $("name").value = localStorage.getItem("rc_name") || "";
  $("host-key").value = sessionStorage.getItem("rc_host") || "";
  if ($("host-key").value) $("host-box").open = true;

  $("join-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const name = $("name").value.trim();
    if (!name) return;
    if (!SERVER) return showJoinError("The room server isn't connected yet. Check back soon.");
    localStorage.setItem("rc_name", name);
    const hk = $("host-key").value.trim();
    if (hk) sessionStorage.setItem("rc_host", hk); else sessionStorage.removeItem("rc_host");
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    audioCtx.resume();
    connect();
  });

  function showJoinError(text) {
    $("join-error").textContent = text;
    $("join-error").hidden = false;
  }

  // ---------- websocket ----------
  function connect() {
    leaving = false;
    ws = new WebSocket(SERVER.replace(/\/$/, "") + "/ws?room=" + encodeURIComponent(ROOM));
    ws.onopen = () => {
      reconnectDelay = 1000;
      send({
        t: "join",
        name: localStorage.getItem("rc_name"),
        deviceId,
        hostKey: sessionStorage.getItem("rc_host") || undefined,
      });
    };
    ws.onmessage = (ev) => {
      let m;
      try { m = JSON.parse(ev.data); } catch { return; }
      handle(m);
    };
    ws.onclose = (ev) => {
      for (const [, p] of pending) p.reject(new Error("disconnected"));
      pending.clear();
      teardownMedia();
      if (leaving || ev.code === 4001 || ev.code === 4003) return;
      if (!me) {
        showJoinError(ev.code === 1006 ? "Couldn't reach the room. It may not exist, or try again in a moment." : "Couldn't reach the room. Try again in a moment.");
        return;
      }
      sysMsg("Connection lost, reconnecting…");
      setTimeout(connect, reconnectDelay);
      reconnectDelay = Math.min(reconnectDelay * 2, 15000);
    };
  }

  setInterval(() => { if (ws && ws.readyState === 1) ws.send('{"t":"ping"}'); }, 25000);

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

  function handle(m) {
    switch (m.t) {
      case "welcome":
        me = m.you;
        amHost = m.host;
        $("join").hidden = true;
        $("app").hidden = false;
        $("reports-btn").hidden = !amHost;
        $("chat-log").textContent = "";
        for (const c of m.chat || []) chatMsg(c);
        sysMsg(amHost ? "You joined as a host." : "You're in. Raise your hand to ask for a spot on stage.");
        setState(m);
        startListening();
        break;
      case "state":
        setState(m);
        break;
      case "chat":
        chatMsg(m.msg);
        break;
      case "rtc": {
        const p = pending.get(m.id);
        if (!p) return;
        pending.delete(m.id);
        m.ok ? p.resolve(m.data) : p.reject(new Error(m.error));
        break;
      }
      case "onStage":
        selfMuted = false;
        startPublishing();
        break;
      case "offStage":
        stopPublishing();
        break;
      case "hostMuted":
        if (m.muted) { stopPublishing(); toast("A host muted you."); }
        else { toast("A host unmuted you."); if (myUser() && myUser().stage) startPublishing(); }
        break;
      case "notice":
        toast(m.text);
        break;
      case "error":
        showJoinError(m.text);
        break;
      case "kicked":
        leaving = true;
        teardownMedia();
        $("app").hidden = true;
        $("join").hidden = false;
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

  function myUser() {
    return users.find((u) => u.id === me);
  }

  // ---------- room state & rendering ----------
  function setState(m) {
    users = m.users || [];
    hostOnline = !!m.hostOnline;
    render();
    if (subReady || users.some((u) => u.stage && u.track && u.id !== me)) syncSubscriptions();
  }

  function colorFor(s) {
    let h = 0;
    for (const ch of s) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    return `hsl(${h % 360} 55% 45%)`;
  }

  function avatar(u, small) {
    const a = document.createElement("div");
    a.className = "avatar";
    a.dataset.uid = u.id;
    a.style.setProperty("--c", colorFor(u.name));
    a.textContent = [...u.name][0] || "?";
    if (!small && (u.muted || u.hostMuted || !u.track)) {
      const mic = document.createElement("div");
      mic.className = "mic";
      mic.textContent = "🔇";
      mic.title = u.hostMuted ? "Muted by host" : u.track ? "Muted" : "Connecting mic…";
      a.appendChild(mic);
    }
    return a;
  }

  function render() {
    const stage = users.filter((u) => u.stage);
    const hands = users.filter((u) => !u.stage && u.hand);
    const rest = users.filter((u) => !u.stage && !u.hand);
    $("count").textContent = users.length;
    $("stage-count").textContent = `${stage.length}/${STAGE_MAX}`;

    const st = $("stage");
    st.textContent = "";
    for (let i = 0; i < STAGE_MAX; i++) {
      const u = stage[i];
      const seat = document.createElement("div");
      seat.className = "seat" + (u ? "" : " empty");
      if (u) {
        seat.appendChild(avatar(u));
        const n = document.createElement("div");
        n.className = "name";
        n.textContent = u.name + (u.id === me ? " (you)" : "");
        seat.appendChild(n);
        const b = document.createElement("div");
        b.className = "badges";
        if (u.host) { b.classList.add("host-tag"); b.textContent = "HOST"; }
        seat.appendChild(b);
        seat.addEventListener("click", (e) => openMenu(u, e));
      } else {
        const a = document.createElement("div");
        a.className = "avatar";
        seat.appendChild(a);
        const n = document.createElement("div");
        n.className = "name";
        n.textContent = "open";
        seat.appendChild(n);
      }
      st.appendChild(seat);
    }

    fillChips($("hands"), hands, "Nobody yet.");
    fillChips($("audience"), rest, "Just the stage for now.");
    paintSpeaking();

    // controls
    const mine = myUser();
    const onStage = !!(mine && mine.stage);
    $("hand-btn").hidden = onStage || amHost;
    $("hand-btn").textContent = mine && mine.hand ? "Lower hand" : "✋ Raise hand";
    $("hand-btn").classList.toggle("primary", !!(mine && mine.hand));
    $("stage-btn").hidden = onStage || (hostOnline && !amHost) || stage.length >= STAGE_MAX;
    $("mute-btn").hidden = !onStage;
    $("leave-stage-btn").hidden = !onStage;
    const hm = mine && mine.hostMuted;
    $("mute-btn").textContent = hm ? "Muted by host" : selfMuted ? "Unmute" : "Mute";
    $("mute-btn").disabled = !!hm;
    $("mute-btn").classList.toggle("on", selfMuted || !!hm);
  }

  function fillChips(el, list, emptyText) {
    el.textContent = "";
    if (!list.length) {
      const s = document.createElement("span");
      s.className = "empty-note";
      s.textContent = emptyText;
      el.appendChild(s);
      return;
    }
    for (const u of list) {
      const c = document.createElement("div");
      c.className = "chip" + (u.id === me ? " me" : "");
      c.appendChild(avatar(u, true));
      const n = document.createElement("span");
      n.className = "n";
      n.textContent = (u.hand ? "✋ " : "") + u.name + (u.id === me ? " (you)" : "");
      c.appendChild(n);
      if (u.host) {
        const h = document.createElement("span");
        h.className = "host-tag";
        h.textContent = "HOST";
        c.appendChild(h);
      }
      c.addEventListener("click", (e) => openMenu(u, e));
      el.appendChild(c);
    }
  }

  // ---------- user menu ----------
  function openMenu(u, ev) {
    ev.stopPropagation();
    const menu = $("menu");
    menu.textContent = "";
    const title = document.createElement("div");
    title.className = "title";
    title.textContent = u.name;
    menu.appendChild(title);
    const add = (label, fn, bad) => {
      const b = document.createElement("button");
      b.textContent = label;
      if (bad) b.className = "bad";
      b.addEventListener("click", () => { closeMenu(); fn(); });
      menu.appendChild(b);
    };
    const host = (action) => () => send({ t: "host", action, target: u.id });

    if (u.id === me) {
      add("That's you", () => {});
    } else {
      if (amHost && !u.host) {
        if (!u.stage) add("Invite to stage", host("invite"));
        if (!u.stage && u.hand) add("Lower their hand", host("lowerHand"));
        if (u.stage && !u.hostMuted) add("Mute", host("mute"));
        if (u.stage && u.hostMuted) add("Unmute", host("unmute"));
        if (u.stage) add("Move off stage", host("remove"));
        add("Kick from room", host("kick"), true);
        add("Ban for 7 days", () => {
          if (confirmInline(`Ban ${u.name} for 7 days?`)) host("ban")();
        }, true);
      }
      add("Report", () => openReport(u), true);
    }
    menu.hidden = false;
    const r = menu.getBoundingClientRect();
    menu.style.left = Math.min(ev.clientX, innerWidth - r.width - 8) + "px";
    menu.style.top = Math.min(ev.clientY, innerHeight - r.height - 8) + "px";
  }

  // A tiny non-blocking confirm: second click within 4s confirms.
  let armed = null;
  function confirmInline(text) {
    if (armed === text) { armed = null; return true; }
    armed = text;
    toast(text + " Tap Ban again to confirm.");
    setTimeout(() => { if (armed === text) armed = null; }, 4000);
    return false;
  }

  function closeMenu() { $("menu").hidden = true; }
  document.addEventListener("click", closeMenu);
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeMenu(); });

  let reportTarget = null;
  function openReport(u) {
    reportTarget = u;
    $("report-name").textContent = u.name;
    $("report-reason").value = "";
    $("report-dialog").showModal();
  }
  $("report-dialog").addEventListener("close", () => {
    if ($("report-dialog").returnValue === "send" && reportTarget) {
      send({ t: "report", target: reportTarget.id, reason: $("report-reason").value });
    }
    reportTarget = null;
  });

  function renderReports() {
    $("report-count").textContent = reports.length;
    const list = $("reports-list");
    list.textContent = "";
    if (!reports.length) {
      list.textContent = "No reports.";
      return;
    }
    for (const r of [...reports].reverse()) {
      const d = document.createElement("div");
      d.className = "report-item";
      const head = document.createElement("div");
      head.textContent = `${r.targetName}: ${r.reason || "(no reason given)"}`;
      const meta = document.createElement("div");
      meta.className = "meta";
      meta.textContent = `reported by ${r.by} · ${new Date(r.at).toLocaleString()}`;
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
        b.textContent = "Actions…";
        b.addEventListener("click", (e) => { $("reports-dialog").close(); openMenu(live, e); });
        d.appendChild(b);
      }
      list.appendChild(d);
    }
  }
  $("reports-btn").addEventListener("click", () => { renderReports(); $("reports-dialog").showModal(); });

  // ---------- chat ----------
  function chatMsg(c) {
    const log = $("chat-log");
    const stick = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
    const d = document.createElement("div");
    d.className = "msg";
    const who = document.createElement("span");
    who.className = "who";
    who.style.color = colorFor(c.name).replace("45%)", "68%)");
    who.textContent = c.name + (c.host ? " ★" : "");
    who.addEventListener("click", (e) => {
      const u = users.find((x) => x.id === c.from);
      if (u) openMenu(u, e);
    });
    const t = document.createElement("span");
    t.textContent = c.text;
    d.append(who, t);
    log.appendChild(d);
    while (log.children.length > 200) log.firstChild.remove();
    if (stick) log.scrollTop = log.scrollHeight;
  }

  function sysMsg(text) {
    const d = document.createElement("div");
    d.className = "msg sys";
    d.textContent = text;
    $("chat-log").appendChild(d);
    $("chat-log").scrollTop = $("chat-log").scrollHeight;
  }

  $("chat-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const v = $("chat-input").value.trim();
    if (!v) return;
    send({ t: "chat", text: v });
    $("chat-input").value = "";
  });

  // ---------- controls ----------
  $("hand-btn").addEventListener("click", () => {
    const mine = myUser();
    send({ t: "hand", up: !(mine && mine.hand) });
  });
  $("stage-btn").addEventListener("click", () => send({ t: "joinStage" }));
  $("leave-stage-btn").addEventListener("click", () => send({ t: "leaveStage" }));
  // Muting fully releases the microphone (the browser's mic indicator turns
  // off); unmuting asks for it again and swaps it into the same connection.
  $("mute-btn").addEventListener("click", async () => {
    selfMuted = !selfMuted;
    send({ t: "selfMute", muted: selfMuted });
    render();
    if (selfMuted) return releaseMic();
    if (!pubSender) return;
    try {
      micStream = await getMic();
      if (selfMuted || !pubSender) { releaseMic(); return; }
      await pubSender.replaceTrack(micStream.getAudioTracks()[0]);
      watchLevel(me, micStream);
    } catch (err) {
      toast("Couldn't turn your mic back on: " + err.message);
      selfMuted = true;
      send({ t: "selfMute", muted: true });
      render();
    }
  });

  function releaseMic() {
    if (pubSender) pubSender.replaceTrack(null).catch(() => {});
    if (micStream) micStream.getTracks().forEach((t) => t.stop());
    micStream = null;
    meters.delete(me);
  }

  function getMic() {
    return navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
  }
  $("leave-room").addEventListener("click", () => {
    leaving = true;
    if (ws) ws.close(1000, "bye");
    teardownMedia();
    me = null;
    $("app").hidden = true;
    $("join").hidden = false;
    $("join-error").hidden = true;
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
  async function startPublishing() {
    if (publishing) return;
    const mine = myUser();
    if (mine && mine.hostMuted) return;
    publishing = true;
    try {
      micStream = await getMic();
      if (!publishing) { micStream.getTracks().forEach((t) => t.stop()); micStream = null; return; }
      const track = micStream.getAudioTracks()[0];
      watchLevel(me, micStream);
      pubPC = new RTCPeerConnection({ iceServers: ICE, bundlePolicy: "max-bundle" });
      const tr = pubPC.addTransceiver(track, { direction: "sendonly" });
      pubSender = tr.sender;
      if (selfMuted) releaseMic();
      await pubPC.setLocalDescription(await pubPC.createOffer());
      const res = await rtc("push", { sdp: { type: "offer", sdp: pubPC.localDescription.sdp }, mid: tr.mid });
      if (!pubPC) return;
      await pubPC.setRemoteDescription({ type: "answer", sdp: tuneOpus(res.sdp.sdp) });
      // Speech-quality bitrate keeps voice traffic (and cost) low.
      try {
        const sp = tr.sender.getParameters();
        sp.encodings = sp.encodings && sp.encodings.length ? sp.encodings : [{}];
        sp.encodings[0].maxBitrate = 32000;
        await tr.sender.setParameters(sp);
      } catch (e) { console.warn("bitrate cap failed", e); }
    } catch (err) {
      console.warn("publish failed", err);
      const denied = err && (err.name === "NotAllowedError" || err.name === "NotFoundError");
      toast(denied ? "No microphone access, so you can't speak. Check your browser's mic permission." : "Couldn't start your mic: " + err.message);
      stopPublishing();
      if (denied) send({ t: "leaveStage" });
    }
  }

  // Ask the browser's Opus encoder to send almost nothing during silence (DTX)
  // and to target a speech bitrate.
  function tuneOpus(sdp) {
    const m = sdp.match(/a=rtpmap:(\d+) opus\/48000/i);
    if (!m) return sdp;
    const pt = m[1];
    return sdp.replace(new RegExp(`a=fmtp:${pt} ([^\r\n]*)`), (line, params) => {
      let p = params.replace(/;?\s*(usedtx|maxaveragebitrate)=[^;]*/g, "");
      p += ";usedtx=1;maxaveragebitrate=28000";
      return `a=fmtp:${pt} ${p.replace(/^;/, "")}`;
    });
  }

  function stopPublishing() {
    publishing = false;
    if (micStream) micStream.getTracks().forEach((t) => t.stop());
    micStream = null;
    if (pubPC) pubPC.close();
    pubPC = null;
    pubSender = null;
    meters.delete(me);
  }

  // ---------- listening ----------
  // Listener side. The SFU session is created lazily, right before the first
  // pull, because an SFU session with no connected PeerConnection expires.
  function startListening() {
    resetSub();
    syncSubscriptions();
  }

  function resetSub() {
    if (subPC) subPC.close();
    subPC = null;
    subReady = null;
    for (const p of pulled.values()) p.audio.remove();
    pulled.clear();
    midToTrack.clear();
  }

  function ensureSub() {
    if (subReady) return subReady;
    subPC = new RTCPeerConnection({ iceServers: ICE, bundlePolicy: "max-bundle" });
    subPC.ontrack = (ev) => {
      const name = midToTrack.get(ev.transceiver.mid);
      const p = name && pulled.get(name);
      if (!p) return;
      const stream = new MediaStream([ev.track]);
      p.stream = stream;
      p.audio.srcObject = stream;
      p.audio.play().catch(() => { $("sound-btn").hidden = false; });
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

    // drop tracks that ended
    for (const [name, p] of pulled) {
      if (!liveNames.has(name)) {
        p.audio.srcObject = null;
        p.audio.remove();
        pulled.delete(name);
        if (meters.get(p.speaker) && meters.get(p.speaker).stream === p.stream) meters.delete(p.speaker);
      }
    }

    // too many dead transceivers piling up: start a fresh session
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
      await subPC.setLocalDescription(answer);
      await rtc("renegotiate", { sdp: { type: "answer", sdp: subPC.localDescription.sdp } });
    }
  }

  function teardownMedia() {
    stopPublishing();
    resetSub();
    subChain = Promise.resolve();
    meters.clear();
  }

  // ---------- speaking indicator ----------
  function watchLevel(uid, stream) {
    if (!audioCtx) return;
    try {
      const src = audioCtx.createMediaStreamSource(stream);
      const an = audioCtx.createAnalyser();
      an.fftSize = 512;
      src.connect(an);
      meters.set(uid, { an, stream, buf: new Uint8Array(an.fftSize) });
    } catch (e) {
      console.warn("meter failed", e);
    }
  }

  const speaking = new Set();
  function paintSpeaking() {
    for (const el of document.querySelectorAll(".seat .avatar[data-uid]")) {
      el.classList.toggle("speaking", speaking.has(el.dataset.uid));
    }
  }
  setInterval(() => {
    speaking.clear();
    for (const [uid, m] of meters) {
      const u = users.find((x) => x.id === uid);
      if (!u || u.muted || u.hostMuted) continue;
      if (uid === me && selfMuted) continue;
      m.an.getByteTimeDomainData(m.buf);
      let sum = 0;
      for (const v of m.buf) sum += (v - 128) * (v - 128);
      if (Math.sqrt(sum / m.buf.length) > 4) speaking.add(uid);
    }
    paintSpeaking();
  }, 120);
})();
