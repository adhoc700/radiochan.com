(() => {
  "use strict";
  const list = document.getElementById("rooms");
  const server = ((window.RADIOCHAN && window.RADIOCHAN.server) || "").replace(/^ws/, "http").replace(/\/$/, "");
  const fallback = [{ name: "main", listeners: null, speakers: null }];

  function card(r) {
    const a = document.createElement("a");
    a.className = "room-card";
    a.href = `/room/${encodeURIComponent(r.name)}/`;
    const t = document.createElement("div");
    t.className = "room-title";
    t.textContent = r.name;
    const m = document.createElement("div");
    m.className = "room-meta";
    if (r.listeners === null) m.textContent = "Live voice room";
    else {
      m.textContent = `${r.listeners} here · ${r.speakers}/6 on stage` + (r.hostOnline ? " · host online" : "");
      if (r.listeners > 0) a.classList.add("is-live");
    }
    a.append(t, m);
    return a;
  }

  async function load() {
    let rooms = fallback;
    if (server) {
      try {
        const res = await fetch(server + "/rooms", { cache: "no-store" });
        if (res.ok) rooms = (await res.json()).rooms;
      } catch {}
    }
    list.textContent = "";
    rooms.forEach((r) => list.appendChild(card(r)));
  }
  load();
  setInterval(load, 15000);
})();
