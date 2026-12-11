// Shared bits for every radiochan page: icons, avatars, flags, the live
// "online now" counter and the room list (both pushed from the lobby socket).
(() => {
  "use strict";

  const cfg = window.RADIOCHAN || {};
  const params = new URLSearchParams(location.search);
  let WS = cfg.server || "";
  const override = params.get("server");
  if (override && /^ws:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(override)) WS = override;
  WS = WS.replace(/\/$/, "");
  const HTTP = WS.replace(/^ws/, "http");

  // ---------- icons: 24x24 line icons, drawn with currentColor ----------
  const P = {
    mic: '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0"/><path d="M12 17.5V21"/>',
    micOff: '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0"/><path d="M12 17.5V21"/><path d="M5.6 2.9l15 16.5" stroke="var(--ico-bg, #141214)" stroke-width="2.6"/><path d="M4.5 4l15 16.5"/>',
    hand: '<path d="M7.5 12V6.5a1.5 1.5 0 0 1 3 0V11"/><path d="M10.5 10.5V4.5a1.5 1.5 0 0 1 3 0V11"/><path d="M13.5 11V6a1.5 1.5 0 0 1 3 0v8.5A6.5 6.5 0 0 1 10 21a6 6 0 0 1-5-2.7l-2-3.4a1.5 1.5 0 0 1 2.6-1.5L7.5 15"/>',
    crown: '<path d="M2 7l4.5 10h11L22 7l-5.5 4L12 4l-4.5 7z"/><path d="M6 20h12"/>',
    flag: '<path d="M5 21V4"/><path d="M5 4h12l-2.5 4.5L17 13H5"/>',
    link: '<path d="M10 14a4 4 0 0 0 5.66 0l3-3a4 4 0 0 0-5.66-5.66l-1 1"/><path d="M14 10a4 4 0 0 0-5.66 0l-3 3a4 4 0 0 0 5.66 5.66l1-1"/>',
    copy: '<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
    leave: '<path d="M10 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h4"/><path d="M15 8l4 4-4 4"/><path d="M19 12H9"/>',
    plus: '<path d="M12 5v14"/><path d="M5 12h14"/>',
    users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
    send: '<path d="M12 19V5"/><path d="M6 11l6-6 6 6"/>',
    up: '<path d="M12 15V4"/><path d="M7.5 8.5L12 4l4.5 4.5"/><path d="M4 20h16"/>',
    down: '<path d="M12 4v11"/><path d="M7.5 10.5L12 15l4.5-4.5"/><path d="M4 20h16"/>',
    shield: '<path d="M12 21s7-3.5 7-9.5V5.5L12 3 5 5.5v6C5 17.5 12 21 12 21z"/>',
    alert: '<path d="M12 21s7-3.5 7-9.5V5.5L12 3 5 5.5v6C5 17.5 12 21 12 21z"/><path d="M12 8v4.5"/><path d="M12 15.8v.2"/>',
    x: '<path d="M18 6L6 18"/><path d="M6 6l12 12"/>',
    ban: '<circle cx="12" cy="12" r="8.5"/><path d="M6 6l12 12"/>',
    volume: '<path d="M4 9.5h3l4.5-3.5v12L7 14.5H4z"/><path d="M15.5 9a4 4 0 0 1 0 6"/><path d="M18 6.5a7.5 7.5 0 0 1 0 11"/>',
    radio: '<circle cx="12" cy="12" r="2"/><path d="M16.24 7.76a6 6 0 0 1 0 8.49"/><path d="M7.76 16.24a6 6 0 0 1 0-8.49"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/><path d="M4.93 19.07a10 10 0 0 1 0-14.14"/>',
    kick: '<circle cx="10" cy="8" r="3.5"/><path d="M3.5 20a6.5 6.5 0 0 1 13 0"/><path d="M17.5 8.5l4 4"/><path d="M21.5 8.5l-4 4"/>',
    lock: '<rect x="5" y="10.5" width="14" height="10" rx="2.5"/><path d="M8.5 10.5V7.5a3.5 3.5 0 0 1 7 0v3"/>',
    hangup: '<path d="M3.2 14.6c4.9-4.9 12.7-4.9 17.6 0l-1.7 2.4a1.2 1.2 0 0 1-1.6.3l-2.5-1.5a1.2 1.2 0 0 1-.6-1.1l.1-1.5a9.6 9.6 0 0 0-5 0l.1 1.5a1.2 1.2 0 0 1-.6 1.1l-2.5 1.5a1.2 1.2 0 0 1-1.6-.3z"/>',
    chatOff: '<path d="M5 5h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-7l-4.5 3.5V17H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2z"/><path d="M9.5 8.5l5 5"/><path d="M14.5 8.5l-5 5"/>',
    star: '<path d="M12 3.5l2.6 5.4 5.9.8-4.3 4.1 1 5.8L12 16.9l-5.2 2.7 1-5.8-4.3-4.1 5.9-.8z"/>',
    key: '<circle cx="8" cy="15" r="4"/><path d="M11 12l8.5-8.5"/><path d="M16 7l2.5 2.5"/>',
    gear: '<circle cx="12" cy="12" r="3"/><path d="M12 3v2.5M12 18.5V21M3 12h2.5M18.5 12H21M5.6 5.6l1.8 1.8M16.6 16.6l1.8 1.8M18.4 5.6l-1.8 1.8M7.4 16.6l-1.8 1.8"/>',
    power: '<path d="M12 3.5v8"/><path d="M7 6.5a7 7 0 1 0 10 0"/>',
    rec: '<circle cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="3.2" fill="currentColor" stroke="none"/>',
    smile: '<circle cx="12" cy="12" r="8.5"/><path d="M8.5 14a4.2 4.2 0 0 0 7 0"/><path d="M9 9.8v.4"/><path d="M15 9.8v.4"/>',
    pin: '<path d="M9 4h6l-1 6 3 3H7l3-3z"/><path d="M12 13v7"/>',
    trash: '<path d="M4.5 7h15"/><path d="M9.5 7V5a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v2"/><path d="M6.5 7l.8 11a2 2 0 0 0 2 1.9h5.4a2 2 0 0 0 2-1.9L17.500 7"/>',
    check: '<path d="M20 6L9 17l-5-5"/>',
    sliders: '<path d="M4 6h9"/><path d="M17 6h3"/><circle cx="15" cy="6" r="2"/><path d="M4 12h3"/><path d="M11 12h9"/><circle cx="9" cy="12" r="2"/><path d="M4 18h10"/><path d="M18 18h2"/><circle cx="16" cy="18" r="2"/>',
    chat: '<path d="M5 5h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-7l-4.5 3.5V17H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2z"/>',
    reply: '<path d="M9 7l-5 5 5 5"/><path d="M4 12h10a6 6 0 0 1 6 6v1"/>',
    clock: '<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>',
    globe: '<circle cx="12" cy="12" r="10"/><path d="M2 12h20"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/>',
  };
  function icon(name, size = 18) {
    const span = document.createElement("span");
    span.className = "ico";
    span.innerHTML = `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${P[name] || ""}</svg>`;
    return span;
  }
  // Replace <i data-icon="name"> placeholders in static HTML.
  function hydrateIcons(root = document) {
    for (const el of root.querySelectorAll("i[data-icon]")) {
      el.replaceWith(icon(el.dataset.icon, +(el.dataset.size || 18)));
    }
  }

  // ---------- flags (HD SVG, rounded) ----------
  const FLAGS = new Set((cfg.flags || "").split(" ").filter(Boolean));
  const regionNames = (() => {
    try { return new Intl.DisplayNames([navigator.language || "en"], { type: "region" }); } catch { return null; }
  })();
  function countryName(code) {
    try { return (regionNames && regionNames.of(code.toUpperCase())) || code.toUpperCase(); } catch { return code.toUpperCase(); }
  }
  function flagEl(code) {
    if (!code || !FLAGS.has(code)) return null;
    const img = document.createElement("img");
    img.className = "flag";
    img.src = `/assets/flags/${code}.svg`;
    img.alt = countryName(code);
    img.title = countryName(code);
    img.loading = "lazy";
    return img;
  }

  // ---------- avatars ----------
  function hue(s) {
    let h = 0;
    for (const ch of s) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    return h % 360;
  }
  function avatar(name, cls = "") {
    const a = document.createElement("div");
    a.className = "pfp " + cls;
    const h = hue(name);
    a.style.background = `radial-gradient(120% 120% at 30% 20%, hsl(${h} 30% 34%), hsl(${h} 35% 16%))`;
    const letter = document.createElement("span");
    letter.textContent = ([...name][0] || "?").toUpperCase();
    a.appendChild(letter);
    return a;
  }
  // flag + name line
  function nameLine(u, suffix = "") {
    const d = document.createElement("div");
    d.className = "nameline";
    const f = flagEl(u.flag);
    if (f) d.appendChild(f);
    const n = document.createElement("span");
    n.className = "uname";
    n.textContent = u.name + suffix;
    d.appendChild(n);
    return d;
  }

  // ---------- lobby socket: online count + rooms ----------
  const listeners = new Set();
  let lastLobby = null;
  function onLobby(fn) {
    listeners.add(fn);
    if (lastLobby) fn(lastLobby);
  }
  function connectLobby(delay = 1000) {
    if (!WS) return;
    let ws;
    try { ws = new WebSocket(WS + "/lobby"); } catch { return; }
    let ping;
    ws.onopen = () => { ping = setInterval(() => ws.readyState === 1 && ws.send('{"t":"ping"}'), 25000); delay = 1000; };
    ws.onmessage = (ev) => {
      let m;
      try { m = JSON.parse(ev.data); } catch { return; }
      if (m.t !== "lobby") return;
      lastLobby = m;
      for (const el of document.querySelectorAll("[data-online]")) el.textContent = m.online;
      for (const fn of listeners) fn(m);
    };
    ws.onclose = () => {
      clearInterval(ping);
      setTimeout(() => connectLobby(Math.min(delay * 2, 20000)), delay);
    };
  }

  function uptime(since) {
    if (!since) return "";
    let s = Math.max(0, Math.floor((Date.now() - since) / 1000));
    const h = Math.floor(s / 3600); s -= h * 3600;
    const m = Math.floor(s / 60); s -= m * 60;
    return h ? `${h}h ${String(m).padStart(2, "0")}m` : `${m}m ${String(s).padStart(2, "0")}s`;
  }
  // Keep every [data-since] label ticking.
  setInterval(() => {
    for (const el of document.querySelectorAll("[data-since]")) el.textContent = uptime(+el.dataset.since);
  }, 1000);

  const CATEGORIES = ["Just Chatting", "Debate"];
  function catChip(c) {
    const b = document.createElement("span");
    b.className = "cat";
    b.textContent = c;
    return b;
  }

  function fmBadge(fm) {
    const b = document.createElement("span");
    b.className = "fm";
    b.textContent = fm ? `${fm} FM` : "FM";
    return b;
  }

  // ---------- channel list rendering (home + rooms pages) ----------
  // One channel in the directory: a full-width row.
  // [ fm · category / title / meta ]   [ host + speakers ]   [ count · tune in ]
  function roomCard(r) {
    const a = document.createElement("a");
    a.className = "room-card" + (r.listeners > 0 ? " is-live" : "");
    a.href = `/channel/${encodeURIComponent(r.code)}/`;

    const info = document.createElement("div");
    info.className = "rc-info";
    const top = document.createElement("div");
    top.className = "room-top";
    const fm = document.createElement("span");
    fm.className = "rc-fm";
    fm.textContent = r.fm ? `${r.fm} fm` : "fm";
    top.appendChild(fm);
    const t = document.createElement("div");
    t.className = "room-title";
    t.textContent = r.title;
    t.title = r.title;
    const meta = document.createElement("div");
    meta.className = "room-meta";
    if (r.category) { const c = document.createElement("span"); c.textContent = r.category.toLowerCase(); meta.appendChild(c); }
    if (r.liveSince) {
      const up = document.createElement("span");
      const lbl = document.createElement("span");
      lbl.dataset.since = r.liveSince;
      lbl.textContent = uptime(r.liveSince);
      up.append(lbl, document.createTextNode(" live"));
      meta.appendChild(up);
    }
    if (r.flags && r.flags.length) {
      const fl = document.createElement("span");
      fl.className = "flags";
      r.flags.slice(0, 6).forEach((c) => { const f = flagEl(c); if (f) fl.appendChild(f); });
      meta.appendChild(fl);
    }
    info.append(top, t, meta);

    // Who's talking: the host with their name, other speakers as a small stack.
    const cast = document.createElement("div");
    cast.className = "room-cast";
    const ppl = r.people || [];
    const host = ppl.find((p) => p.owner) || ppl.find((p) => p.host);
    const cohosts = ppl.filter((p) => p.host && p !== host).slice(0, 2);
    const others = ppl.filter((p) => p !== host && !cohosts.includes(p) && p.stage);
    for (const hp of host ? [host, ...cohosts] : []) {
      const h = document.createElement("div");
      h.className = "cast-host";
      const who = document.createElement("div");
      who.className = "cast-who";
      const role = document.createElement("span");
      role.className = "cast-role";
      role.textContent = hp === host ? "host" : "co-host";
      who.append(nameLine(hp), role);
      h.append(avatar(hp.name, "cast-pfp big"), who);
      cast.appendChild(h);
    }
    if (others.length) {
      const row = document.createElement("div");
      row.className = "cast-others";
      others.slice(0, 5).forEach((p) => { const av = avatar(p.name, "cast-pfp"); av.title = p.name; row.appendChild(av); });
      cast.appendChild(row);
    }

    const side = document.createElement("div");
    side.className = "rc-side";
    const count = document.createElement("span");
    count.className = "rc-count";
    count.textContent = `${r.listeners} listening`;
    const join = document.createElement("span");
    join.className = "btn primary rc-join";
    join.append(icon("volume", 16), document.createTextNode(" tune in"));
    side.append(count, join);

    a.append(info, cast, side);
    return a;
  }
  // Channel list with category filter tabs.
  function renderRooms(el, filterEl) {
    let filter = "";
    let last = null;
    const draw = () => {
      if (!last) return;
      el.textContent = "";
      const head = document.getElementById("channels-count");
      if (head) { const n = last.rooms.length; head.textContent = `${n} ${n === 1 ? "channel" : "channels"}`; }
      const list = last.rooms.filter((r) => !filter || r.category === filter);
      if (!list.length) {
        el.innerHTML = '<div class="rooms-empty">no channels live right now, start one and it shows up here</div>';
        return;
      }
      list.forEach((r) => el.appendChild(roomCard(r)));
    };
    if (filterEl) {
      ["", ...CATEGORIES].forEach((c) => {
        const b = document.createElement("button");
        b.className = "tab" + (c === filter ? " active" : "");
        b.textContent = c || "all";
        b.addEventListener("click", () => {
          filter = c;
          for (const x of filterEl.children) x.classList.toggle("active", x === b);
          draw();
        });
        filterEl.appendChild(b);
      });
    }
    onLobby((m) => { last = m; draw(); });
  }

  async function createRoom(title, category, priv) {
    const res = await fetch(HTTP + "/rooms", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title, category, private: !!priv }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Couldn't create the room.");
    localStorage.setItem("rc_host_" + data.code, data.hostToken);
    return data;
  }

  window.RC = { WS, HTTP, uptime, fmBadge, catChip, CATEGORIES, icon, hydrateIcons, flagEl, countryName, FLAGS, avatar, nameLine, onLobby, renderRooms, createRoom };
  hydrateIcons();
  connectLobby();
})();
