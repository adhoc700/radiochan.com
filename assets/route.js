// Anything that is not a channel address is a page that isn't here: the
// page shows a lost-signal screen with a way back, and the room code never runs.
if (!/^\/(room|channel)\/(?:[a-z0-9]{3,12}|\d{2,3}\.\d)(\/[^/]*)?\/?$/.test(location.pathname)) {
  window.RC_LOST = true;
  document.documentElement.classList.add("lost");
} else {
  // a channel shows only its "tuning in" screen until it is ready to appear whole
  document.documentElement.classList.add("booting");
}
