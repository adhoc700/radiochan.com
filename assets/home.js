(() => {
  "use strict";
  const $ = (id) => document.getElementById(id);
  RC.renderRooms($("rooms-list"));

  const dlg = $("create-dialog");
  const open = () => { $("create-error").hidden = true; $("room-title").value = ""; dlg.showModal(); };
  $("create-btn").addEventListener("click", open);
  $("create-btn-2").addEventListener("click", open);
  if (new URLSearchParams(location.search).get("create")) open();

  $("create-form").addEventListener("submit", async (e) => {
    if (e.submitter && e.submitter.value === "cancel") return;
    e.preventDefault();
    const title = $("room-title").value.trim();
    if (!title) return;
    $("create-go").disabled = true;
    try {
      const room = await RC.createRoom(title);
      location.href = `/channel/${room.code}/`;
    } catch (err) {
      $("create-error").textContent = err.message;
      $("create-error").hidden = false;
    } finally {
      $("create-go").disabled = false;
    }
  });
})();
