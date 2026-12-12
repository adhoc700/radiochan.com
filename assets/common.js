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
    hammer: '<path d="m15 12-8.373 8.373a1 1 0 1 1-3-3L12 9"/><path d="m18 15 4-4"/><path d="m21.5 11.5-1.914-1.914A2 2 0 0 1 19 8.172V7l-2.26-2.26a6 6 0 0 0-4.202-1.756L9 2.96l.92.82A6.18 6.18 0 0 1 12 8.4V10l2 2h1.172a2 2 0 0 1 1.414.586L18.5 14.5"/>',
    fm: '<path d="M7 7l10-4"/><rect x="3" y="7" width="18" height="13" rx="2.5"/><circle cx="8.5" cy="13.5" r="2.6"/><path d="M14.5 11.5h3.5M14.5 15.5h3.5"/>',
    sticker: '<path d="M15.5 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V8.5L15.5 3Z"/><path d="M14 3v4a2 2 0 0 0 2 2h4"/><path d="M8 13h.01"/><path d="M16 13h.01"/><path d="M10 16s.8 1 2 1c1.3 0 2-1 2-1"/>',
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
    arrowDown: '<path d="M12 5v13"/><path d="M6.5 12.5L12 18l5.5-5.5"/>',
    pads: '<rect x="3.5" y="3.5" width="7" height="7" rx="2"/><rect x="13.5" y="3.5" width="7" height="7" rx="2"/><rect x="3.5" y="13.5" width="7" height="7" rx="2"/><circle cx="17" cy="17" r="3.6"/>',
    shield: '<path d="M12 21s7-3.5 7-9.5V5.5L12 3 5 5.5v6C5 17.5 12 21 12 21z"/>',
    alert: '<path d="M12 21s7-3.5 7-9.5V5.5L12 3 5 5.5v6C5 17.5 12 21 12 21z"/><path d="M12 8v4.5"/><path d="M12 15.8v.2"/>',
    x: '<path d="M18 6L6 18"/><path d="M6 6l12 12"/>',
    ban: '<circle cx="12" cy="12" r="8.5"/><path d="M6 6l12 12"/>',
    volume: '<path d="M4 9.5h3l4.5-3.5v12L7 14.5H4z"/><path d="M15.5 9a4 4 0 0 1 0 6"/><path d="M18 6.5a7.5 7.5 0 0 1 0 11"/>',
    radio: '<circle cx="12" cy="12" r="2"/><path d="M16.24 7.76a6 6 0 0 1 0 8.49"/><path d="M7.76 16.24a6 6 0 0 1 0-8.49"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/><path d="M4.93 19.07a10 10 0 0 1 0-14.14"/>',
    kick: '<circle cx="10" cy="8" r="3.5"/><path d="M3.5 20a6.5 6.5 0 0 1 13 0"/><path d="M17.5 8.5l4 4"/><path d="M21.5 8.5l-4 4"/>',
    block: '<circle cx="12" cy="12" r="8.5"/><path d="M6 18L18 6"/>',
    lock: '<rect x="5" y="10.5" width="14" height="10" rx="2.5"/><path d="M8.5 10.5V7.5a3.5 3.5 0 0 1 7 0v3"/>',
    hangup: '<path d="M3.2 14.6c4.9-4.9 12.7-4.9 17.6 0l-1.7 2.4a1.2 1.2 0 0 1-1.6.3l-2.5-1.5a1.2 1.2 0 0 1-.6-1.1l.1-1.5a9.6 9.6 0 0 0-5 0l.1 1.5a1.2 1.2 0 0 1-.6 1.1l-2.5 1.5a1.2 1.2 0 0 1-1.6-.3z"/>',
    chatOff: '<path d="M5 5h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-7l-4.5 3.5V17H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2z"/><path d="M9.5 8.5l5 5"/><path d="M14.5 8.5l-5 5"/>',
    star: '<path d="M12 3.5l2.6 5.4 5.9.8-4.3 4.1 1 5.8L12 16.9l-5.2 2.7 1-5.8-4.3-4.1 5.9-.8z"/>',
    key: '<circle cx="8" cy="15" r="4"/><path d="M11 12l8.5-8.5"/><path d="M16 7l2.5 2.5"/>',
    gear: '<circle cx="12" cy="12" r="3"/><path d="M12 3v2.5M12 18.5V21M3 12h2.5M18.5 12H21M5.6 5.6l1.8 1.8M16.6 16.6l1.8 1.8M18.4 5.6l-1.8 1.8M7.4 16.6l-1.8 1.8"/>',
    power: '<path d="M12 3.5v8"/><path d="M7 6.5a7 7 0 1 0 10 0"/>',
    rec: '<circle cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="3.2" fill="currentColor" stroke="none"/>',
    smile: '<circle cx="12" cy="12" r="9"/><path d="M7.8 13.6a4.6 4.6 0 0 0 8.4 0"/><circle cx="9" cy="9.6" r="1.15" fill="currentColor" stroke="none"/><circle cx="15" cy="9.6" r="1.15" fill="currentColor" stroke="none"/>',
    info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5.5"/><circle cx="12" cy="7.8" r="1" fill="currentColor" stroke="none"/>',
    pencil: '<path d="M4 20l1-4.5L16.5 4a2 2 0 0 1 2.8 0l.7.7a2 2 0 0 1 0 2.8L8.500 19z"/><path d="M14.500 6l3.500 3.500"/>',
    pause: '<path d="M9 5.500v13"/><path d="M15 5.500v13"/>',
    play: '<path d="M8 5.500l10 6.500-10 6.500z"/>',
    bars: '<path d="M5 20V11"/><path d="M12 20V4"/><path d="M19 20v-6"/>',
    eye: '<path d="M2.500 12s3.500-6.500 9.500-6.500 9.500 6.500 9.500 6.500-3.500 6.500-9.500 6.500S2.500 12 2.500 12z"/><circle cx="12" cy="12" r="2.800"/>',
    pin: '<path d="M9 4h6l-1 6 3 3H7l3-3z"/><path d="M12 13v7"/>',
    trash: '<path d="M4.5 7h15"/><path d="M9.5 7V5a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v2"/><path d="M6.5 7l.8 11a2 2 0 0 0 2 1.9h5.4a2 2 0 0 0 2-1.9L17.500 7"/>',
    search: '<circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/>',
    grid: '<rect x="4" y="4" width="6.5" height="6.5" rx="1.6"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="1.6"/><rect x="4" y="13.5" width="6.5" height="6.5" rx="1.6"/><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.6"/>',
    user: '<circle cx="12" cy="8.5" r="3.8"/><path d="M4.5 20a7.5 7.5 0 0 1 15 0"/>',
    expand: '<path d="M14 4h6v6"/><path d="M20 4l-7 7"/><path d="M10 20H4v-6"/><path d="M4 20l7-7"/>',
    check: '<path d="M20 6L9 17l-5-5"/>',
    chevron: '<path d="M6 9l6 6 6-6"/>',
    sliders: '<path d="M4 6h9"/><path d="M17 6h3"/><circle cx="15" cy="6" r="2"/><path d="M4 12h3"/><path d="M11 12h9"/><circle cx="9" cy="12" r="2"/><path d="M4 18h10"/><path d="M18 18h2"/><circle cx="16" cy="18" r="2"/>',
    chat: '<path d="M5 5h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-7l-4.5 3.5V17H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2z"/>',
    reply: '<path d="M9 7l-5 5 5 5"/><path d="M4 12h10a6 6 0 0 1 6 6v1"/>',
    clock: '<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>',
    bell: '<path d="M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 1.5h-15z"/><path d="M10 20.5a2 2 0 0 0 4 0"/>',
    calendar: '<rect x="3.5" y="5" width="17" height="15" rx="2.5"/><path d="M3.5 10h17"/><path d="M8 3v4"/><path d="M16 3v4"/>',
    image: '<rect x="3" y="4" width="18" height="16" rx="3"/><circle cx="9" cy="9.5" r="1.8"/><path d="M21 15.5l-5-5-9 9.5"/>',
    back: '<path d="M15 5l-7 7 7 7"/>',
    rotate: '<path d="M20 12a8 8 0 1 1-2.35-5.65"/><path d="M20 4v5h-5"/>',
    undo: '<path d="M9 14L4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/>',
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

  // ---------- emoji: Twemoji artwork, hosted here, same on every device ----------
  const EMOJI_RE = /(?:[\u{1F1E6}-\u{1F1FF}]{2}|[0-9#*]\uFE0F?\u20E3|\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier}|\u200D\p{Extended_Pictographic})*)/gu;
  function emojiFile(em) {
    const cps = [...em].map((c) => c.codePointAt(0).toString(16));
    return (cps.includes("200d") ? cps : cps.filter((c) => c !== "fe0f")).join("-");
  }
  // The most used ones also come animated (Noto Animated Emoji by Google,
  // CC BY 4.0), small looping files hosted here. They play wherever an
  // emoji is shown, like emotes, unless someone turns them off or their
  // system asks for less motion.
  const ANIM = new Set((
    "1f308 1f31f 1f37f 1f389 1f38a 1f3af 1f3b6 1f3c6 1f410 1f440 1f44b 1f44d 1f44e 1f44f 1f47b 1f47d " +
    "1f47f 1f480 1f48e 1f494 1f496 1f499 1f49a 1f49b 1f49c 1f4a1 1f4a5 1f4a9 1f4aa 1f4ab 1f4af 1f525 " +
    "1f5a4 1f5ff 1f600 1f601 1f602 1f603 1f604 1f605 1f606 1f607 1f608 1f609 1f60a 1f60b 1f60c 1f60d " +
    "1f60e 1f60f 1f610 1f611 1f612 1f613 1f614 1f615 1f616 1f618 1f61b 1f61c 1f61d 1f61e 1f61f 1f620 " +
    "1f621 1f622 1f623 1f624 1f625 1f626 1f628 1f629 1f62a 1f62b 1f62c 1f62d 1f62e-200d-1f4a8 1f62e " +
    "1f62f 1f630 1f631 1f632 1f633 1f634 1f635-200d-1f4ab 1f635 1f636-200d-1f32b-fe0f 1f636 1f637 1f638 " +
    "1f639 1f63a 1f63b 1f63c 1f63f 1f640 1f641 1f642 1f643 1f644 1f648 1f64c 1f64f 1f680 1f90d 1f910 " +
    "1f911 1f913 1f914 1f916 1f917 1f918 1f91e 1f91f 1f920 1f921 1f922 1f923 1f924 1f927 1f928 1f929 " +
    "1f92a 1f92b 1f92c 1f92d 1f92e 1f92f 1f970 1f971 1f973 1f974 1f975 1f976 1f979 1f97a 1f9d0 1f9e1 " +
    "1fae0 1fae1 1fae2 1fae3 1fae4 1fae5 1faf6 2615 26a1 2728 2764-fe0f-200d-1f525 2764 2b50"
  ).split(" "));
  // emojis move for everyone, unless the device asks for less motion
  try { localStorage.removeItem("rc_emoji_still"); } catch {}
  const stillPref = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
  let still = stillPref();
  function setEmojiStill(on) {
    localStorage.setItem("rc_emoji_still", on ? "1" : "0");
    still = stillPref();
    for (const img of document.querySelectorAll("img.emoji[data-anim]")) img.src = still ? img.dataset.still : img.dataset.anim;
  }
  const emojiStill = () => still;
  // An emoji is drawn still unless the animated one was picked. The picker's
  // animated tab adds an invisible separator (U+2063) right after the emoji,
  // which travels with the text, so everyone sees the version that was chosen.
  const ANIM_MARK = "\u2063";
  const animOk = (em) => ANIM.has(emojiFile(String(em).replace(/\u2063/g, "")));
  function emojiImg(em, opts) {
    let anim = !!(opts && opts.anim);
    if (em.endsWith(ANIM_MARK)) { anim = true; em = em.replace(/\u2063/g, ""); }
    const img = document.createElement("img");
    img.className = "emoji";
    img.alt = em;
    img.draggable = false;
    img.loading = "lazy";
    img.decoding = "async";
    const file = emojiFile(em);
    if (anim && ANIM.has(file) && !(opts && opts.still)) {
      img.dataset.anim = `/assets/anim/${file}.webp?v=1`;
      img.dataset.still = `/assets/twemoji/${file}.svg`;
      img.classList.add("anim");
      if (!still) {
        img.onerror = () => { img.onerror = null; img.removeAttribute("data-anim"); img.src = `/assets/twemoji/${file}.svg`; };
        img.src = img.dataset.anim;
        return img;
      }
    }
    // if this one has no artwork, fall back to the plain character
    img.onerror = () => {
      const alt = `/assets/twemoji/${[...em].map((c) => c.codePointAt(0).toString(16)).filter((c) => c !== "fe0f").join("-")}.svg`;
      if (!img.dataset.retry && !img.src.endsWith(alt)) { img.dataset.retry = "1"; img.src = alt; }
      else img.replaceWith(document.createTextNode(em));
    };
    img.src = `/assets/twemoji/${file}.svg`;
    return img;
  }
  // Pictures that show an emoji still until you point at them (the picker,
  // suggestions) wake up under the pointer.
  function emojiWake(img) {
    const file = img.alt && emojiFile(img.alt);
    if (!file || !ANIM.has(file) || still) return;
    if (img.dataset.waking) return;
    const s = img.src, host = img.closest("button") || img;
    img.dataset.waking = "1";
    img.src = `/assets/anim/${file}.webp?v=1`;
    const back = () => { img.src = s; delete img.dataset.waking; host.removeEventListener("pointerleave", back); };
    host.addEventListener("pointerleave", back);
  }
  // Append text to el, with every emoji in it drawn as artwork.
  function emojify(el, text) {
    let last = 0;
    text = String(text);
    const put = (t) => { t = t.replace(/\u2063/g, ""); if (t) el.appendChild(document.createTextNode(t)); };
    for (const m of text.matchAll(EMOJI_RE)) {
      if (m.index > last) put(text.slice(last, m.index));
      const end = m.index + m[0].length;
      const marked = text[end] === ANIM_MARK;
      el.appendChild(emojiImg(m[0], { anim: marked }));
      last = end + (marked ? 1 : 0);
    }
    if (last < text.length) put(text.slice(last));
    return el;
  }

  // ---------- avatars ----------
  function hue(s) {
    let h = 0;
    for (const ch of s) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    return h % 360;
  }
  // a library photo, or a picture found by search ("ov-<id>"), which is relayed
  // through the room server so nobody's browser contacts the picture's own site
  const OV_RE = /^ov-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  const isOv = (n) => OV_RE.test(n || "");
  const picUrl = (n, full) => (isOv(n) ? `${HTTP}/img/${n.slice(3)}${full ? "?full=1" : ""}` : `/assets/photos/${n}.webp`);
  const THEME_IDS = ["curtain", "rome", "nyc"];
  const themeUrl = (t, small) => (isOv(t) ? picUrl(t, !small) : THEME_IDS.includes(t) ? `/assets/themes/${t}${small ? "-s" : ""}.webp` : "");
  const picOk = (n) => typeof n === "string" && /^[a-z0-9-]{1,60}$/.test(n);
  // "owl-3-z150x40y60" is photo owl-3 zoomed to 150% and centred on 40% / 60%
  // a picture's name can carry how it was framed: zoom (z, 100-300), the
  // point it zooms around (x, y in %) and quarter turns (r, 0-3)
  const picParts = (p) => { const m = /^(.*?)(?:-z(\d{3})x(\d{1,3})y(\d{1,3})(?:r([0-3]))?)?$/.exec(p || ""); return { id: m[1], z: m[2] ? Math.max(1, Math.min(3, m[2] / 100)) : 1, x: m[3] ? Math.min(100, +m[3]) : 50, y: m[4] ? Math.min(100, +m[4]) : 50, r: m[5] ? +m[5] : 0 }; };
  const picName = (id, z, x, y, r) => (!id ? "" : (z > 100 || x !== 50 || y !== 50 || r) ? `${id}-z${Math.round(z)}x${Math.round(x)}y${Math.round(y)}${r ? "r" + r : ""}` : id);
  // place a framed picture inside its box exactly the same way everywhere
  function framePic(im, pp) {
    im.style.objectPosition = `${pp.x}% ${pp.y}%`;
    im.style.transformOrigin = `${pp.x}% ${pp.y}%`;
    // a turn spins the whole framed picture around the middle of its box,
    // so the box stays covered whatever point it zooms around
    const s = pp.z > 1 ? ` scale(${pp.z})` : "";
    im.style.transform = pp.r ? `translate(${50 - pp.x}%, ${50 - pp.y}%) rotate(${pp.r * 90}deg) translate(${pp.x - 50}%, ${pp.y - 50}%)${s}` : s.trim();
  }
  // profile banners: a framed picture that fades to black, or a colour wash
  const BANNERS = [
    ["blood", "#5a0d12", "#1a0507"], ["ember", "#7a2a0c", "#1c0b05"], ["rose", "#6b1d3f", "#190811"], ["violet", "#3d1d6b", "#0f0819"],
    ["night", "#13235c", "#060a19"], ["ocean", "#0b4a5a", "#041418"], ["moss", "#1f4a24", "#07140a"], ["gold", "#6b5212", "#1a1405"],
    ["ash", "#3a3639", "#111012"], ["dawn", "#7a3d5c", "#24102a"],
  ];
  const bannerOk = (b) => typeof b === "string" && (/^g\d{1,2}$/.test(b) ? +b.slice(1) < BANNERS.length : picOk(b) && !/^g\d/.test(b));
  function bannerFill(el, banner, name) {
    el.textContent = "";
    el.classList.remove("has-img", "plain");
    el.style.background = "";
    if (bannerOk(banner) && banner[0] === "g") {
      const g = BANNERS[+banner.slice(1)];
      el.style.background = `radial-gradient(120% 140% at 20% 0%, ${g[1]}, ${g[2]} 70%)`;
    } else if (bannerOk(banner)) {
      const pp = picParts(banner);
      const im = document.createElement("img");
      im.className = "banner-pic"; im.alt = ""; im.draggable = false; im.decoding = "async";
      im.addEventListener("error", () => { im.remove(); el.classList.remove("has-img"); });
      im.src = picUrl(pp.id, true);
      framePic(im, pp);
      el.appendChild(im);
      el.classList.add("has-img");
    } else {
      const h = hue(name || "?");
      el.classList.add("plain");
      el.style.background = `radial-gradient(120% 140% at 20% 0%, hsl(${h} 32% 26%), hsl(${h} 30% 9%) 72%)`;
    }
    return el;
  }
  // ---------- speaking rings: green unless someone picked their own ----------
  // A ring is one hex colour, or two joined by "-" for a gradient. Any colour
  // is lifted until it shows against the dark page, so no ring disappears.
  const RING_RE = /^#[0-9a-f]{6}(?:-#[0-9a-f]{6})?$/i;
  const RING_DEFAULT = "#2ec866";
  const RINGS = ["", "#e5383b", "#ff7a45", "#ffd166", "#3ab7ff", "#7b6cff", "#ff5fa2", "#f4f1f2", "#ff5fa2-#7b6cff", "#3ab7ff-#2ec866", "#ffd166-#e5383b", "#7b6cff-#3ab7ff", "#ff7a45-#ff5fa2"];
  function hexToHsl(h) {
    const n = parseInt(h.slice(1), 16), r = (n >> 16 & 255) / 255, g = (n >> 8 & 255) / 255, b = (n & 255) / 255;
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2, d = mx - mn;
    let hh = 0, ss = 0;
    if (d) { ss = d / (1 - Math.abs(2 * l - 1)); hh = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4; hh *= 60; if (hh < 0) hh += 360; }
    return [hh, ss, l];
  }
  function hslToHex(hh, ss, l) {
    const c = (1 - Math.abs(2 * l - 1)) * ss, x = c * (1 - Math.abs((hh / 60) % 2 - 1)), m = l - c / 2;
    const [r, g, b] = hh < 60 ? [c, x, 0] : hh < 120 ? [x, c, 0] : hh < 180 ? [0, c, x] : hh < 240 ? [0, x, c] : hh < 300 ? [x, 0, c] : [c, 0, x];
    return "#" + [r, g, b].map((v) => Math.round((v + m) * 255).toString(16).padStart(2, "0")).join("");
  }
  // lift dark or washed-out colours so the ring always reads on black
  function ringReadable(h) { const [hh, ss, l] = hexToHsl(h); return l >= 0.5 ? h : hslToHex(hh, ss, Math.max(l, ss < 0.2 ? 0.72 : 0.55)); }
  const ringOk = (r) => typeof r === "string" && RING_RE.test(r);
  function ringColors(r) { if (!ringOk(r)) return [RING_DEFAULT, RING_DEFAULT]; const [a, b] = r.toLowerCase().split("-"); return [ringReadable(a), ringReadable(b || a)]; }
  // put a ring's colours on an element as --ring and --ring2 for css to use
  function ringVars(el, r) { const [a, b] = ringColors(r); el.style.setProperty("--ring", a); el.style.setProperty("--ring2", b); return el; }
  const ringCss = (r) => { const [a, b] = ringColors(r); return a === b ? a : `linear-gradient(135deg, ${a}, ${b})`; };
  function avatar(name, cls = "", pic = "") {
    const a = document.createElement("div");
    a.className = "pfp " + cls;
    const h = hue(name);
    a.style.background = `radial-gradient(120% 120% at 30% 20%, hsl(${h} 30% 34%), hsl(${h} 35% 16%))`;
    const letter = document.createElement("span");
    letter.textContent = ([...name][0] || "?").toUpperCase();
    a.appendChild(letter);
    if (picOk(pic)) {
      // a picture from the site's own library; the letter comes back if it can't load
      const im = document.createElement("img");
      im.className = "pfp-pic"; im.alt = ""; im.draggable = false; im.decoding = "async";
      const pp = picParts(pic), clip = document.createElement("span");
      clip.className = "pfp-clip";
      im.addEventListener("error", () => { clip.remove(); a.classList.remove("has-pic"); });
      im.src = picUrl(pp.id);
      framePic(im, pp);
      a.classList.add("has-pic");
      clip.appendChild(im);
      a.appendChild(clip);
    }
    return a;
  }
  // flag + name line
  function nameLine(u, suffix = "") {
    const d = document.createElement("div");
    d.className = "nameline";
    const n = document.createElement("span");
    n.className = "uname";
    n.textContent = u.name + suffix;
    d.appendChild(n);
    const f = flagEl(u.flag);
    if (f) d.appendChild(f);
    return d;
  }

  // ---------- accounts (optional) ----------
  // Without an account you get a temporary handle like "quiet-dial-4821",
  // made here and kept in this browser. Account usernames never have a
  // dash, so a handle can't pass for one. Signed in, the username comes
  // from the server, never from this page.
  const GH_A = "quiet late static low warm slow deep soft still faint clear lunar amber velvet hollow distant gentle midnight hazy dusky silver mellow drowsy sleepy".split(" ");
  const GH_B = "dial wave signal tuner echo band hiss relay tower beacon carrier reverb needle crackle drift static fader knob speaker channel".split(" ");
  function guestHandle() {
    let h = "";
    try { h = localStorage.getItem("rc_guest") || ""; } catch {}
    if (/^[a-z]{3,10}-[a-z]{3,10}-\d{2,4}$/.test(h)) return h;
    const r = crypto.getRandomValues(new Uint32Array(3));
    h = GH_A[r[0] % GH_A.length] + "-" + GH_B[r[1] % GH_B.length] + "-" + (1000 + (r[2] % 9000));
    try { localStorage.setItem("rc_guest", h); } catch {}
    return h;
  }
  const signedInAs = () => { try { const u = localStorage.getItem("rc_acct") || ""; return /^[a-z0-9_]{3,16}$/.test(u) ? u : ""; } catch { return ""; } };
  // the account chip in the top bar of the directory and reading pages
  function accountChip() {
    if (location.pathname.startsWith("/account/")) return;
    const bar = document.querySelector(".top .top-right");
    if (!bar || !bar.querySelector(".online") || bar.querySelector(".acct-chip")) return;
    if (!document.getElementById("acct-chip-css")) {
      const st = document.createElement("style");
      st.id = "acct-chip-css";
      st.textContent = ".acct-chip{display:inline-flex;align-items:center;gap:.35rem;height:30px;padding:0 .75rem;margin-left:.6rem;border-radius:999px;border:1px solid var(--line);color:var(--text-2);text-decoration:none;font-size:.8rem;font-weight:600;transition:color .14s,border-color .14s,background .14s}" +
        ".acct-chip:hover{color:var(--text);border-color:rgba(255,255,255,.2);background:rgba(255,255,255,.03)}.acct-chip .u{text-transform:none}" +
        "@media (max-width:520px){.acct-chip .t{display:none}.acct-chip{padding:0 .55rem}}";
      document.head.appendChild(st);
    }
    const a = document.createElement("a");
    a.className = "acct-chip";
    a.href = "/account/";
    const u = signedInAs();
    a.appendChild(icon("user", 15));
    const t = document.createElement("span");
    if (u) { t.className = "u"; t.textContent = "@" + u; a.title = "your account"; }
    else { t.className = "t"; t.textContent = "sign in"; a.setAttribute("aria-label", "sign in or create an account"); }
    a.appendChild(t);
    bar.appendChild(a);
  }

  // ---------- lobby socket: online count + rooms ----------
  const listeners = new Set();
  let lastLobby = null;
  function onLobby(fn) {
    listeners.add(fn);
    if (lastLobby) fn(lastLobby);
  }
  let skew = 0; // server clock minus this device's clock
  // A number that rolls to its new value, digit by digit: up when it grows,
  // down when it shrinks.
  function roll(el, val) {
    const s = String(val), old = el.dataset.v;
    if (old === s) return;
    el.dataset.v = s;
    if (old === undefined || matchMedia("(prefers-reduced-motion: reduce)").matches) { el.textContent = s; return; }
    const up = Number(s) >= Number(old);
    const pad = old.padStart(s.length, " ");
    el.textContent = "";
    [...s].forEach((ch, i) => {
      const d = document.createElement("span");
      d.className = "roll-d";
      if (pad[i] !== ch) {
        d.classList.add(up ? "up" : "down");
        const a = document.createElement("span");
        a.className = "roll-out";
        a.textContent = pad[i] === " " ? "" : pad[i];
        const b = document.createElement("span");
        b.className = "roll-in";
        b.textContent = ch;
        b.style.animationDelay = a.style.animationDelay = (s.length - 1 - i) * 40 + "ms";
        d.append(a, b);
      } else d.textContent = ch;
      el.appendChild(d);
    });
  }
  // Rough location from the server (country and continent only), used here in
  // the browser to order "for you". It is never saved.
  let you = { country: "", continent: "" };
  let lobbyWs = null, watching = false;
  // Tell the server when the channel list is on screen, so channels only send
  // live "who's talking" updates while someone can see them.
  function setWatching(on) {
    if (on === watching) return;
    watching = on;
    if (lobbyWs && lobbyWs.readyState === 1) lobbyWs.send(JSON.stringify({ t: "watch", on }));
  }
  // If the live connection can't open (some networks and browsers block it),
  // the list is fetched over plain HTTP instead, every 20 seconds, until the
  // live connection comes back.
  let lobbyPoll = null, lobbyLive = false;
  function takeLobby(m) {
    if (!m || m.t !== "lobby") return;
    lastLobby = m;
    if (m.now) skew = m.now - Date.now();
    for (const el of document.querySelectorAll("[data-online]")) roll(el, m.online);
    for (const fn of listeners) fn(m);
  }
  async function pollLobby() {
    if (lobbyLive || document.hidden) return;
    try { const r = await fetch(HTTP + "/rooms", { cache: "no-store" }); if (r.ok && !lobbyLive) takeLobby(await r.json()); } catch {}
  }
  function startPoll() {
    if (lobbyPoll || lobbyLive) return;
    pollLobby();
    lobbyPoll = setInterval(pollLobby, 20000);
  }
  function stopPoll() { clearInterval(lobbyPoll); lobbyPoll = null; }
  function connectLobby(delay = 1000) {
    if (!WS) return;
    if (!lastLobby) setTimeout(() => { if (!lastLobby && !lobbyLive) startPoll(); }, 3500);
    let ws;
    try { ws = new WebSocket(WS + "/lobby"); } catch { startPoll(); return; }
    lobbyWs = ws;
    let ping;
    ws.onopen = () => { lobbyLive = true; stopPoll(); ping = setInterval(() => ws.readyState === 1 && ws.send('{"t":"ping"}'), 25000); delay = 1000; if (watching) ws.send('{"t":"watch","on":true}'); };
    ws.onmessage = (ev) => {
      let m;
      try { m = JSON.parse(ev.data); } catch { return; }
      if (m.t === "you") { you = { country: m.country || "", continent: m.continent || "" }; if (lastLobby) for (const fn of listeners) fn(lastLobby); return; }
      takeLobby(m);
    };
    ws.onclose = () => {
      clearInterval(ping);
      if (lobbyLive) { lobbyLive = false; }
      startPoll();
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
  // each category has its own page, so search engines can list them
  const CAT_SLUGS = { foryou: "for-you", "Just Chatting": "just-chatting", Debate: "debate" };
  const catHref = (v) => "/channels/" + (CAT_SLUGS[v] || "for-you") + "/";
  const catFromPath = (path) => { const m = /^\/channels\/([a-z-]+)\/?$/.exec(path || ""); if (!m) return ""; return Object.keys(CAT_SLUGS).find((k) => CAT_SLUGS[k] === m[1]) || ""; }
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
    a.className = "room-card" + (r.listeners > 0 ? " is-live" : "") + (r.isNew ? " is-new" : "");
    a.dataset.code = r.code;
    // every card has its own way of answering the pointer, picked from its code
    a.classList.add("hv-" + (hue(r.code || "") % 6));
    const fx = document.createElement("span"); fx.className = "rc-fx"; fx.setAttribute("aria-hidden", "true");
    a.href = `/channel/${encodeURIComponent(r.code)}/`;
    if (themeUrl(r.theme, true)) { a.classList.add("has-theme"); a.style.setProperty("--card-img", `url("${themeUrl(r.theme, true)}")`); }

    const info = document.createElement("div");
    info.className = "rc-info";
    const top = document.createElement("div");
    top.className = "room-top";
    const fm = document.createElement("span");
    fm.className = "rc-fm";
    fm.textContent = r.fm ? `${r.fm} fm` : "fm";
    top.appendChild(fm);
    if (r.category) { const cc = document.createElement("span"); cc.className = "rc-cat"; cc.textContent = r.category.toLowerCase(); top.appendChild(cc); }
    if (r.isNew) { const nb = document.createElement("span"); nb.className = "rc-new"; nb.textContent = "new channel"; top.appendChild(nb); }
    else if (r.why) { const wb = document.createElement("span"); wb.className = "rc-why"; wb.textContent = r.why; top.appendChild(wb); }
    const t = document.createElement("div");
    t.className = "room-title";
    emojify(t, r.title || "");
    t.title = r.title;
    const meta = document.createElement("div");
    meta.className = "room-meta";
    if (r.liveSince) {
      const up = document.createElement("span");
      const lbl = document.createElement("span");
      lbl.dataset.since = r.liveSince;
      lbl.textContent = uptime(r.liveSince);
      up.append(lbl);
      meta.appendChild(up);
    }
    if (r.flags && r.flags.length) {
      const fl = document.createElement("span");
      fl.className = "flags";
      r.flags.slice(0, 6).forEach((c) => { const f = flagEl(c); if (f) fl.appendChild(f); });
      meta.appendChild(fl);
    }
    info.append(top, t, meta);

    // Who's talking: a few listeners' pictures stacked on the left, then the
    // host (or hosts, side by side as one group, names joined with "&"),
    // then the other speakers as a small stack.
    const cast = document.createElement("div");
    cast.className = "room-cast";
    const ppl = r.people || [];
    const host = ppl.find((p) => p.owner) || ppl.find((p) => p.host);
    const cohosts = ppl.filter((p) => p.host && p !== host).slice(0, 2);
    const others = ppl.filter((p) => p !== host && !cohosts.includes(p) && p.stage);
    const crowd = (r.crowd || []).slice(0, 3);
    const face = (p, cls) => { const av = avatar(p.name, cls + (p.talk ? " talking" : ""), p.pic); if (p.talk) ringVars(av, p.ring); av.title = p.name; return av; };
    if (host) {
      const hosts = [host, ...cohosts];
      const h = document.createElement("div");
      h.className = "cast-host" + (hosts.length > 1 ? " many" : "");
      if (crowd.length) {
        const cr = document.createElement("div");
        cr.className = "cast-crowd";
        cr.title = `${r.audience ?? r.listeners} listening`;
        crowd.forEach((p) => cr.appendChild(avatar(p.name, "cast-pfp crowd", p.pic)));
        h.appendChild(cr);
      }
      const pics = document.createElement("div");
      pics.className = "cast-hosts";
      hosts.forEach((p) => pics.appendChild(face(p, "cast-pfp big")));
      const who = document.createElement("div");
      who.className = "cast-who";
      let names;
      if (hosts.length === 1) names = nameLine(host);
      else {
        names = document.createElement("div");
        names.className = "nameline cast-names";
        hosts.forEach((p, i) => {
          if (i) { const amp = document.createElement("span"); amp.className = "cast-amp"; amp.textContent = i === hosts.length - 1 ? " & " : ", "; names.appendChild(amp); }
          const n = document.createElement("span"); n.className = "uname"; n.textContent = p.name; names.appendChild(n);
        });
      }
      const role = document.createElement("span");
      role.className = "cast-role";
      role.textContent = hosts.length > 1 ? "hosts" : "host";
      who.append(names, role);
      h.append(pics, who);
      cast.appendChild(h);
    }
    if (others.length) {
      const row = document.createElement("div");
      row.className = "cast-others";
      others.slice(0, 5).forEach((p) => row.appendChild(face(p, "cast-pfp")));
      cast.appendChild(row);
    }

    const side = document.createElement("div");
    side.className = "rc-side";
    const count = document.createElement("span");
    count.className = "rc-count";
    count.textContent = `${r.audience ?? r.listeners} listening`;
    const join = document.createElement("span");
    join.className = "btn primary rc-join";
    join.append(icon("volume", 16), document.createTextNode(" tune in"));
    side.append(count, join);

    a.append(info, cast, side, fx);
    return a;
  }
  // ---------- channel browser: categories, search, order, new channels ----------
  const SORTS = [
    ["trending", "trending", "channels that are pulling people in and keeping them"],
    ["marathon", "longest running", "on air the longest without a break"],
    ["gems", "hidden gems", "the quietest rooms first"],
  ];
  const ORDER = {
    trending: (a, b) => (b.trend || 0) - (a.trend || 0) || b.listeners - a.listeners || b.createdAt - a.createdAt,
    buzzing: (a, b) => (b.activity || 0) - (a.activity || 0) || b.speakers - a.speakers || b.listeners - a.listeners,
    marathon: (a, b) => (a.liveSince || Infinity) - (b.liveSince || Infinity),
    gems: (a, b) => a.listeners - b.listeners || b.createdAt - a.createdAt,
  };
  // ---------- for you ----------
  // Worked out in this browser from the public list plus your own rough
  // location (country and continent). Three things count:
  //  near:      people listening from your country, then your continent
  //  trending:  who's there, who's arriving, how lively it is (on a soft scale
  //             so the biggest channel doesn't always win)
  //  discovery: small and new channels get a lift so they get found
  // A little per-visit shuffle keeps the list from looking the same for everyone.
  const seed = Math.random().toString(36).slice(2);
  function jitter(code) {
    let h = 2166136261;
    for (const ch of seed + code) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619); }
    return ((h >>> 0) % 1000) / 1000;
  }
  function forYou(rooms) {
    const now = Date.now() + skew;
    for (const r of rooms) {
      const g = r.geo || { c: [], k: [] };
      const total = Math.max(1, r.listeners || 0);
      const mine = you.country ? ((g.c || []).find((e) => e[0] === you.country) || [0, 0])[1] : 0;
      const cont = you.continent ? ((g.k || []).find((e) => e[0] === you.continent) || [0, 0])[1] : 0;
      const near = (mine ? 3 + 4 * (mine / total) : 0) + (cont ? 1.5 * (cont / total) : 0);
      const trend = Math.log2(1 + Math.max(0, r.trend || 0)) * 2;
      const live = (r.people || []).some((p) => p.talk) ? 1.2 : 0;
      const age = r.createdAt ? now - r.createdAt : Infinity;
      const small = r.listeners > 0 && r.listeners <= 4 && (r.activity || 0) >= 1 ? 1.6 : 0;
      const fresh = age < 20 * 60000 ? 1.4 : 0;
      r.fy = near + trend + live + small + fresh + jitter(r.code) * 1.2;
      r.why = mine ? "near you" : trend >= 6 && (r.trend || 0) > (r.listeners || 0) ? "rising" : small || fresh ? "worth a listen" : cont && cont / total >= 0.5 ? "your side of the world" : "";
    }
    return rooms.sort((a, b) => b.fy - a.fy);
  }

  const NEW_MS = 180000, NEW_MIN_MS = 45000;
  // A channel is "new" for three minutes. With more than two new at once the
  // window shrinks to share the spotlight (never under 45 seconds).
  function markNew(rooms) {
    const now = Date.now() + skew;
    const fresh = rooms.filter((r) => r.createdAt && now - r.createdAt < NEW_MS);
    const win = fresh.length > 2 ? Math.max(NEW_MIN_MS, (NEW_MS * 2) / fresh.length) : NEW_MS;
    for (const r of rooms) r.isNew = !!r.createdAt && now - r.createdAt < win;
  }
  // ---------- smart search ----------
  // Runs in this browser over the public list only (private channels are
  // never listed). Forgiving: typos, half-typed words, any word order,
  // accents, emoji by name, a few everyday synonyms, initials ("lnt" for
  // "late night talk") and frequencies written any way ("98.7", "987",
  // "98 7", "fm 98"). Best matches first, with a small lift for channels
  // that are busy and talking right now.
  const EMO_WORDS = { "🎵": "music", "🎶": "music", "🎧": "music headphones", "🎤": "mic sing karaoke", "🎸": "guitar music rock", "🎹": "piano music", "🥁": "drums music", "🎮": "games gaming", "🕹": "games gaming retro", "⚽": "soccer football sports", "🏀": "basketball sports", "🏈": "football sports", "📚": "books study", "📖": "books reading", "✏": "study", "💻": "tech coding", "🤖": "ai robot tech", "🎨": "art", "🎬": "movies film", "📺": "tv shows", "🍕": "food pizza", "🍔": "food", "☕": "coffee chill", "🌙": "night late", "🌃": "night late city", "😴": "sleep night", "🔥": "fire hot", "💯": "hundred", "😂": "funny laugh", "🤣": "funny laugh", "💀": "dead funny", "❤": "love heart", "💔": "heartbreak sad", "😭": "cry sad", "🙏": "pray faith", "⛪": "church faith", "🕌": "mosque faith", "🌍": "world", "🌎": "world", "🌏": "world", "🗳": "politics vote", "⚖": "law justice debate", "🧠": "brain think", "💬": "chat talk", "🗣": "talk speak debate", "👋": "hello hi", "🎉": "party", "🥳": "party", "🍻": "drinks bar", "🌿": "nature chill", "🧘": "calm meditation", "🎙": "podcast mic", "📻": "radio", "📰": "news", "✨": "sparkle", "👻": "ghost spooky", "🎃": "halloween spooky", "🎄": "christmas", "🏳️‍🌈": "pride lgbt" };
  let emoNames = null;
  function emojiWords(s) {
    return s.replace(EMOJI_RE, (e) => {
      const base = e.replace(/[️\u{1F3FB}-\u{1F3FF}]/gu, "");
      let w = EMO_WORDS[e] || EMO_WORDS[base] || "";
      if (!w && window.RC_EMOJI) {
        if (!emoNames) { emoNames = new Map(); for (const x of window.RC_EMOJI.list) if (!emoNames.has(x[0])) emoNames.set(x[0], (x[1] + " " + x[2]).replace(/_/g, " ")); }
        w = emoNames.get(e) || emoNames.get(base) || "";
      }
      return " " + w + " ";
    });
  }
  const norm = (x) => emojiWords(String(x || "")).toLowerCase().normalize("NFKD").replace(/\p{M}+/gu, "").replace(/&/g, " and ").replace(/['’]/g, "").replace(/[^a-z0-9. ]+/g, " ").replace(/\s+/g, " ").trim();
  const STOP = new Set(["the", "a", "an", "of", "to", "in", "on", "for", "and", "with", "channel", "channels", "room", "rooms", "fm", "radio", "stream", "live"]);
  const SYN_GROUPS = [
    "music songs song tunes dj beats playlist mix rap hiphop rock jazz lofi singing sing karaoke",
    "debate debates argue argument arguing discuss discussion opinions versus vs",
    "chill chat chatting hangout hang talk talking vibes vibe relax lounge yap convo conversation",
    "games game gaming gamer play playing videogames",
    "sports sport football soccer basketball nba nfl",
    "news politics political world election",
    "study studying homework school learn learning class exam",
    "night late latenight midnight insomnia sleep",
    "podcast show interview",
    "funny comedy jokes laugh memes",
    "tech coding code programming dev developer computers ai software",
    "art drawing design creative",
    "movies movie film films cinema tv series",
    "books book reading",
    "food cooking recipes",
    "help advice support vent",
    "language languages english spanish french practice",
    "questions question ask ama qna",
    "faith religion church god bible",
    "love dating relationships",
  ].map((g) => g.split(" "));
  const SYN = new Map();
  for (const g of SYN_GROUPS) for (const w of g) SYN.set(w, (SYN.get(w) || []).concat(g.filter((x) => x !== w)));
  // how many letters apart two words are (swapped neighbours count as one)
  function dist(a, b, max) {
    if (Math.abs(a.length - b.length) > max) return max + 1;
    let p2 = null, p = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
      const c = [i];
      let low = i;
      for (let j = 1; j <= b.length; j++) {
        let v = Math.min(p[j] + 1, c[j - 1] + 1, p[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
        if (p2 && i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, p2[j - 2] + 1);
        c.push(v);
        if (v < low) low = v;
      }
      if (low > max) return max + 1;
      p2 = p; p = c;
    }
    return p[b.length];
  }
  const slack = (n) => (n <= 3 ? (n === 3 ? 1 : 0) : n <= 5 ? 1 : n <= 8 ? 2 : 3);
  // spelled the way it sounds ("nite" and "night", "filosofy" and "philosophie")
  const sounds = (w) => w.replace(/ph/g, "f").replace(/ck|q/g, "k").replace(/gh/g, "").replace(/z/g, "s").replace(/y/g, "i").replace(/([a-z])\1+/g, "$1").replace(/(.{3,})e$/, "$1");
  let fitMemo = new Map();
  function wordFit(q, w) {
    const key = q + "|" + w;
    let r = fitMemo.get(key);
    if (r === undefined) { r = wordFit1(q, w); fitMemo.set(key, r); }
    return r;
  }
  function wordFit1(q, w) {
    const v = spellFit(q, w);
    if (v >= 0.8 || q.length < 3) return v;
    const a = sounds(q), b = sounds(w);
    if (a === b) return Math.max(v, 0.86);
    const k = a.length === 3 && a[0] !== b[0] ? 0 : slack(a.length);
    const d = k ? dist(a, b, k) : k + 1;
    return d <= k ? Math.max(v, 0.78 - d * (0.45 / (k + 1))) : v;
  }
  // how well one typed word fits one word of a channel (0 to 1)
  function spellFit(q, w) {
    if (q === w) return 1;
    if (w.startsWith(q)) return q.length >= 2 ? 0.92 - Math.min(0.12, (w.length - q.length) * 0.015) : 0.5;
    if (q.length >= 4 && q.startsWith(w) && w.length >= 3) return 0.78;
    if (q.length >= 3 && w.includes(q)) return 0.66;
    // a three-letter word only forgives a slip after its first letter
    const k = q.length === 3 && q[0] !== w[0] ? 0 : slack(q.length);
    if (!k) return 0;
    const d = dist(q, w, k);
    if (d <= k) return 0.84 - d * (0.5 / (k + 1));
    // a typo in a word still being typed ("musci" for "musical")
    if (w.length > q.length && q.length >= 4) {
      const pd = dist(q, w.slice(0, q.length), 1);
      if (pd <= 1) return 0.6;
    }
    return 0;
  }
  const searchIdx = new Map();
  function roomIndex(r) {
    const key = [r.code, r.title, r.desc, r.category, (r.roles || []).join(","), (r.people || []).map((p) => p.name).join(",")].join("|");
    const c = searchIdx.get(r.code);
    if (c && c.key === key) return c;
    const title = norm(r.title);
    const tw = title.split(" ").filter(Boolean);
    const field = (s, weight) => { const t = norm(s); return { weight, words: t.split(" ").filter(Boolean), flat: t.replace(/ /g, "") }; };
    const fields = [
      { weight: 1, words: tw, flat: title.replace(/ /g, "") },
      field((r.people || []).map((p) => p.name).join(" "), 0.82),
      field(r.category, 0.72),
      field((r.roles || []).join(" "), 0.6),
      field(r.desc, 0.55),
    ];
    const out = { key, title, initials: tw.map((w) => w[0]).join(""), fields, fm: String(r.fm || "").replace(/[^0-9]/g, "") };
    searchIdx.set(r.code, out);
    return out;
  }
  function tokenFit(q, ix) {
    let best = 0;
    for (const f of ix.fields) {
      if (!f.words.length) continue;
      let s = 0;
      for (const w of f.words) { const v = wordFit(q, w); if (v > s) s = v; if (s === 1) break; }
      // words run together or split apart ("latenight", "dj set" in "djset")
      if (s < 0.7 && q.length >= 4 && f.flat.includes(q)) s = 0.7;
      if (s < 0.7) for (const y of SYN.get(q) || []) for (const w of f.words) { const v = (y === w ? 1 : w.startsWith(y) && y.length >= 3 ? 0.9 : 0) * 0.76; if (v > s) s = v; }
      if (s * f.weight > best) best = s * f.weight;
    }
    return best;
  }
  function queryOf(raw) {
    const q = norm(raw);
    const all = q.split(" ").filter(Boolean);
    const digits = q.replace(/[^0-9]/g, "");
    const numeric = /^[0-9. ]+$/.test(q.replace(/\bfm\b/g, "").trim()) && digits.length > 0;
    let words = all.filter((w) => !STOP.has(w) && !/^[0-9.]+$/.test(w));
    if (!words.length && !numeric) words = all.filter((w) => !/^[0-9.]+$/.test(w));
    return { q, words, digits, numeric, nums: all.filter((w) => /^[0-9][0-9.]*$/.test(w)).map((w) => w.replace(/\./g, "")) };
  }
  function scoreRoom(r, Q) {
    const ix = roomIndex(r);
    let score = 0;
    if (Q.numeric) {
      // a frequency, however it was typed
      if (ix.fm && ix.fm.startsWith(Q.digits)) score = 1.6 - Math.min(0.3, (ix.fm.length - Q.digits.length) * 0.1);
      else if (ix.title.includes(Q.q)) score = 0.6;
      else return 0;
    } else {
      if (!Q.words.length) return 0;
      const fits = Q.words.map((w) => tokenFit(w, ix));
      const hit = fits.filter((v) => v >= 0.45).length;
      // every word should land somewhere; with three or more words, one may miss
      if (hit < Q.words.length - (Q.words.length >= 3 ? 1 : 0)) {
        // initials: "lnt" finds "late night talk"
        if (Q.words.length === 1 && Q.words[0].length >= 2 && ix.initials.length >= 2 && ix.initials.startsWith(Q.words[0])) score = 0.7;
        else return 0;
      } else {
        score = fits.reduce((a, b) => a + b, 0) / Q.words.length;
      }
      const phrase = Q.words.join(" ");
      if (phrase.length >= 2 && ix.title.startsWith(phrase)) score += 0.45;
      else if (phrase.length >= 3 && ix.title.includes(phrase)) score += 0.3;
      if (Q.nums.length && ix.fm && Q.nums.some((n) => ix.fm.startsWith(n))) score += 0.5;
    }
    // busy and talking channels lift a little among equals
    const live = (r.people || []).some((p) => p.talk) ? 0.06 : 0;
    return score + live + Math.min(0.12, Math.log2(1 + (r.listeners || 0)) * 0.03);
  }
  function searchRooms(rooms, raw) {
    const Q = queryOf(raw);
    if (!Q.words.length && !Q.numeric) return rooms;
    if (fitMemo.size > 50000) fitMemo = new Map();
    const out = [];
    for (const r of rooms) { const s = scoreRoom(r, Q); if (s >= 0.42) out.push([s, r]); }
    return out.sort((a, b) => b[0] - a[0] || (b[1].listeners || 0) - (a[1].listeners || 0)).map((x) => x[1]);
  }
  // "did you mean": swap each word that fits nothing for the nearest word
  // any listed channel uses, and offer it only if it finds something
  function didYouMean(rooms, raw) {
    const Q = queryOf(raw);
    if (!Q.words.length || Q.numeric) return "";
    const vocab = new Set();
    for (const r of rooms) for (const f of roomIndex(r).fields) for (const w of f.words) if (w.length >= 2 && !/^[0-9.]+$/.test(w)) vocab.add(w);
    let changed = false;
    const fixed = Q.words.map((q) => {
      if (vocab.has(q)) return q;
      let best = q, bd = Math.max(2, Math.ceil(q.length * 0.5)) + 1;
      for (const w of vocab) {
        if (Math.abs(w.length - q.length) > bd) continue;
        const d = dist(q, w, bd - 1);
        // share the first letter or most letters, so it is a real guess
        if (d < bd && (w[0] === q[0] || d <= 1)) { bd = d; best = w; }
      }
      if (best !== q) changed = true;
      return best;
    });
    if (!changed) return "";
    const s = fixed.join(" ");
    return searchRooms(rooms, s).length ? s : "";
  }
  // ---------- scheduled shows ----------
  // A host puts a show on the schedule; it waits in an "upcoming" row with a
  // countdown. "remind me" asks this browser for a notification at start time
  // (and when the host goes live); "add to calendar" gives a calendar file.
  // Nothing is sent anywhere but a count of who wants a reminder.
  const SHOW_EARLY = 30 * 60000;
  const store = (k) => { try { return JSON.parse(localStorage.getItem(k) || "{}") || {}; } catch { return {}; } };
  const keep = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} };
  async function showOp(op, body) {
    const res = await fetch(HTTP + "/shows/" + op, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "that didn't work. try again");
    return data;
  }
  async function scheduleShow(title, category, at) {
    const d = await showOp("create", { title, category, at });
    const mine = store("rc_shows"); mine[d.id] = d.token; keep("rc_shows", mine);
    try { pollLobby(); } catch {}
    return d;
  }
  const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
  const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
  function clockOf(d) {
    let h = d.getHours(); const m = d.getMinutes(), pm = h >= 12;
    h = h % 12 || 12;
    try {
      // follow this device's own clock style (24 hour where people use it)
      if (!/[ap]m/i.test(new Intl.DateTimeFormat(undefined, { hour: "numeric" }).format(d))) return `${String(d.getHours()).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
    } catch {}
    return `${h}${m ? ":" + String(m).padStart(2, "0") : ""} ${pm ? "pm" : "am"}`;
  }
  function whenOf(at) {
    const d = new Date(at), now = new Date(Date.now() + skew);
    const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
    const diff = Math.round((day(d) - day(now)) / 86400000);
    const dname = diff === 0 ? "today" : diff === 1 ? "tomorrow" : diff < 7 ? DAYS[d.getDay()] : `${DAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]}`;
    return `${dname}, ${clockOf(d)}`;
  }
  function countdown(at) {
    let s = Math.round((at - (Date.now() + skew)) / 1000);
    if (s <= 0) return "starting now";
    const d = Math.floor(s / 86400); s -= d * 86400;
    const h = Math.floor(s / 3600); s -= h * 3600;
    const m = Math.floor(s / 60); s -= m * 60;
    if (d) return `in ${d}d ${h}h`;
    if (h) return `in ${h}h ${String(m).padStart(2, "0")}m`;
    return `in ${m}m ${String(s).padStart(2, "0")}s`;
  }
  function icsFor(s) {
    const z = (t) => new Date(t).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
    const esc = (t) => String(t).replace(/[\;,]/g, (c) => "\\" + c).replace(/\n/g, " ");
    const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//radiochan//shows//EN", "CALSCALE:GREGORIAN", "BEGIN:VEVENT",
      `UID:${s.id}@radiochan.com`, `DTSTAMP:${z(Date.now())}`, `DTSTART:${z(s.at)}`, `DTEND:${z(s.at + 3600000)}`,
      `SUMMARY:${esc(s.title)} on radiochan`, `DESCRIPTION:${esc("a live show on radiochan. it shows up at the top of the channel list when it starts.")}`,
      "URL:https://www.radiochan.com/channels/", "BEGIN:VALARM", "TRIGGER:-PT10M", "ACTION:DISPLAY", `DESCRIPTION:${esc(s.title)} starts in 10 minutes`, "END:VALARM", "END:VEVENT", "END:VCALENDAR"];
    const blob = new Blob([lines.join("\r\n") + "\r\n"], { type: "text/calendar" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = (slugOfShow(s.title) || "show") + ".ics";
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  }
  const slugOfShow = (t) => String(t || "").toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40);
  const chanHref = (s) => `/channel/${s.code}/`;
  // reminders: kept in this browser only
  function notify(title, body, href) {
    if (!("Notification" in window) || Notification.permission !== "granted") return false;
    try {
      const n = new Notification(title, { body, icon: "/assets/icon3-192.png", tag: "rc-show-" + href });
      n.onclick = () => { window.focus(); if (href) location.href = href; n.close(); };
      return true;
    } catch { return false; }
  }
  function checkReminders() {
    const rem = store("rc_remind");
    if (!Object.keys(rem).length) return;
    const now = Date.now() + skew;
    const up = (lastLobby && lastLobby.upcoming) || [];
    let changed = false;
    for (const [id, r] of Object.entries(rem)) {
      const s = up.find((x) => x.id === id);
      if (s && s.live && r.fired !== "live") {
        notify(`${s.title} is live`, "tap to tune in on radiochan", chanHref(s));
        r.fired = "live"; changed = true;
      } else if (!r.fired && now >= r.at - 60000) {
        notify(`${r.title} is starting`, "on radiochan", "/channels/");
        r.fired = "time"; changed = true;
      }
      if (now > r.at + 3 * 3600000 || (lastLobby && !s && now > r.at)) { delete rem[id]; changed = true; }
    }
    if (changed) keep("rc_remind", rem);
  }
  setInterval(checkReminders, 15000);
  onLobby(() => checkReminders());

  function renderUpcoming(el, opts = {}) {
    let data = [];
    const draw = () => {
      const q = opts.search ? opts.search.value.trim() : "";
      const cat = opts.category ? opts.category() : "";
      let xs = data.filter((s) => !cat || s.category === cat);
      if (q) xs = searchRooms(xs.map((s) => ({ ...s, code: "show:" + s.id, people: [] })), q).map((x) => data.find((s) => s.id === x.id));
      el.hidden = !xs.length;
      if (!xs.length) { el.textContent = ""; return; }
      const mine = store("rc_shows"), rem = store("rc_remind");
      const head = document.createElement("div");
      head.className = "up-head";
      head.innerHTML = '<span class="up-label">upcoming</span>';
      const strip = document.createElement("div");
      strip.className = "up-strip";
      for (const s of xs) strip.appendChild(showCard(s, !!mine[s.id], !!rem[s.id]));
      const was = el.querySelector(".up-strip");
      const scroll = was ? was.scrollLeft : 0;
      el.replaceChildren(head, strip);
      strip.scrollLeft = scroll;
      tick();
    };
    function showCard(s, own, reminded) {
      const c = document.createElement(s.live ? "a" : "div");
      c.className = "up-card" + (s.live ? " live" : "") + (own ? " own" : "");
      c.dataset.id = s.id;
      if (s.live) c.href = chanHref(s);
      const when = document.createElement("div");
      when.className = "up-when";
      const t = document.createElement("span"); t.className = "up-time"; t.textContent = s.live ? "live now" : whenOf(s.at);
      const n = document.createElement("span"); n.className = "up-count"; n.dataset.at = s.at;
      if (!s.live) n.textContent = countdown(s.at);
      when.append(t, n);
      const title = document.createElement("div");
      title.className = "up-title";
      emojify(title, s.title);
      title.title = s.title;
      const foot = document.createElement("div");
      foot.className = "up-foot";
      if (s.category) foot.appendChild(catChip(s.category));
      if (s.reminders) { const w = document.createElement("span"); w.className = "up-waiting"; w.textContent = `${s.reminders} waiting`; foot.appendChild(w); }
      const acts = document.createElement("div");
      acts.className = "up-acts";
      const btn = (cls, ico, label, title, fn) => {
        const b = document.createElement("button");
        b.type = "button"; b.className = "up-btn " + cls; b.title = title; b.setAttribute("aria-label", title);
        b.append(icon(ico, 14));
        if (label) b.append(document.createTextNode(label));
        b.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); fn(b); });
        return b;
      };
      if (s.live) {
        const go = document.createElement("span"); go.className = "up-btn primary"; go.textContent = "tune in"; acts.appendChild(go);
      } else if (own) {
        const early = s.at - SHOW_EARLY;
        const go = btn("primary go", "radio", "go live", "go live now", (b) => goLive(s, b));
        go.dataset.from = early;
        acts.append(go, btn("ghost x", "x", "", "cancel this show", (b) => cancel(s, b)));
      } else {
        acts.append(
          btn("remind" + (reminded ? " on" : ""), reminded ? "check" : "bell", reminded ? "reminding you" : "remind me", reminded ? "stop the reminder" : "remind me when it starts", (b) => remind(s, b)),
          btn("ghost cal", "calendar", "", "add to calendar", () => icsFor(s)),
        );
      }
      foot.appendChild(acts);
      c.append(when, title, foot);
      return c;
    }
    async function remind(s, b) {
      const rem = store("rc_remind");
      const on = !rem[s.id];
      if (on) {
        if ("Notification" in window && Notification.permission === "default") { try { await Notification.requestPermission(); } catch {} }
        rem[s.id] = { title: s.title, at: s.at };
      } else delete rem[s.id];
      keep("rc_remind", rem);
      if (on && (!("Notification" in window) || Notification.permission === "denied")) {
        // no notifications here, so the calendar does the reminding
        icsFor(s);
      }
      draw();
      try { await showOp("remind", { id: s.id, on }); } catch {}
    }
    async function goLive(s, b) {
      if (Date.now() + skew < s.at - SHOW_EARLY) return;
      b.disabled = true;
      try {
        const room = await createRoom(s.title, s.category, false);
        try { await showOp("live", { id: s.id, token: store("rc_shows")[s.id], code: room.code }); } catch {}
        location.href = `/channel/${room.code}/`;
      } catch (err) { b.disabled = false; b.title = err.message; alert(err.message); }
    }
    async function cancel(s, b) {
      b.disabled = true;
      try {
        await showOp("cancel", { id: s.id, token: store("rc_shows")[s.id] });
        const mine = store("rc_shows"); delete mine[s.id]; keep("rc_shows", mine);
        data = data.filter((x) => x.id !== s.id); draw();
      } catch (err) { b.disabled = false; alert(err.message); }
    }
    function tick() {
      const now = Date.now() + skew;
      for (const n of el.querySelectorAll(".up-count[data-at]")) if (n.textContent) n.textContent = countdown(+n.dataset.at);
      for (const g of el.querySelectorAll(".up-btn.go")) {
        const ok = now >= +g.dataset.from;
        g.disabled = !ok;
        g.title = ok ? "go live now" : `you can go live from ${clockOf(new Date(+g.dataset.from))}`;
      }
    }
    setInterval(() => { if (!el.hidden && !document.hidden) tick(); }, 1000);
    onLobby((m) => {
      const next = m.upcoming || [];
      const sig = JSON.stringify(next);
      if (sig === el._sig) return;
      el._sig = sig; data = next; draw();
    });
    if (opts.search) opts.search.addEventListener("input", draw);
  }
  // opts: { search: <input>, sortEl: <div>, current: () => code of the channel this tab is in, onCurrent: fn }
  // everything a card shows, so an unchanged channel keeps its card
  const cardSig = (r, here) => JSON.stringify([r.code, r.title, r.fm, r.category, r.theme, r.isNew, r.why, r.liveSince, r.flags, r.people, r.crowd, r.audience, r.listeners, here]);
  function renderRooms(el, filterEl, opts = {}) {
    let filter = opts.filter || "foryou";
    let sort = "trending";
    let last = null;
    const seenNew = new Set();
    const PAGE = 40;
    let shown = PAGE, pager = null;
    const draw = () => {
      if (!last) return;
      // where every card stands now, read before the list is rebuilt
      const before = snapCards();
      const head = document.getElementById("channels-count");
      if (head) { const n = last.rooms.length; head.textContent = `${n} ${n === 1 ? "channel" : "channels"}`; }
      const q = opts.search ? opts.search.value : "";
      const rooms = last.rooms.map((r) => ({ ...r }));
      markNew(rooms);
      const fy = filter === "foryou";
      if (opts.sortEl) opts.sortEl.hidden = fy && !q.trim();
      const arrange = (xs) => {
        if (q.trim()) { xs = searchRooms(xs, q); for (const r of xs) r.why = ""; return xs; }
        xs = fy ? forYou(xs) : xs.sort(ORDER[sort]);
        if (!fy) for (const r of xs) r.why = "";
        // New channels always lead, newest first, whatever the order.
        return [...xs.filter((r) => r.isNew).sort((a, b) => b.createdAt - a.createdAt), ...xs.filter((r) => !r.isNew)];
      };
      // A category shows its own channels first and then carries on into
      // everything else, so the list never dead-ends.
      const cat = fy ? "" : filter;
      const main = arrange(rooms.filter((r) => !cat || r.category === cat));
      const rest = cat ? arrange(rooms.filter((r) => r.category !== cat)) : [];
      const note = (text) => { const e = document.createElement("div"); e.className = "rooms-note"; e.textContent = text; return e; };
      const items = [];
      if (cat && !main.length && rest.length) items.push(note(`no ${cat.toLowerCase()} channels right now. here's everything else`));
      items.push(...main);
      if (cat && main.length && rest.length) items.push(note("more channels"));
      items.push(...rest);
      // channels still signing off stay where they are while the list is rebuilt
      const guess = q.trim() && !main.length && !rest.length ? didYouMean(last.rooms, q) : "";
      const msg = q.trim() ? (guess ? `nothing matches "${q.trim()}". did you mean` : "nothing matches that. try a frequency, a title, a topic or a host's name") : "no channels live right now, start one and it shows up here";
      const was = el.querySelector(":scope > .rooms-empty");
      // the empty note and its little radio stay put while nothing changes
      if (was && !main.length && !rest.length && was.dataset.msg === msg + guess) return;
      // cards whose channel looks the same as last time are kept as they are
      // (no rebuild, no restarted glow, the pointer's tilt stays put)
      const keep = new Map(), olds = [];
      for (const c of el.children) {
        if (c.classList.contains("rc-off") || c.classList.contains("rc-out")) continue;
        olds.push(c);
        if (c._sig && c.classList.contains("room-card")) keep.set(c.dataset.code, c);
      }
      if (!main.length && !rest.length) {
        for (const c of olds) c.remove();
        const e = document.createElement("div");
        e.className = "rooms-empty";
        e.dataset.msg = msg + guess;
        e.appendChild(mascot({}));
        e.append(msg);
        if (guess) {
          const b = document.createElement("button");
          b.type = "button"; b.className = "dym";
          b.textContent = guess;
          b.addEventListener("click", () => { opts.search.value = guess; opts.search.dispatchEvent(new Event("input")); opts.search.focus(); });
          e.append(" ", b);
        }
        el.appendChild(e);
        // the last channel to end still signs off before the note shows
        const outs = settleCards(before);
        if (outs) { e.style.opacity = "0"; e.animate([{ opacity: 0, transform: "translateY(6px)" }, { opacity: 1, transform: "none" }], { duration: 500, delay: outs, easing: "ease-out", fill: "forwards" }).finished.then(() => { e.style.opacity = ""; }, () => {}); }
        return;
      }
      const cur = opts.current ? opts.current() : "";
      let fresh = 0;
      const nodes = [];
      // Long lists are built a page at a time as you scroll.
      items.slice(0, shown).forEach((r) => {
        if (r instanceof Node) return nodes.push(r);
        const here = !!(cur && r.code === cur);
        const sig = cardSig(r, here);
        const old = keep.get(r.code);
        if (old && old._sig === sig) { keep.delete(r.code); nodes.push(old); return; }
        const card = roomCard(r);
        card._sig = sig;
        // the entrance plays once per new channel, not on every refresh
        if (r.isNew && !seenNew.has(r.code)) { seenNew.add(r.code); card.classList.add("enter"); }
        else if (!before.has(r.code) && !motionOff()) { card.classList.add("rc-in"); card.style.animationDelay = Math.min(fresh++, 10) * 45 + "ms"; card.addEventListener("animationend", function done(e) { if (e.target !== card) return; card.classList.remove("rc-in"); card.style.animationDelay = ""; card.removeEventListener("animationend", done); }); }
        if (here) {
          card.classList.add("is-here");
          const j = card.querySelector(".rc-join");
          if (j) { j.textContent = ""; j.append(icon("expand", 16), document.createTextNode(" you're here")); }
          card.addEventListener("click", (e) => { e.preventDefault(); opts.onCurrent && opts.onCurrent(); });
        }
        nodes.push(card);
      });
      if (items.length > shown) {
        const more = document.createElement("div");
        more.className = "rooms-more";
        nodes.push(more);
        if (pager) pager.disconnect();
        pager = new IntersectionObserver((es) => { if (es.some((x) => x.isIntersecting)) { shown += PAGE; draw(); } }, { rootMargin: "600px" });
        pager.observe(more);
      }
      // put the list in order, moving only what has to move: a card left
      // where it was keeps running as it was
      const want = new Set(nodes);
      for (const c of olds) if (!want.has(c)) c.remove();
      let at = el.firstChild;
      for (const n of nodes) {
        while (at && at !== n && (at.nodeType !== 1 || at.classList.contains("rc-off") || at.classList.contains("rc-out"))) at = at.nextSibling;
        if (at === n) at = at.nextSibling;
        else el.insertBefore(n, at);
      }
      settleCards(before);
    };
    // Cards glide to their new place when the order changes, and a channel
    // that ends dissolves where it stood instead of vanishing.
    const motionOff = () => matchMedia("(prefers-reduced-motion: reduce)").matches || document.hidden;
    function snapCards() {
      const m = new Map();
      if (motionOff()) return m;
      const base = el.getBoundingClientRect();
      for (const c of el.querySelectorAll(":scope > .room-card")) {
        if (c.classList.contains("rc-out") || c.classList.contains("rc-off")) continue;
        const b = c.getBoundingClientRect();
        m.set(c.dataset.code, { el: c, x: b.left - base.left, y: b.top - base.top, w: b.width, h: b.height });
      }
      return m;
    }
    // A channel that ends signs off where it stood: its colour drains, a
    // little static rolls over it and "off air" shows, then it folds away.
    // The other cards wait for that, then glide into the space. Cards that
    // only leave because of a search or a tab just fade.
    const OFF_HOLD = 950, OFF_TOTAL = 1500;
    function settleCards(before) {
      if (!before.size) return 0;
      const base = el.getBoundingClientRect();
      const live = new Set(last ? last.rooms.map((r) => r.code) : []);
      const now = new Set();
      for (const c of el.querySelectorAll(":scope > .room-card")) now.add(c.dataset.code);
      let ended = 0;
      for (const [code, o] of before) {
        if (now.has(code) || base.top + o.y > innerHeight + 200 || base.top + o.y + o.h < -200) continue;
        const g = o.el;
        const gone = !live.has(code);
        if (gone) ended++;
        g.classList.remove("rc-in", "enter");
        g.classList.add(gone ? "rc-off" : "rc-out");
        g.removeAttribute("href");
        g.setAttribute("aria-hidden", "true");
        Object.assign(g.style, { position: "absolute", left: o.x + "px", top: o.y + "px", width: o.w + "px", height: o.h + "px", margin: "0", pointerEvents: "none", animationDelay: "" });
        if (gone && !g.querySelector(".rc-offair")) {
          const t = document.createElement("span"); t.className = "rc-offair"; t.textContent = "off air";
          const z = document.createElement("span"); z.className = "rc-static";
          g.append(z, t);
        }
        el.appendChild(g);
        setTimeout(() => g.remove(), gone ? OFF_TOTAL + 50 : 560);
      }
      const wait = ended ? OFF_HOLD : 0;
      for (const c of el.querySelectorAll(":scope > .room-card:not(.rc-out):not(.rc-off)")) {
        const o = before.get(c.dataset.code);
        if (!o) continue;
        const b = c.getBoundingClientRect();
        const dx = o.x - (b.left - base.left), dy = o.y - (b.top - base.top);
        if (Math.abs(dx) < 1 && Math.abs(dy) < 1) continue;
        c.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "none" }], { duration: 620, delay: wait, fill: "backwards", easing: "cubic-bezier(.2,.9,.25,1)" });
      }
      // a new card that lands where an ended one is signing off waits too
      if (wait) for (const c of el.querySelectorAll(":scope > .room-card.rc-in")) c.style.animationDelay = (parseFloat(c.style.animationDelay) || 0) + wait + "ms";
      return ended ? OFF_TOTAL : 0;
    }
    // a light that follows the pointer, for the cards that use it
    let mvRaf = 0, mvE = null;
    el.addEventListener("pointermove", (e) => {
      mvE = e;
      if (mvRaf) return;
      mvRaf = requestAnimationFrame(() => {
        mvRaf = 0;
        const c = mvE.target.closest && mvE.target.closest(".room-card");
        if (!c) return;
        const b = c.getBoundingClientRect();
        const x = (mvE.clientX - b.left) / b.width, y = (mvE.clientY - b.top) / b.height;
        c.style.setProperty("--mx", (x * 100).toFixed(1) + "%");
        c.style.setProperty("--my", (y * 100).toFixed(1) + "%");
        c.style.setProperty("--rx", ((0.5 - y) * 3).toFixed(2) + "deg");
        c.style.setProperty("--ry", ((x - 0.5) * 4).toFixed(2) + "deg");
      });
    });
    el.addEventListener("pointerout", (e) => {
      const c = e.target.closest && e.target.closest(".room-card");
      if (c && !c.contains(e.relatedTarget)) { c.style.removeProperty("--rx"); c.style.removeProperty("--ry"); }
    });
    const tabs = (host, items, get, set, href) => {
      items.forEach(([val, label, tip]) => {
        const b = document.createElement(href ? "a" : "button");
        if (href) b.href = href(val); else b.type = "button";
        b.className = "tab" + (val === get() ? " active" : "");
        b.textContent = label;
        if (tip) b.title = tip;
        b.addEventListener("click", (e) => {
          if (href) { e.preventDefault(); try { history.replaceState(null, "", href(val)); } catch {} }
          set(val);
          shown = PAGE;
          for (const x of host.children) x.classList.toggle("active", x === b);
          draw();
        });
        host.appendChild(b);
      });
    };
    if (filterEl) tabs(filterEl, [["foryou", "for you", "near you, trending, new and everything else"], ...CATEGORIES.map((c) => [c, c])], () => filter, (v) => { filter = v; }, opts.linkTabs ? catHref : null);
    // live "who's talking" only while this list is on screen
    const look = () => setWatching(!document.hidden && el.offsetParent !== null);
    document.addEventListener("visibilitychange", look);
    setInterval(look, 4000);
    look();
    if (opts.sortEl) tabs(opts.sortEl, SORTS, () => sort, (v) => { sort = v; });
    if (opts.search) opts.search.addEventListener("input", () => { shown = PAGE; draw(); });
    onLobby((m) => { last = m; draw(); });
    setInterval(draw, 15000); // lets the "new" highlight run out on time
    return draw;
  }

  // A radio that lost its signal: the waves crack and drift apart in red and
  // cyan, static rolls over the screen, and now and then the colour bars flash.
  // Used for a closed channel and for a page that isn't there.
  function staticRadio() {
    const w = document.createElement("div");
    w.className = "static-radio";
    w.setAttribute("aria-hidden", "true");
    const NS = "http://www.w3.org/2000/svg";
    const make = (cls) => {
      const sv = document.createElementNS(NS, "svg");
      sv.setAttribute("viewBox", "0 0 64 64"); sv.setAttribute("class", "sr-l " + cls);
      sv.innerHTML = '<circle cx="32" cy="32" r="4.6"/>'
        + '<path class="sr-w1" d="M41.4 22.6a13.3 13.3 0 0 1 0 18.8"/><path class="sr-w2" d="M22.6 41.4a13.3 13.3 0 0 1 0-18.8"/>'
        + '<path class="sr-w3" d="M48.2 15.8a22.9 22.9 0 0 1 0 32.4"/><path class="sr-w4" d="M15.8 48.2a22.9 22.9 0 0 1 0-32.4"/>';
      return sv;
    };
    const screen = document.createElement("div"); screen.className = "sr-screen";
    const bars = document.createElement("div"); bars.className = "sr-bars";
    const noise = document.createElement("div"); noise.className = "sr-noise";
    const scan = document.createElement("div"); scan.className = "sr-scan";
    const roll = document.createElement("div"); roll.className = "sr-roll";
    screen.append(bars, make("sr-c"), make("sr-r"), make("sr-main"), noise, scan, roll);
    w.appendChild(screen);
    return w;
  }

  // ---------- the site's own dropdown ----------
  // Every <select> on the site is drawn as a button and a floating list in the
  // site's style. The real select stays underneath, so forms, values and change
  // events work exactly as before. Keys: arrows, home, end, enter, escape, and
  // typing the start of an option jumps to it.
  const ddOpen = { cur: null };
  function closeDd() { if (ddOpen.cur) ddOpen.cur(); }
  function enhanceSelect(sel) {
    if (sel.dataset.dd || sel.multiple || sel.hasAttribute("data-native")) return;
    sel.dataset.dd = "1";
    const btn = document.createElement("button");
    btn.type = "button"; btn.className = "dd-btn" + (sel.classList.contains("cat-select") ? " small" : "");
    btn.setAttribute("aria-haspopup", "listbox"); btn.setAttribute("aria-expanded", "false");
    if (sel.id) { btn.id = "dd-" + sel.id; for (const l of document.querySelectorAll(`label[for="${CSS.escape(sel.id)}"]`)) { l.htmlFor = btn.id; } }
    const lab = sel.getAttribute("aria-label"); if (lab) btn.setAttribute("aria-label", lab);
    const txt = document.createElement("span"); txt.className = "dd-text";
    const chev = document.createElement("span"); chev.className = "dd-chev"; chev.appendChild(icon("chevron", 14));
    btn.append(txt, chev);
    sel.classList.add("dd-native"); sel.tabIndex = -1; sel.setAttribute("aria-hidden", "true");
    sel.after(btn);
    const paint = () => {
      const o = sel.options[sel.selectedIndex];
      txt.textContent = o ? o.textContent : "";
      btn.disabled = sel.disabled; btn.hidden = sel.hidden;
      btn.classList.toggle("empty", !o || o.value === "");
    };
    // values set from code show up too
    const proto = HTMLSelectElement.prototype;
    for (const k of ["value", "selectedIndex"]) {
      const d = Object.getOwnPropertyDescriptor(proto, k);
      Object.defineProperty(sel, k, { configurable: true, get() { return d.get.call(this); }, set(v) { d.set.call(this, v); paint(); } });
    }
    new MutationObserver(paint).observe(sel, { childList: true, subtree: true, attributes: true, attributeFilter: ["disabled", "hidden"] });
    sel.addEventListener("change", paint);
    paint();
    let list = null, act = -1, typed = "", typedAt = 0;
    const opts = () => [...sel.options].filter((o) => !o.hidden);
    function mark(i) {
      act = i;
      [...list.children].forEach((c, k) => c.classList.toggle("act", k === i));
      const c = list.children[i]; if (c) c.scrollIntoView({ block: "nearest" });
    }
    function choose(i) {
      const o = opts()[i];
      if (o && sel.value !== o.value) { sel.value = o.value; sel.dispatchEvent(new Event("input", { bubbles: true })); sel.dispatchEvent(new Event("change", { bubbles: true })); }
      close(true);
    }
    function close(refocus) {
      if (!list) return;
      const l = list; list = null; ddOpen.cur = null;
      btn.setAttribute("aria-expanded", "false"); btn.classList.remove("open");
      l.classList.add("out");
      setTimeout(() => l.remove(), 180);
      removeEventListener("resize", place); removeEventListener("scroll", place, true);
      if (refocus) btn.focus();
    }
    function place() {
      if (!list) return;
      const r = btn.getBoundingClientRect();
      const below = innerHeight - r.bottom - 12, above = r.top - 12;
      const up = below < 180 && above > below;
      list.style.minWidth = r.width + "px";
      list.style.left = Math.max(8, Math.min(r.left, innerWidth - list.offsetWidth - 8)) + "px";
      list.style.maxHeight = Math.max(120, Math.min(320, up ? above : below)) + "px";
      if (up) { list.style.top = ""; list.style.bottom = innerHeight - r.top + 6 + "px"; list.classList.add("up"); }
      else { list.style.bottom = ""; list.style.top = r.bottom + 6 + "px"; list.classList.remove("up"); }
    }
    function open() {
      if (list || sel.disabled) return;
      closeDd();
      list = document.createElement("div");
      list.className = "dd-list"; list.setAttribute("role", "listbox");
      opts().forEach((o, i) => {
        const it = document.createElement("div");
        it.className = "dd-opt" + (o.selected ? " on" : "") + (o.disabled ? " off" : "");
        it.setAttribute("role", "option"); it.setAttribute("aria-selected", o.selected ? "true" : "false");
        it.style.setProperty("--i", i);
        const t = document.createElement("span"); t.textContent = o.textContent;
        const ck = document.createElement("span"); ck.className = "dd-ck"; if (o.selected) ck.appendChild(icon("check", 14));
        it.append(t, ck);
        it.addEventListener("pointerdown", (e) => e.preventDefault());
        it.addEventListener("click", (e) => { e.stopPropagation(); if (!o.disabled) choose(i); });
        it.addEventListener("pointermove", () => { if (act !== i) mark(i); });
        list.appendChild(it);
      });
      // inside a dialog the list has to live in the dialog, or it would sit under it
      (btn.closest("dialog") || document.body).appendChild(list);
      btn.setAttribute("aria-expanded", "true"); btn.classList.add("open");
      place();
      mark(Math.max(0, opts().findIndex((o) => o.selected)));
      ddOpen.cur = () => close(false);
      addEventListener("resize", place); addEventListener("scroll", place, true);
    }
    btn.addEventListener("click", (e) => { e.stopPropagation(); list ? close(false) : open(); });
    btn.addEventListener("keydown", (e) => {
      const n = opts().length;
      if (!list) {
        if (["ArrowDown", "ArrowUp", "Enter", " "].includes(e.key)) { e.preventDefault(); open(); }
        return;
      }
      if (e.key === "ArrowDown") { e.preventDefault(); mark(Math.min(n - 1, act + 1)); }
      else if (e.key === "ArrowUp") { e.preventDefault(); mark(Math.max(0, act - 1)); }
      else if (e.key === "Home") { e.preventDefault(); mark(0); }
      else if (e.key === "End") { e.preventDefault(); mark(n - 1); }
      else if (e.key === "Enter" || e.key === " ") { e.preventDefault(); choose(act); }
      else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(true); }
      else if (e.key === "Tab") close(false);
      else if (e.key.length === 1) {
        const now = Date.now(); typed = (now - typedAt < 700 ? typed : "") + e.key.toLowerCase(); typedAt = now;
        const k = opts().findIndex((o) => o.textContent.toLowerCase().startsWith(typed));
        if (k >= 0) mark(k);
      }
    });
    btn.addEventListener("blur", () => setTimeout(() => { if (list && !list.contains(document.activeElement)) close(false); }, 120));
  }
  document.addEventListener("click", closeDd);
  // buttons: the light on the glass comes from wherever the pointer is
  document.addEventListener("pointermove", (e) => {
    const b = e.target.closest && e.target.closest(".btn");
    if (!b) return;
    const t = b.classList.contains("dock") ? b.querySelector(":scope > .ico") || b : b;
    const r = t.getBoundingClientRect();
    t.style.setProperty("--gx", Math.round(((e.clientX - r.left) / r.width) * 100) + "%");
    t.style.setProperty("--gy", Math.round(((e.clientY - r.top) / r.height) * 100) + "%");
    // the same point in pixels, for parts that share the disc's light (the mic arrow)
    if (t !== b) { b.style.setProperty("--px", Math.round(e.clientX - r.left) + "px"); b.style.setProperty("--py", Math.round(e.clientY - r.top) + "px"); }
  }, { passive: true });
  const enhanceAll = (root) => { if (root.querySelectorAll) for (const s of root.querySelectorAll("select")) enhanceSelect(s); if (root.tagName === "SELECT") enhanceSelect(root); };
  new MutationObserver((ms) => { for (const m of ms) for (const n of m.addedNodes) if (n.nodeType === 1) enhanceAll(n); }).observe(document.documentElement, { childList: true, subtree: true });
  if (document.body) enhanceAll(document.body); else addEventListener("DOMContentLoaded", () => enhanceAll(document.body));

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

  // The 18+ and terms confirmation is ticked once, the first time someone
  // tunes in, and remembered in this browser.
  const tosAccepted = () => localStorage.getItem("rc_tos") === "1";



  // ---------- links: the same check the server runs, so a private channel or a
  // direct message (which the server can't read) follows the same rules ----------
  const YT_RE = /(?:https?:\/\/)?(?:(?:www|m|music)\.)?(?:youtube\.com\/(?:watch\?(?:[^\s#]*&)?v=|shorts\/|live\/|embed\/)|youtu\.be\/)([A-Za-z0-9_-]{11})(?![A-Za-z0-9_-])[^\s]*/gi;
  const X_RE = /(?:https?:\/\/)?(?:(?:www|mobile)\.)?(?:x|twitter)\.com\/([A-Za-z0-9_]{1,15})\/status(?:es)?\/(\d{5,25})(?![0-9])[^\s]*/gi;
  const TLDS = "com|net|org|io|gg|co|me|ly|tv|xyz|ru|app|dev|link|site|online|info|biz|us|uk|de|fr|es|it|nl|pl|br|in|jp|cn|kr|au|ca|eu|cc|to|so|sh|ai|fm|ws|tk|ml|ga|cf|gq|top|club|shop|store|live|stream|chat|fun|pro|one|vip|win|bet|cam|lol|porn|sex|xxx|tube|page|blog|art|gay|onion|zip|mov|su|ua|kz|tr|ir|vn|id|ph|mx|ar|cl|be|ch|at|se|no|dk|fi|cz|gr|pt|ro|hu|il|sa|ae|za|ng|pk|bd|nz|sg|my|th|hk|tw|is|ee|lv|lt|world|today|space|website|tech|digital|network|media|social|news|email|click|download|men|work|date|party|review|trade|science|loan|racing|ooo|icu|buzz|monster|rest|bar|cyou|cfd|sbs|quest|bond|homes|lat|beauty|hair|skin|makeup|boats|yachts|autos|motorcycles|mom|baby|dad|kids|gift|gifts|codes|tools|money|cash|finance|casino|games|game|poker|bingo|lgbt|plus|run|wiki|land|city|zone|team|group|life|love|wtf|ninja|rocks|cool|guru|pics|photo|photos|video|music|band|fan|fans|tips|help|support|domains|host|hosting|cloud|systems|software|solutions|services|agency|studio|design|events|center|company|global|international|ltd|inc|llc|nyc|london|berlin|paris|tokyo";
  const TLD_RE = new RegExp(`(?:^|[^a-z0-9-])[a-z0-9][a-z0-9-]{0,62}(?:\\.[a-z0-9-]{1,63})*\\.(?:${TLDS})(?![a-z0-9])`);
  const LOOK = { "\u0430": "a", "\u0435": "e", "\u043e": "o", "\u0440": "p", "\u0441": "c", "\u0443": "y", "\u0445": "x", "\u0456": "i", "\u0458": "j", "\u0455": "s", "\u04bb": "h", "\u0501": "d", "\u051b": "q", "\u051d": "w", "\u03bf": "o", "\u03b1": "a", "\u03b5": "e", "\u03b9": "i", "\u03ba": "k", "\u03bd": "v", "\u03c1": "p", "\u03c4": "t", "\u03c5": "u", "\u03c7": "x", "\u0261": "g", "\u1d0f": "o", "\u0131": "i" };
  function linkFold(t) {
    let s = String(t || "").normalize("NFKC").toLowerCase();
    s = s.replace(/[\u0430-\u04ff\u0370-\u03ff\u0250-\u02af\u1d00-\u1d7f\u0131]/g, (c) => LOOK[c] || c);
    s = s.replace(/[\u0300-\u036f]/g, "");
    // dots in disguise: "(dot)", "[dot]", " dot ", "{.}", odd dot characters
    s = s.replace(/[\u3002\uff0e\uff61\u2024\u00b7\u2022\u2219\u22c5\u30fb]/g, ".");
    s = s.replace(/[\(\[\{<]\s*(?:dot|\.)\s*[\)\]\}>]/g, ".");
    s = s.replace(/\s+(?:dot|d0t|punto|punkt)\s+(?=[a-z0-9])/g, ".");
    // a space before the dot is a trick; a space only after it is usually a new
    // sentence, unless the "word" after it is a domain ending at the end or a slash
    s = s.replace(/\s+\.\s*/g, ".");
    s = s.replace(new RegExp(`\\.\\s+(?=(?:${TLDS})(?:\\s*$|\\s*[/:]))`, "g"), ".");
    s = s.replace(/\s*:\s*\/\s*\/\s*/g, "://");
    return s;
  }
  function hasLink(text) {
    const t = String(text || "").replace(YT_RE, " ").replace(X_RE, " ");
    const checks = [linkFold(t)];
    // letters spread out with spaces ("d i s c o r d . g g") are read squeezed together
    if (/(?:^|\s)(?:\S\s){4,}\S/.test(t)) checks.push(linkFold(t).replace(/\s+/g, ""));
    for (const s of checks) {
      if (/(?:https?|ftp|hxxps?)\s*:\s*\/\//.test(s) || /(?:^|[^a-z0-9])www\.[a-z0-9]/.test(s)) return true;
      if (TLD_RE.test(s)) return true;
      if (/(?:^|[^0-9.])(?:\d{1,3}\.){3}\d{1,3}(?:[^0-9.]|$)/.test(s)) return true;
      if (/discord\.?gg|t\.me\//.test(s)) return true;
    }
    return false;
  }
  function embedsIn(text) {
    const yt = [], xp = [];
    for (const m of String(text || "").matchAll(YT_RE)) if (!yt.includes(m[1])) yt.push(m[1]);
    for (const m of String(text || "").matchAll(X_RE)) if (!xp.some((o) => o.id === m[2])) xp.push({ user: m[1], id: m[2] });
    return { yt, xp };
  }
  const LINK_RE = new RegExp(`${YT_RE.source}|${X_RE.source}`, "gi");

  // ---------- dial: the site's little radio, shown when a place is empty ----------
  // An original character: a pocket radio with noodle arms and legs, a droopy
  // antenna and a frown. White lines, one red light, like the rest of the site.
  function mascot(opts = {}) {
    const wrap = document.createElement("div");
    wrap.className = "dial" + (opts.size ? " dial-" + opts.size : "") + (opts.pose ? " dial-" + opts.pose : "");
    wrap.setAttribute("aria-hidden", "true");
    wrap.innerHTML = `<svg viewBox="0 0 120 132" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round">
  <ellipse class="dial-shadow" cx="60" cy="124" rx="30" ry="3.6" fill="currentColor" stroke="none"/>
  <g class="dial-body">
    <path class="dial-leg dial-leg-l" d="M47 90 C46 100 44 106 46 114" stroke-width="3"/>
    <path class="dial-leg dial-leg-r" d="M73 90 C74 100 77 106 75 114" stroke-width="3"/>
    <path class="dial-shoe" d="M38 117 C38 112 50 111 52 116 C52 119 39 120 38 117Z" fill="currentColor" stroke="none"/>
    <path class="dial-shoe" d="M82 117 C82 112 70 111 68 116 C68 119 81 120 82 117Z" fill="currentColor" stroke="none"/>
    <g class="dial-arm dial-arm-l"><path d="M23 64 C14 68 11 78 9 87" stroke-width="3"/><circle cx="8.6" cy="89.4" r="3.6" fill="currentColor" stroke="none"/></g>
    <g class="dial-arm dial-arm-r"><path d="M97 64 C106 68 109 78 111 87" stroke-width="3"/><circle cx="111.4" cy="89.4" r="3.6" fill="currentColor" stroke="none"/></g>
    <g class="dial-ant"><path d="M80 37 C84 28 90 22 99 19" stroke-width="2.4"/><circle class="dial-light" cx="101" cy="18.4" r="3.9" stroke="none"/></g>
    <rect class="dial-case" x="22" y="37" width="76" height="54" rx="15" stroke-width="2.8"/>
    <path d="M34 37 C34 31 40 28 46 28 L60 28" stroke-width="2.4" opacity=".55"/>
    <g class="dial-face">
      <path d="M36.5 52.5 L44 50.5" stroke-width="2.2"/>
      <path d="M62 50.5 L54.5 52.5" stroke-width="2.2"/>
      <g class="dial-eyes"><circle cx="41" cy="60" r="3.1" fill="currentColor" stroke="none"/><circle cx="57.5" cy="60" r="3.1" fill="currentColor" stroke="none"/></g>
      <path class="dial-mouth" d="M42 75 Q49.3 68.5 56.6 75" stroke-width="2.6"/>
      <path class="dial-tear" d="M38.6 66 C37.6 68.4 37 69.6 37 70.6 A1.7 1.7 0 0 0 40.4 70.6 C40.4 69.6 39.7 68.4 38.6 66Z" fill="currentColor" stroke="none"/>
    </g>
    <path d="M74 55 H88 M74 61.5 H88 M74 68 H88" stroke-width="2.2" opacity=".6"/>
    <circle cx="81" cy="79" r="3.6" stroke-width="2" opacity=".6"/>
  </g>
</svg>`;
    return wrap;
  }
  // a tap outside any open dialog closes it, like every other popup here;
  // the press and the release both have to land outside, so a drag that
  // wanders off the edge doesn't count
  let downOut = null;
  const outside = (d, e) => { const r = d.getBoundingClientRect(); return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom; };
  document.addEventListener("pointerdown", (e) => { const d = e.target; downOut = d instanceof HTMLDialogElement && d.open && outside(d, e) ? d : null; }, true);
  document.addEventListener("click", (e) => { const d = e.target; if (d instanceof HTMLDialogElement && d === downOut && d.open && outside(d, e)) d.close(); downOut = null; }, true);
  window.RC = { guestHandle, signedInAs, RINGS, RING_DEFAULT, ringOk, ringColors, ringVars, ringCss, mascot, hasLink, embedsIn, LINK_RE, catHref, catFromPath, staticRadio, tosAccepted, WS, HTTP, uptime, fmBadge, catChip, CATEGORIES, icon, hydrateIcons, picUrl, picOk, picParts, picName, framePic, BANNERS, bannerOk, bannerFill, isOv, themeUrl, THEME_IDS, flagEl, countryName, FLAGS, avatar, nameLine, onLobby, renderRooms, renderUpcoming, scheduleShow, createRoom, roll, emojiImg, emojify, EMOJI_RE, ANIM_MARK, animOk, emojiWake, setEmojiStill, emojiStill };
  let keyCtx = null;
  // every other button gets a soft tap; the round stage buttons have their own sounds
  const OWN_SOUND = "#hand-btn, #stage-btn, #leave-stage-btn, #mute-btn, #code-btn, #chat-toggle, #mini-mute";
  function tapSound(strong) {
    try {
      keyCtx = keyCtx || new (window.AudioContext || window.webkitAudioContext)();
      if (keyCtx.state === "suspended") keyCtx.resume();
    } catch { return; }
    // a soft, low breath of a note; no click at the front
    const c = keyCtx, t = c.currentTime + 0.004;
    const o = c.createOscillator(), g = c.createGain();
    o.type = "sine";
    o.frequency.value = strong ? 196 : 220;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(strong ? 0.05 : 0.038, t + 0.05);
    g.gain.setTargetAtTime(0.0001, t + 0.05, 0.09);
    o.connect(g); g.connect(c.destination);
    o.start(t); o.stop(t + 0.7);
  }
  document.addEventListener("click", (e) => {
    const b = e.target.closest && e.target.closest("button, a.btn, .btn, a.room-card, .room-card, [role=button]");
    if (!b || b.disabled || b.matches(OWN_SOUND)) return;
    tapSound(b.matches(".primary, .leave-red, .room-card, a.room-card"));
  }, true);
  hydrateIcons();
  accountChip();
  connectLobby();
  // keep the site's own files in this browser (see /sw.js), so coming back
  // and hopping into a channel doesn't wait on the network for them
  if ("serviceWorker" in navigator && location.protocol === "https:") {
    addEventListener("load", () => { setTimeout(() => navigator.serviceWorker.register("/sw.js").catch(() => {}), 1500); });
  }
})();
