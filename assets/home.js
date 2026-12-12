(() => {
  "use strict";
  const $ = (id) => document.getElementById(id);
  RC.renderRooms($("rooms-list"), $("cat-tabs"), { search: $("room-search"), sortEl: $("sort-tabs"), filter: RC.catFromPath(location.pathname) || "foryou", linkTabs: true });

  const pageCat = RC.catFromPath(location.pathname);
  if ($("upcoming")) RC.renderUpcoming($("upcoming"), { search: $("room-search"), category: () => (RC.CATEGORIES.includes(pageCat) ? pageCat : "") });

  const dlg = $("create-dialog");
  // create stays dimmed until there's a name, so it's clear when it will work
  const ready = () => { $("create-go").disabled = !$("room-title").value.trim(); };
  $("room-title").addEventListener("input", ready);
  // "schedule for later": a start time instead of going live now
  const pad = (n) => String(n).padStart(2, "0");
  const localVal = (t) => { const d = new Date(t); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`; };
  const later = () => $("room-later") && $("room-later").getAttribute("aria-checked") === "true";
  const setLater = (on) => {
    if (!$("room-later")) return;
    $("room-later").setAttribute("aria-checked", on ? "true" : "false");
    $("later-when").hidden = !on;
    // a scheduled show is public, so it can be listed
    $("room-private").hidden = on;
    const go = $("create-go");
    go.replaceChildren(RC.icon(on ? "calendar" : "plus", 16), document.createTextNode(on ? " Schedule" : " Create"));
    if (on) {
      const at = $("room-at");
      const min = Date.now() + 5 * 60000, max = Date.now() + 14 * 86400000;
      at.min = localVal(min); at.max = localVal(max);
      if (!at.value || new Date(at.value).getTime() < min) {
        // the next round half hour at least an hour away
        const d = new Date(Date.now() + 60 * 60000); d.setMinutes(d.getMinutes() < 30 ? 30 : 60, 0, 0);
        at.value = localVal(d.getTime());
      }
    }
  };
  if ($("room-later")) $("room-later").addEventListener("click", () => setLater(!later()));
  const open = () => { $("create-error").hidden = true; $("room-title").value = ""; setLater(false); ready(); dlg.showModal(); };
  $("create-btn").addEventListener("click", open);
  $("room-private").addEventListener("click", () => {
    const b = $("room-private");
    b.setAttribute("aria-checked", b.getAttribute("aria-checked") === "true" ? "false" : "true");
  });
  if (new URLSearchParams(location.search).get("create")) open();

  $("create-form").addEventListener("submit", async (e) => {
    if (e.submitter && e.submitter.value === "cancel") return;
    e.preventDefault();
    const title = $("room-title").value.trim();
    if (!title) return;
    $("create-go").disabled = true;
    if (later()) {
      try {
        const at = new Date($("room-at").value).getTime();
        if (!at) throw new Error("pick a start time");
        await RC.scheduleShow(title, $("room-cat").value, at);
        dlg.close();
        const up = $("upcoming");
        if (up) up.scrollIntoView({ behavior: "smooth", block: "nearest" });
      } catch (err) {
        $("create-error").textContent = err.message;
        $("create-error").hidden = false;
      } finally { ready(); }
      return;
    }
    try {
      const priv = $("room-private").getAttribute("aria-checked") === "true";
      const room = await RC.createRoom(title, $("room-cat").value, priv);
      // A private channel's key is made here and lives only in the link's #
      // part, which browsers never send to a server.
      // a private channel's code and key both ride after the #, so the address
      // is the private invite page and nothing identifying reaches a server
      if (priv) {
        const b = crypto.getRandomValues(new Uint8Array(32));
        const k = btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
        location.href = `/channel/#c=${room.code}&k=${k}`;
      } else location.href = `/channel/${room.code}/`;
    } catch (err) {
      $("create-error").textContent = err.message;
      $("create-error").hidden = false;
    } finally {
      ready();
    }
  });
})();
