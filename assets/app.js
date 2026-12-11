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
  const LINK = `${location.origin}/channel/${CODE}/`;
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
  let micStream = null;
  let selfMuted = false;
  let publishing = false;

  let subPC = null;
  let subReady = null;
  const pulled = new Map(); // trackName -> { mid, speaker, audio, stream }
  const midToTrack = new Map();
  let subChain = Promise.resolve();
  let audioCtx = null;
  const meters = new Map();

  // ---------- join form ----------
  $("name").value = localStorage.getItem("rc_name") || "";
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
    setTimeout(() => $("name").focus(), 30);
  }
  function closeTuneIn() {
    $("join-view").hidden = true;
    $("tunein-btn").hidden = !!me;
  }
  $("tunein-close").addEventListener("click", closeTuneIn);
  $("join-view").addEventListener("click", (e) => { if (e.target === $("join-view") && !$("join-btn").disabled) closeTuneIn(); });
  $("tunein-btn").addEventListener("click", openTuneIn);
  openTuneIn();

  $("join-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const name = $("name").value.trim();
    if (!name) return;
    localStorage.setItem("rc_name", name);
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    audioCtx.resume();
    wantJoin = true;
    $("join-error").hidden = true;
    if (ws && ws.readyState === 1) sendJoin(); else connect();
  });

  function sendJoin() {
    send({ t: "join", name: localStorage.getItem("rc_name"), deviceId, hostToken });
  }

  function showJoinError(text) {
    $("join-error").textContent = text;
    $("join-error").hidden = false;
  }

  // ---------- websocket ----------
  function connect() {
    if (!RC.WS) return showJoinError("The room server isn't connected yet. Check back soon.");
    leaving = false;
    let opened = false;
    ws = new WebSocket(RC.WS + "/ws?room=" + encodeURIComponent(CODE));
    ws.onopen = () => { opened = true; reconnectDelay = 1000; if (wantJoin) sendJoin(); };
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
      if (!opened && !me) {
        $("join-name").textContent = "Channel not found";
        $("join-fm").hidden = true;
        showJoinError("This channel doesn't exist or has closed. Check the link, or start a new one from the channels page.");
        $("join-btn").disabled = true;
        return;
      }
      if (me) sysMsg("Connection lost, reconnecting…");
      setTimeout(connect, reconnectDelay);
      reconnectDelay = Math.min(reconnectDelay * 2, 15000);
    };
  }
  connect();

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

  function setTitle(t, fm) {
    if (!t) return;
    $("join-name").textContent = t;
    $("room-title").textContent = t;
    $("room-title").title = t;
    const f = fm ? `${fm} FM` : "";
    $("join-fm").textContent = f;
    $("room-fm").textContent = f;
    $("join-fm").hidden = $("room-fm").hidden = !f;
    document.title = `${f ? f + " · " : ""}${t} · radiochan`;
  }

  function handle(m) {
    switch (m.t) {
      case "hello":
        setTitle(m.title, m.fm);
        category = m.category || "";
        if (m.country !== undefined && m.country !== detected) { detected = m.country; previewFlag(); }
        if (!me) {
          // Not tuned in yet: show the channel, but play nothing.
          chat.length = 0;
          for (const c of m.chat || []) chat.push(c);
          queueChatRender();
          setState(m);
        }
        break;
      case "welcome":
        me = m.you;
        amHost = m.host;
        amOwner = m.owner;
        setTitle(m.title, m.fm);
        category = m.category || "";
        $("join-view").hidden = true;
        $("tunein-btn").hidden = true;
        document.body.classList.add("tuned");
        $("reports-btn").hidden = !amHost;
        chat.length = 0;
        for (const c of m.chat || []) chat.push(c);
        sysMsg(amOwner ? "You're the host of this channel. Share the link code to invite people." : "You're in. Raise your hand to ask for a spot on stage.");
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
        if ((m.msg.mentions || []).includes(me)) playPing();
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
      case "role":
        amHost = m.host;
        $("reports-btn").hidden = !amHost;
        toast(m.host ? "You're now a co-host." : "You're no longer a co-host.");
        render();
        break;
      case "notice":
        toast(m.text);
        break;
      case "error":
        showJoinError(m.text);
        break;
      case "kicked":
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
    hostOnline = !!m.hostOnline;
    liveSince = m.liveSince || 0;
    render();
    if (me && (subReady || users.some((u) => u.stage && u.track && u.id !== me))) syncSubscriptions();
  }

  function person(u) {
    const d = document.createElement("div");
    d.className = "person" + (u.id === me ? " me" : "") + (u.owner ? " is-owner" : "");
    const p = avatar(u.name, u.owner ? "owner" : "");
    p.dataset.uid = u.id;
    if (u.host) {
      const c = icon("crown", 20);
      c.classList.add("crown");
      c.title = u.owner ? "Room host" : "Co-host";
      p.appendChild(c);
    }
    if (u.stage && (u.muted || u.hostMuted || !u.track)) {
      const b = document.createElement("span");
      b.className = "badge muted";
      b.title = u.hostMuted ? "Muted by host" : u.track ? "Muted" : "Connecting mic";
      b.appendChild(icon("micOff", 15));
      p.appendChild(b);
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
    d.addEventListener("click", (e) => openMenu(u, e));
    return d;
  }

  function render() {
    const stage = users.filter((u) => u.stage).sort((a, b) => (b.host - a.host) || (a.since - b.since));
    const audience = users.filter((u) => !u.stage).sort((a, b) => (b.hand - a.hand) || (b.host - a.host) || (a.since - b.since));

    const st = $("stage");
    st.textContent = "";
    if (!stage.length) {
      const e = document.createElement("div");
      e.className = "empty-stage";
      e.textContent = "No one on stage";
      st.appendChild(e);
    } else stage.forEach((u) => st.appendChild(person(u)));

    const au = $("audience");
    au.textContent = "";
    if (!audience.length) {
      const e = document.createElement("div");
      e.className = "muted";
      e.textContent = "Everyone here is on stage.";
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
    $("info-count").textContent = users.length;
    const chip = $("cat-chip");
    chip.textContent = "";
    if (category && !amHost) chip.appendChild(RC.catChip(category));
    $("cat-select").hidden = !amHost;
    if (amHost && document.activeElement !== $("cat-select")) $("cat-select").value = category;
    $("cat-wrap").hidden = !amHost && !category;

    const mine = myUser();
    const onStage = !!(mine && mine.stage);
    $("hand-btn").hidden = !me || onStage || amHost;
    $("hand-btn").querySelector("span:last-child").textContent = mine && mine.hand ? "Lower hand" : "Raise hand";
    $("hand-btn").classList.toggle("raised", !!(mine && mine.hand));
    $("stage-btn").hidden = !me || onStage || !amHost || stage.length >= STAGE_MAX;
    $("mute-btn").hidden = !onStage;
    $("leave-stage-btn").hidden = !onStage;
    const hm = mine && mine.hostMuted;
    const mb = $("mute-btn");
    mb.textContent = "";
    mb.append(icon(selfMuted || hm ? "micOff" : "mic"), document.createTextNode(hm ? " Muted by host" : selfMuted ? " Unmute" : " Mute"));
    mb.disabled = !!hm;
    mb.classList.toggle("on", selfMuted || !!hm);
  }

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
      if (u.stage) add("down", "Leave stage", () => send({ t: "leaveStage" }));
      else if (amHost) add("volume", "Join stage", () => send({ t: "joinStage" }));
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
      const canMod = amHost && !u.owner && (!u.host || amOwner);
      if (canMod) {
        if (!u.stage) add("up", "Invite to stage", host("invite"));
        if (!u.stage && u.hand) add("hand", "Lower their hand", host("lowerHand"));
        if (u.stage && !u.hostMuted) add("micOff", "Mute", host("mute"));
        if (u.stage && u.hostMuted) add("mic", "Unmute", host("unmute"));
        if (u.stage) add("down", "Move off stage", host("remove"));
        if (amOwner) add("crown", u.host ? "Remove co-host" : "Make co-host", host(u.host ? "uncohost" : "cohost"));
        add("leave", "Kick from room", host("kick"), true);
        add("ban", "Ban for 7 days", () => { if (confirmInline(`Ban ${u.name} for 7 days?`)) host("ban")(); }, true);
      }
      add("flag", "Report", () => openReport(u), true);
    }
    menu.hidden = false;
    const r = menu.getBoundingClientRect();
    menu.style.left = Math.max(8, Math.min(ev.clientX, innerWidth - r.width - 8)) + "px";
    menu.style.top = Math.max(8, Math.min(ev.clientY, innerHeight - r.height - 8)) + "px";
  }

  let armed = null;
  function confirmInline(text) {
    if (armed === text) { armed = null; return true; }
    armed = text;
    toast(text + " Choose Ban again to confirm.");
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
    if (!reports.length) { list.textContent = "No reports."; return; }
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
        b.textContent = "Actions";
        b.addEventListener("click", (e) => { $("reports-dialog").close(); openMenu(live, e); });
        d.appendChild(b);
      }
      list.appendChild(d);
    }
  }
  $("reports-btn").addEventListener("click", () => { renderReports(); $("reports-dialog").showModal(); });

  $("cat-select").addEventListener("change", (e) => send({ t: "host", action: "category", category: e.target.value }));

  $("code-btn").addEventListener("click", async () => {
    try { await navigator.clipboard.writeText(LINK); toast("Channel link copied."); }
    catch { toast(LINK); }
  });

  // ---------- chat ----------
  // Messages are shown as threads: a reply sits under the message it answers,
  // indented one step per level (capped), with a thin thread line.
  const MAX_DEPTH = 4;
  let renderQueued = false;
  function chatMsg(c) {
    chat.push(c);
    while (chat.length > 300) chat.shift();
    queueChatRender();
  }
  function sysMsg(text) {
    chat.push({ id: "sys" + Math.random(), sys: true, text, at: Date.now() });
    queueChatRender();
  }
  function queueChatRender() {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(() => { renderQueued = false; renderChat(); });
  }

  function renderChat() {
    const log = $("chat-log");
    const stick = log.scrollHeight - log.scrollTop - log.clientHeight < 60;
    const byId = new Map(chat.map((c) => [c.id, c]));
    const kids = new Map();
    const roots = [];
    for (const c of chat) {
      if (c.replyTo && byId.has(c.replyTo)) {
        if (!kids.has(c.replyTo)) kids.set(c.replyTo, []);
        kids.get(c.replyTo).push(c);
      } else roots.push(c);
    }
    log.textContent = "";
    const walk = (c, depth) => {
      log.appendChild(chatRow(c, depth, byId));
      for (const k of kids.get(c.id) || []) walk(k, Math.min(depth + 1, MAX_DEPTH));
    };
    roots.forEach((c) => walk(c, 0));
    if (stick) log.scrollTop = log.scrollHeight;
  }

  function chatRow(c, depth, byId) {
    const pinged = (c.mentions || []).includes(me);
    if (c.sys) {
      const d = document.createElement("div");
      d.className = "msg sys" + (pinged ? " pinged" : "");
      d.textContent = c.text;
      return d;
    }
    const row = document.createElement("div");
    row.className = "msg" + (depth ? " reply" : "") + (pinged ? " pinged" : "");
    row.style.setProperty("--depth", depth);
    const pf = avatar(c.name, "chat-pfp" + (c.owner ? " owner" : ""));
    pf.addEventListener("click", (e) => openUserFromChat(c, e));
    const body = document.createElement("div");
    body.className = "msg-body";
    const head = document.createElement("div");
    head.className = "msg-head";
    const f = flagEl(c.flag);
    if (f) head.appendChild(f);
    const who = document.createElement("span");
    who.className = "who";
    who.textContent = c.name;
    who.addEventListener("click", (e) => openUserFromChat(c, e));
    head.appendChild(who);
    if (c.host) head.appendChild(icon("crown", 13));
    const time = document.createElement("span");
    time.className = "time";
    time.textContent = new Date(c.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    head.appendChild(time);
    const rb = document.createElement("button");
    rb.className = "icon-btn reply-btn";
    rb.title = "Reply";
    rb.appendChild(icon("reply", 15));
    rb.addEventListener("click", () => startReply(c));
    head.appendChild(rb);
    body.appendChild(head);
    // a reply whose parent scrolled out of history still shows what it answered
    if (c.replyTo && !byId.has(c.replyTo) && c.replyName) {
      const q = document.createElement("div");
      q.className = "quote";
      q.textContent = `${c.replyName}: ${c.replySnippet || ""}`;
      body.appendChild(q);
    }
    const t = document.createElement("div");
    t.className = "text";
    renderMentions(t, c.text);
    body.appendChild(t);
    row.append(pf, body);
    return row;
  }

  // Highlight "@Name" (anyone in the room or in chat) and "@host".
  function renderMentions(el, text) {
    const names = [...new Set([...users.map((u) => u.name), ...chat.filter((c) => !c.sys).map((c) => c.name), "host", "hosts"])]
      .sort((a, b) => b.length - a.length)
      .map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    const re = new RegExp(`@(${names.join("|")})`, "gi");
    let last = 0;
    for (const m of text.matchAll(re)) {
      if (m.index > last) el.appendChild(document.createTextNode(text.slice(last, m.index)));
      const s = document.createElement("span");
      s.className = "mention";
      s.textContent = m[0];
      el.appendChild(s);
      last = m.index + m[0].length;
    }
    if (last < text.length) el.appendChild(document.createTextNode(text.slice(last)));
  }

  // Soft two-tone chime made on the fly (no audio file), fading out slowly.
  let lastPingSound = 0;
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

  // @ autocomplete: type "@" and pick a name.
  const suggest = document.createElement("div");
  suggest.className = "suggest";
  suggest.hidden = true;
  $("chat-form").before(suggest);
  let sugItems = [];
  let sugIdx = 0;
  function mentionQuery() {
    const inp = $("chat-input");
    const before = inp.value.slice(0, inp.selectionStart);
    const m = before.match(/@([^@]{0,24})$/);
    return m ? m[1] : null;
  }
  function updateSuggest() {
    const q = mentionQuery();
    if (q === null) { suggest.hidden = true; return; }
    const ql = q.toLowerCase();
    sugItems = users.filter((u) => u.id !== me && u.name.toLowerCase().startsWith(ql)).slice(0, 6);
    if ("host".startsWith(ql) && users.some((u) => u.host && u.id !== me)) sugItems.push({ id: "host", name: "host" });
    if (!sugItems.length) { suggest.hidden = true; return; }
    sugIdx = Math.min(sugIdx, sugItems.length - 1);
    suggest.textContent = "";
    sugItems.forEach((u, i) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = i === sugIdx ? "active" : "";
      if (u.id !== "host") { const f = flagEl(u.flag); if (f) b.appendChild(f); }
      b.appendChild(document.createTextNode(u.name));
      b.addEventListener("mousedown", (e) => { e.preventDefault(); pickSuggest(i); });
      suggest.appendChild(b);
    });
    suggest.hidden = false;
  }
  function pickSuggest(i) {
    const inp = $("chat-input");
    const pos = inp.selectionStart;
    const before = inp.value.slice(0, pos).replace(/@([^@]{0,24})$/, "@" + sugItems[i].name + " ");
    inp.value = before + inp.value.slice(pos);
    inp.setSelectionRange(before.length, before.length);
    suggest.hidden = true;
    inp.focus();
  }
  $("chat-input").addEventListener("input", () => { sugIdx = 0; updateSuggest(); });
  $("chat-input").addEventListener("blur", () => setTimeout(() => (suggest.hidden = true), 100));
  $("chat-input").addEventListener("keydown", (e) => {
    if (suggest.hidden) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      sugIdx = (sugIdx + (e.key === "ArrowDown" ? 1 : -1) + sugItems.length) % sugItems.length;
      updateSuggest();
    } else if (e.key === "Tab" || e.key === "Enter") {
      e.preventDefault();
      e.stopImmediatePropagation();
      pickSuggest(sugIdx);
    }
  });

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
    const v = $("chat-input").value.trim();
    if (!me) return openTuneIn();
    if (!v) return;
    send({ t: "chat", text: v, replyTo: replyTo ? replyTo.id : undefined });
    $("chat-input").value = "";
    cancelReply();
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
  function getMic() {
    return navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        sampleRate: 48000,
        sampleSize: 16,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
  }

  function releaseMic() {
    if (pubSender) pubSender.replaceTrack(null).catch(() => {});
    if (micStream) micStream.getTracks().forEach((t) => t.stop());
    micStream = null;
    meters.delete(me);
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
      micStream = await getMic();
      if (!publishing) { micStream.getTracks().forEach((t) => t.stop()); micStream = null; return; }
      const track = micStream.getAudioTracks()[0];
      try { track.contentHint = "speech"; } catch {}
      watchLevel(me, micStream);
      pubPC = new RTCPeerConnection({ iceServers: ICE, bundlePolicy: "max-bundle" });
      const tr = pubPC.addTransceiver(track, {
        direction: "sendonly",
        sendEncodings: [{ maxBitrate: AUDIO_KBPS * 1000, priority: "high", networkPriority: "high" }],
      });
      pubSender = tr.sender;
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
    if (micStream) micStream.getTracks().forEach((t) => t.stop());
    micStream = null;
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
    for (const p of pulled.values()) { if (p.gain) p.gain.disconnect(); p.audio.remove(); }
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
        if (p.gain) p.gain.disconnect();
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

  // ---------- per-person volume (only on this device) ----------
  // 0-100% uses the audio element; above 100% routes through a WebAudio gain
  // (the element stays attached but muted, which Chrome needs for remote audio).
  const vols = new Map();
  function applyVolume(p) {
    const v = vols.has(p.speaker) ? vols.get(p.speaker) : 1;
    if (v <= 1) {
      if (p.gain) { p.gain.disconnect(); p.gain = null; }
      p.audio.muted = false;
      p.audio.volume = v;
      return;
    }
    if (!p.stream) return;
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    if (!p.gain) {
      p.gain = audioCtx.createGain();
      audioCtx.createMediaStreamSource(p.stream).connect(p.gain).connect(audioCtx.destination);
    }
    p.gain.gain.value = v;
    p.audio.muted = true;
  }
  function setVolume(uid, v) {
    vols.set(uid, v);
    for (const p of pulled.values()) if (p.speaker === uid) applyVolume(p);
  }

  function teardownMedia() {
    stopPublishing();
    resetSub();
    subChain = Promise.resolve();
    meters.clear();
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

  const DPR = Math.min(window.devicePixelRatio || 1, 2);
  function drawViz(cv, pfp, dot, m, t) {
    const L = m ? m.level : 0;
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
    pfp.style.transform = `scale(${1 + L * 0.12})`;
    dot.style.opacity = L > 0.06 ? Math.min(1, 0.4 + L) : 0;
    dot.style.transform = `scale(${0.8 + L * 0.6})`;
    dot.style.background = `hsl(${145 - L * 25} 75% ${50 + L * 12}%)`;
    dot.style.boxShadow = `0 0 ${6 + L * 14}px hsl(${145 - L * 25} 85% 55% / ${0.5 + L * 0.4})`;
    if (L <= 0) return;
    const c = W / 2;
    const r = size / 2;

    // ripples: thin white rings drifting outward
    for (let i = 0; i < 3; i++) {
      const ph = ((t / 1400) + i / 3) % 1;
      ctx.beginPath();
      ctx.arc(c, c, r + 6 + ph * pad * 0.85, 0, Math.PI * 2);
      ctx.strokeStyle = `rgba(255,255,255,${(1 - ph) * 0.22 * L})`;
      ctx.lineWidth = 1.2;
      ctx.stroke();
    }

    // sound-wave bars around the avatar (mirrored spectrum), slowly rotating
    if (m.freq) {
      m.an.getByteFrequencyData(m.freq);
      const N = 64;
      const bins = 48;
      const rot = t / 9000;
      ctx.lineCap = "round";
      for (let i = 0; i < N; i++) {
        const k = i < N / 2 ? i : N - 1 - i;
        const v = m.freq[2 + Math.floor((k / (N / 2)) * bins)] / 255;
        const len = 2 + v * v * pad * 0.75 * (0.35 + L * 0.65);
        const a = rot + (i / N) * Math.PI * 2;
        const r1 = r + 7;
        ctx.beginPath();
        ctx.moveTo(c + Math.cos(a) * r1, c + Math.sin(a) * r1);
        ctx.lineTo(c + Math.cos(a) * (r1 + len), c + Math.sin(a) * (r1 + len));
        ctx.strokeStyle = `rgba(255,255,255,${0.25 + 0.55 * L * v + 0.1})`;
        ctx.lineWidth = Math.max(1.4, size / 52);
        ctx.stroke();
      }
    }

    // glow ring: deep blood red when soft, warming to bright rose when loud
    const hue = 356 + L * 8;
    const light = 42 + L * 26;
    ctx.beginPath();
    ctx.arc(c, c, r + 3, 0, Math.PI * 2);
    ctx.strokeStyle = `hsl(${hue % 360} 80% ${light}%)`;
    ctx.lineWidth = 2.5 + L * 2.5;
    ctx.shadowColor = `hsl(${hue % 360} 90% ${light}% / ${0.6 + L * 0.3})`;
    ctx.shadowBlur = 10 + L * 26;
    ctx.stroke();
    ctx.shadowBlur = 0;
  }

  function vizLoop(t) {
    const levels = new Map();
    for (const [uid, m] of meters) levels.set(uid, measure(uid, m));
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
