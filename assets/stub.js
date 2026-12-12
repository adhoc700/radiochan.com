// A channel address that exists as a file, so link previews get a real page
// (GitHub Pages gives every other address the status 404, which previews skip).
// The file holds only the preview card; the channel page itself is 404.html,
// drawn here in place, so there's one channel page to keep up to date.
(() => {
  // /channel/ on its own is the private invite page; without a code it's nothing
  if (location.pathname === "/channel/" && !/[#&]c=[a-z0-9]{3,12}/i.test(location.hash)) { location.replace("/channels/"); return; }
  const draw = (html) => { document.open(); document.write(html); document.close(); };
  fetch("/404.html", { credentials: "same-origin" })
    .then((r) => r.text())
    .then(draw)
    .catch(() => setTimeout(() => location.reload(), 1500));
})();
