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
    mic: '<rect x="9" y="2" width="6" height="12" rx="3"/><path d="M19 10v1a7 7 0 0 1-14 0v-1"/><path d="M12 18v4"/>',
    micOff: '<path d="M2 2l20 20"/><path d="M15 9.34V5a3 3 0 0 0-5.68-1.33"/><path d="M9 9v2a3 3 0 0 0 5.12 2.12"/><path d="M19 10v1a7 7 0 0 1-1.1 3.76"/><path d="M5 10v1a7 7 0 0 0 11.5 5.36"/><path d="M12 18v4"/>',
    hand: '<path d="M8 11.5V6"/><path d="M11.5 10.5V3.8"/><path d="M15 10.5V4.5"/><path d="M18.5 11V7.5"/><path d="M8 11.5v3.8a5.7 5.7 0 0 0 5.7 5.7h0.1a4.7 4.7 0 0 0 4.7-4.7V11"/><path d="M8 15 5.7 12.8a1.45 1.45 0 0 0-2.05 2.05L7.6 19.2"/>',
    crown: '<path d="M2 7l4.5 10h11L22 7l-5.5 4L12 4l-4.5 7z"/><path d="M6 20h12"/>',
    flag: '<path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z"/><path d="M4 22v-7"/>',
    link: '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>',
    copy: '<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
    leave: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="M16 17l5-5-5-5"/><path d="M21 12H9"/>',
    plus: '<path d="M12 5v14"/><path d="M5 12h14"/>',
    users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
    send: '<path d="M22 2L11 13"/><path d="M22 2l-7 20-4-9-9-4z"/>',
    up: '<path d="M12 19V5"/><path d="M5 12l7-7 7 7"/>',
    down: '<path d="M12 5v14"/><path d="M19 12l-7 7-7-7"/>',
    shield: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>',
    alert: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="M12 8v4"/><path d="M12 16h.01"/>',
    x: '<path d="M18 6L6 18"/><path d="M6 6l12 12"/>',
    ban: '<circle cx="12" cy="12" r="10"/><path d="M4.93 4.93l14.14 14.14"/>',
    volume: '<path d="M3.5 10.2a2 2 0 0 1 2-2h1.9l3.9-3.1a1.1 1.1 0 0 1 1.8.86v12.08a1.1 1.1 0 0 1-1.8.86L7.4 15.8H5.5a2 2 0 0 1-2-2z"/><path d="M16.2 9.2a4 4 0 0 1 0 5.6"/><path d="M18.9 6.6a7.6 7.6 0 0 1 0 10.8"/>',
    radio: '<circle cx="12" cy="12" r="2"/><path d="M16.24 7.76a6 6 0 0 1 0 8.49"/><path d="M7.76 16.24a6 6 0 0 1 0-8.49"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/><path d="M4.93 19.07a10 10 0 0 1 0-14.14"/>',
    check: '<path d="M20 6L9 17l-5-5"/>',
    sliders: '<path d="M4 6h9"/><path d="M17 6h3"/><circle cx="15" cy="6" r="2"/><path d="M4 12h3"/><path d="M11 12h9"/><circle cx="9" cy="12" r="2"/><path d="M4 18h10"/><path d="M18 18h2"/><circle cx="16" cy="18" r="2"/>',
    chat: '<path d="M20.5 11.5a8 8 0 0 1-11.6 7.1L4 20l1.4-4.6A8 8 0 1 1 20.5 11.5z"/>',
    reply: '<path d="M9 17l-5-5 5-5"/><path d="M20 18v-2a4 4 0 0 0-4-4H4"/>',
    clock: '<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>',
    globe: '<circle cx="12" cy="12" r="10"/><path d="M2 12h20"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/>',
  };
  function icon(name, size = 18) {
    const span = document.createElement("span");
    span.className = "ico";
    span.innerHTML = `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${P[name] || ""}</svg>`;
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
    const host = ppl.find((p) => p.host);
    const others = ppl.filter((p) => p !== host && p.stage);
    if (host) {
      const h = document.createElement("div");
      h.className = "cast-host";
      const who = document.createElement("div");
      who.className = "cast-who";
      who.append(nameLine(host));
      h.append(avatar(host.name, "cast-pfp big"), who);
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

  async function createRoom(title, category) {
    const res = await fetch(HTTP + "/rooms", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title, category }),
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
