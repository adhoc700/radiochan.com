// Anything that is not a channel address is a page that isn't here: the
// page shows a lost-signal screen with a way back, and the room code never runs.
if (!/^\/(room|channel)\/(?:[a-z0-9]{3,12}|\d{2,3}\.\d)(\/[^/]*)?\/?$/.test(location.pathname)) {
  window.RC_LOST = true;
  document.documentElement.classList.add("lost");
} else {
  // a channel shows only its "tuning in" screen until it is ready to appear whole
  document.documentElement.classList.add("booting");
  // Start talking to the room server now, while the rest of the page is still
  // on its way. app.js takes this connection over (with anything it already
  // heard) if it's the same one it would open itself, and otherwise opens its own.
  try {
    const code = ((location.pathname.match(/^\/(?:room|channel)\/([a-z0-9]{3,12}(?![a-z0-9.])|\d{2,3}\.\d)/) || [])[1] || "main").toLowerCase();
    let d = localStorage.getItem("rc_device");
    if (!d) { d = crypto.getRandomValues(new Uint32Array(4)).join("-"); localStorage.setItem("rc_device", d); }
    const url = "wss://api.radiochan.com/ws?room=" + encodeURIComponent(code) + "&d=" + encodeURIComponent(d);
    const ws = new WebSocket(url);
    const heard = [];
    ws.onmessage = (ev) => heard.push(ev);
    window.RC_EARLY = { ws, url, heard };
  } catch {}
}
