(() => {
  "use strict";
  const $ = (id) => document.getElementById(id);
  RC.renderRooms($("rooms-list"), $("cat-tabs"), { search: $("room-search"), sortEl: $("sort-tabs"), filter: RC.catFromPath(location.pathname) || "foryou", linkTabs: true });

  const dlg = $("create-dialog");
  // create stays dimmed until there's a name, so it's clear when it will work
  const ready = () => { $("create-go").disabled = !$("room-title").value.trim(); };
  $("room-title").addEventListener("input", ready);
  const open = () => { $("create-error").hidden = true; $("room-title").value = ""; ready(); dlg.showModal(); };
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
    try {
      const priv = $("room-private").getAttribute("aria-checked") === "true";
      const room = await RC.createRoom(title, $("room-cat").value, priv);
      // A private channel's key is made here and lives only in the link's #
      // part, which browsers never send to a server.
      let frag = "";
      if (priv) {
        const b = crypto.getRandomValues(new Uint8Array(32));
        frag = "#k=" + btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      }
      location.href = `/channel/${room.code}/${frag}`;
    } catch (err) {
      $("create-error").textContent = err.message;
      $("create-error").hidden = false;
    } finally {
      ready();
    }
  });
})();
