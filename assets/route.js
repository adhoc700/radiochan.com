// Anything that is not a channel address is a page that isn't here: the
// page shows a lost-signal screen with a way back, and the room code never runs.
if (!/^\/(room|channel)\/[a-z0-9]{3,12}(\/[^/]*)?\/?$/.test(location.pathname)) {
  window.RC_LOST = true;
  document.documentElement.classList.add("lost");
}
