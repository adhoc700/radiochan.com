// The account page: create an account, sign in, and look after it.
// All the password work happens in /assets/acct-worker.js, off the page's
// main thread. The password itself is never sent anywhere: see the notes
// at the top of that file and "how it works" on the page.
(() => {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const API = (window.RC && RC.HTTP) || "https://api.radiochan.com";
  const USER_RE = /^[a-z0-9_]{3,16}$/;

  // ---------- server ----------
  async function api(op, body) {
    let res;
    try {
      res = await fetch(API + "/account/" + op, body === undefined
        ? { credentials: "include", cache: "no-store" }
        : { method: "POST", credentials: "include", cache: "no-store", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    } catch { throw Object.assign(new Error("can't reach radiochan right now. check your connection"), { net: true }); }
    let j = {};
    try { j = await res.json(); } catch {}
    if (!res.ok || j.error) throw Object.assign(new Error(j.error || "something went wrong, try again"), { status: res.status, field: j.field });
    return j;
  }

  // ---------- the crypto worker ----------
  let worker = null, wn = 0;
  const waiting = new Map();
  function cw(op, args) {
    if (!worker) {
      worker = new Worker("/assets/acct-worker.js?v=1");
      worker.onmessage = (e) => {
        const w = waiting.get(e.data.n);
        if (!w) return;
        waiting.delete(e.data.n);
        e.data.error ? w.rej(new Error(e.data.error)) : w.res(e.data.ok);
      };
    }
    return new Promise((res, rej) => { const n = ++wn; waiting.set(n, { res, rej }); worker.postMessage({ n, op, args }); });
  }
  const forget = () => { if (worker) cw("forget").catch(() => {}); };

  // sign in (or prove the password for a change), all in one place
  async function prove(username, password, act, more) {
    const { blinded } = await cw("blind", { id: "l", password });
    const r1 = await api("login1", { username, blinded });
    const { pub } = await cw("key", { id: "lk", from: "l", evaluated: r1.evaluated, cred: r1.cred, argon: r1.argon });
    void pub;
    const body = { chal: r1.chal, act };
    let extra = "";
    if (more) { Object.assign(body, more); extra = body.newToken + "|" + body.newPub; }
    if (r1.upgrade) {
      const up = await cw("key", { id: "uk", from: "l", evaluated: r1.upgrade, cred: r1.cred, argon: r1.argon });
      body.upPub = up.pub;
      extra += "|up:" + up.pub;
    }
    body.sig = (await cw("sign", { id: "lk", msg: "radiochan login v1|" + r1.chal + "|" + act + "|" + extra })).sig;
    return api("login2", body);
  }
  // a fresh key for a new password: returns what the server needs
  async function newKey(password, first) {
    const { blinded } = await cw("blind", { id: "n", password });
    const r1 = await first(blinded);
    const { pub } = await cw("key", { id: "nk", from: "n", evaluated: r1.evaluated, cred: r1.cred, argon: r1.argon });
    const { sig } = await cw("sign", { id: "nk", msg: "radiochan register v1|" + r1.token + "|" + pub });
    return { r1, pub, sig };
  }

  // ---------- password strength ----------
  // A small estimator in the spirit of zxcvbn: common words, sequences,
  // repeats and keyboard runs count for little, the rest by its character
  // set. Paired with the breach check below, which catches the real
  // passwords people reuse.
  const COMMON = ("password passw0rd qwerty qwertyuiop asdf asdfgh zxcvbn letmein welcome admin login master hello monkey dragon football baseball " +
    "iloveyou princess sunshine shadow superman batman trustno1 starwars freedom whatever secret michael jordan charlie ashley jessica " +
    "computer internet summer winter spring autumn love lovely money google radio radiochan chan abc abcd abcdef 1234 12345 123456 " +
    "1234567 12345678 123456789 1234567890 111111 000000 654321 696969 666666 777777 121212 qazwsx 1q2w3e changeme default test guest " +
    "user pass god jesus soccer hockey killer hunter ranger buster tigger pepper ginger cheese cookie chocolate pokemon minecraft fortnite").split(" ");
  const ROWS = ["qwertyuiop", "asdfghjkl", "zxcvbnm", "1234567890", "abcdefghijklmnopqrstuvwxyz"];
  function charsetSize(s) {
    let n = 0;
    if (/[a-z]/.test(s)) n += 26;
    if (/[A-Z]/.test(s)) n += 26;
    if (/[0-9]/.test(s)) n += 10;
    if (/[^a-zA-Z0-9]/.test(s)) n += 33;
    if (/[^\x00-\x7f]/.test(s)) n += 100;
    return Math.max(n, 10);
  }
  function guessBits(pw, mine) {
    let s = pw.normalize("NFKC");
    const low = s.toLowerCase();
    let bits = 0, rest = "";
    let i = 0;
    const words = COMMON.concat(mine.filter((m) => m && m.length >= 3).map((m) => m.toLowerCase()));
    while (i < low.length) {
      // longest common word starting here (leet folded)
      const fold = low.slice(i).replace(/[@4]/g, "a").replace(/3/g, "e").replace(/[1!|]/g, "i").replace(/0/g, "o").replace(/[$5]/g, "s").replace(/7/g, "t");
      let best = 0;
      for (const w of words) if (w.length > best && fold.startsWith(w)) best = w.length;
      if (best >= 3) { bits += 11; i += best; continue; }
      // a run of the same character, or a straight run along a row
      let j = i + 1;
      while (j < low.length && low[j] === low[i]) j++;
      if (j - i >= 3) { bits += Math.log2(charsetSize(low[i])) + Math.log2(j - i); i = j; continue; }
      let k = i + 1;
      const row = ROWS.find((r) => r.includes(low[i]) && r.includes(low[i + 1] || "\u0000"));
      if (row) {
        const d = row.indexOf(low[i + 1]) - row.indexOf(low[i]);
        if (Math.abs(d) === 1) {
          while (k < low.length && row.indexOf(low[k]) - row.indexOf(low[k - 1]) === d) k++;
          if (k - i >= 3) { bits += 4 + Math.log2(k - i); i = k; continue; }
        }
      }
      rest += s[i];
      i++;
    }
    bits += rest.length * Math.log2(charsetSize(rest || "a"));
    // a password that's only letters then digits at the end is a common shape
    if (/^[a-z]+[0-9]{1,4}$/i.test(s)) bits -= 6;
    return Math.max(0, bits);
  }
  function judge(pw, mine) {
    const len = [...pw].length;
    const words = pw.trim().split(/\s+/).filter((w) => w.length >= 3).length;
    const lenOk = len >= 12 || (len >= 10 && words >= 3);
    const bits = guessBits(pw, mine);
    const lowpw = pw.toLowerCase();
    const mineOk = !mine.some((m) => m && m.length >= 3 && (lowpw === m.toLowerCase() || (lowpw.includes(m.toLowerCase()) && len - m.length < 8)));
    const score = !pw ? 0 : bits < 35 ? 1 : bits < 55 ? 2 : bits < 70 ? 3 : 4;
    return { lenOk, guessOk: bits >= 55, mineOk, score, bits };
  }

  // Known leaks: the browser asks Have I Been Pwned for every leaked password
  // whose SHA-1 starts with the same 5 characters, with padding so even the
  // size of the answer says nothing, and checks the rest here.
  const leakCache = new Map();
  async function leaked(pw) {
    if (leakCache.has(pw)) return leakCache.get(pw);
    const h = [...new Uint8Array(await window.crypto.subtle.digest("SHA-1", new TextEncoder().encode(pw)))].map((b) => b.toString(16).padStart(2, "0")).join("").toUpperCase();
    const res = await fetch("https://api.pwnedpasswords.com/range/" + h.slice(0, 5), { headers: { "Add-Padding": "true" }, cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer" });
    if (!res.ok) throw new Error("breach list unavailable");
    const text = await res.text();
    const suffix = h.slice(5);
    let hit = false;
    for (const line of text.split("\n")) {
      const [sfx, count] = line.trim().split(":");
      if (sfx === suffix && Number(count) > 0) { hit = true; break; }
    }
    leakCache.set(pw, hit);
    return hit;
  }

  // Draws the meter and checklist for a password field. Returns a function
  // that says whether the password passes, waiting for the leak check.
  function pwWatch(input, meter, list, mineFn, onChange) {
    let leakState = "", leakFor = "", timer = 0;
    const mark = (c, state) => { const li = list.querySelector(`[data-c="${c}"]`); li.classList.remove("ok", "no", "wait"); if (state) li.classList.add(state); };
    async function check() {
      const pw = input.value;
      const j = judge(pw, mineFn());
      meter.dataset.s = pw ? String(j.score) : "0";
      mark("len", !pw ? "" : j.lenOk ? "ok" : "no");
      mark("guess", !pw ? "" : j.guessOk ? "ok" : "no");
      mark("mine", !pw ? "" : j.mineOk ? "ok" : "no");
      clearTimeout(timer);
      if (!pw || !(j.lenOk && j.guessOk && j.mineOk)) { leakState = ""; leakFor = ""; mark("leak", ""); onChange(); return; }
      if (leakFor === pw && leakState) { mark("leak", leakState === "clean" ? "ok" : leakState === "hit" ? "no" : "ok"); onChange(); return; }
      leakState = ""; leakFor = pw;
      mark("leak", "wait");
      onChange();
      timer = setTimeout(async () => {
        try { leakState = (await leaked(pw)) ? "hit" : "clean"; }
        catch { leakState = "unknown"; }
        if (input.value !== pw) return;
        mark("leak", leakState === "hit" ? "no" : "ok");
        if (leakState === "unknown") list.querySelector('[data-c="leak"]').textContent = "couldn't reach the leak list, so it needs 14+ characters";
        else list.querySelector('[data-c="leak"]').textContent = leakState === "hit" ? "this one has shown up in a leak. pick another" : "not in any known password leak";
        onChange();
      }, 380);
    }
    input.addEventListener("input", check);
    return {
      check,
      ok() {
        const pw = input.value;
        const j = judge(pw, mineFn());
        if (!(pw && j.lenOk && j.guessOk && j.mineOk) || leakFor !== pw) return false;
        if (leakState === "clean") return true;
        if (leakState === "unknown") return [...pw].length >= 14;
        return false;
      },
    };
  }

  // ---------- small helpers ----------
  function busy(btn, on, label) {
    btn.classList.toggle("busy", on);
    btn.disabled = on;
    if (label) btn.querySelector(".go-label").textContent = label;
  }
  function showErr(el, msg) { el.textContent = msg || ""; el.hidden = !msg; }
  function fieldState(input, state, note, noteEl) {
    const f = input.closest(".f");
    if (f) { f.classList.toggle("bad", state === "bad"); f.classList.toggle("good", state === "good"); }
    if (noteEl && note !== undefined) noteEl.textContent = note;
  }
  for (const b of document.querySelectorAll("[data-eye]")) {
    b.addEventListener("click", () => {
      const inp = $(b.dataset.eye);
      const show = inp.type === "password";
      inp.type = show ? "text" : "password";
      b.classList.toggle("on", show);
      b.setAttribute("aria-label", show ? "hide password" : "show password");
    });
  }
  // the soft red light drifts toward the pointer
  const card = $("acct-card");
  card.addEventListener("pointermove", (e) => {
    const r = card.getBoundingClientRect();
    card.style.setProperty("--gx", ((e.clientX - r.left) / r.width - 0.5) * 60 + "px");
    card.style.setProperty("--gy", ((e.clientY - r.top) / r.height - 0.5) * 40 + "px");
  });
  $("how-link").addEventListener("click", (e) => {
    e.preventDefault();
    $("how").hidden = false;
    $("how").scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" });
  });

  // where to go after signing in: only a page on this site
  const next = (() => {
    const n = new URLSearchParams(location.search).get("next") || "";
    return /^\/(?!\/)[\w\-./#=&%?]*$/.test(n) ? n : "";
  })();

  function remember(user) {
    try {
      if (user) {
        localStorage.setItem("rc_acct", user.username);
        localStorage.setItem("rc_acct_known", "1");
        if (user.display) localStorage.setItem("rc_name", user.display);
      } else localStorage.removeItem("rc_acct");
    } catch {}
  }

  // ---------- views ----------
  function showView(name) {
    $("acct-loading").hidden = true;
    $("acct-out").hidden = name !== "out";
    $("acct-in").hidden = name !== "in";
  }
  function setTab(which) {
    const up = which === "up";
    $("tab-up").setAttribute("aria-selected", String(up));
    $("tab-in").setAttribute("aria-selected", String(!up));
    document.querySelector(".acct-tabs").classList.toggle("in", !up);
    $("form-up").hidden = !up;
    $("form-in").hidden = up;
    $("acct-title").textContent = up ? "create your account" : "welcome back";
    $("acct-sub").textContent = up ? "optional. keep your username on every device. radiochan works without one." : "sign in with your username and password.";
    history.replaceState(null, "", location.pathname + location.search + (up ? "" : "#signin"));
    setTimeout(() => (up ? $("up-user") : $("in-user")).focus({ preventScroll: true }), 30);
  }
  $("tab-up").addEventListener("click", () => setTab("up"));
  $("tab-in").addEventListener("click", () => setTab("in"));

  // ---------- create account ----------
  const upUser = $("up-user"), upDisplay = $("up-display"), upEmail = $("up-email"), upPw = $("up-pw"), upPw2 = $("up-pw2"), upAge = $("up-age"), upGo = $("up-go");
  upDisplay.value = (localStorage.getItem("rc_name") || "").slice(0, 20);
  let nameState = { for: "", free: false }, nameTimer = 0, nameSeq = 0;
  function userLocal(u) {
    if (!u) return "3 to 16 characters: a-z, 0-9 and _. this is yours alone, and it can't be changed later";
    if (u.length < 3) return "at least 3 characters";
    if (!USER_RE.test(u)) return "use only a-z, 0-9 and _";
    if (!/[a-z]/.test(u)) return "needs at least one letter";
    if (/^_|_$|__/.test(u)) return "underscores can't start, end or double up";
    return "";
  }
  upUser.addEventListener("input", () => {
    const lower = upUser.value.toLowerCase().replace(/\s+/g, "_").replace(/^@/, "");
    if (lower !== upUser.value) { const p = upUser.selectionStart; upUser.value = lower; try { upUser.setSelectionRange(p, p); } catch {} }
    const u = upUser.value;
    $("up-user-count").textContent = u.length + "/16";
    clearTimeout(nameTimer);
    const local = userLocal(u);
    nameState = { for: "", free: false };
    if (!u || local) { fieldState(upUser, u ? "bad" : "", local, $("up-user-note")); paintUp(); return; }
    fieldState(upUser, "", "checking…", $("up-user-note"));
    const seq = ++nameSeq;
    nameTimer = setTimeout(async () => {
      try {
        const r = await api("name", { username: u });
        if (seq !== nameSeq) return;
        nameState = { for: u, free: !!r.free };
        if (r.free) { fieldState(upUser, "good", "", $("up-user-note")); $("up-user-note").innerHTML = ""; const d = document.createElement("span"); d.className = "ok-dot"; $("up-user-note").append(d, "@" + u + " is yours if you want it"); }
        else fieldState(upUser, "bad", r.error || "that username is taken", $("up-user-note"));
      } catch (e) { if (seq === nameSeq) fieldState(upUser, "bad", e.message, $("up-user-note")); }
      paintUp();
    }, 320);
    paintUp();
  });
  function displayLocal(d) {
    if (!d) return "what people see in channels. you can change it any time";
    if (d.length < 2) return "at least 2 characters";
    if (!/^[A-Za-z0-9]+$/.test(d)) return "letters and numbers only";
    if (!/[A-Za-z]/.test(d)) return "needs at least one letter";
    return "";
  }
  upDisplay.addEventListener("input", () => { const e = displayLocal(upDisplay.value); fieldState(upDisplay, upDisplay.value && e ? "bad" : upDisplay.value ? "good" : "", e || "what people see in channels. you can change it any time", $("up-display-note")); paintUp(); });
  const EMAIL_RE = /^[^\s@<>()"'\\,;:]{1,64}@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.[a-z]{2,24}$/i;
  upEmail.addEventListener("input", () => paintUp());
  upEmail.addEventListener("blur", () => { const v = upEmail.value.trim(); fieldState(upEmail, v && !EMAIL_RE.test(v) ? "bad" : v ? "good" : "", v && !EMAIL_RE.test(v) ? "that doesn't look like an email" : "stored encrypted. never shown to anyone, never used for ads", $("up-email-note")); });
  const upWatch = pwWatch(upPw, $("pw-meter"), $("pw-checks"), () => [upUser.value, upDisplay.value, upEmail.value.split("@")[0], "radiochan"], () => paintUp());
  upPw2.addEventListener("input", () => paintUp());
  upAge.addEventListener("change", () => paintUp());
  function upReady() {
    const u = upUser.value;
    return !userLocal(u) && nameState.for === u && nameState.free && !displayLocal(upDisplay.value) && upDisplay.value &&
      EMAIL_RE.test(upEmail.value.trim()) && upWatch.ok() && upPw2.value === upPw.value && upAge.checked;
  }
  function paintUp() {
    const pwOk = upWatch.ok();
    $("f-pw2").hidden = !pwOk && !upPw2.value;
    if (upPw2.value) fieldState(upPw2, upPw2.value === upPw.value ? "good" : "bad", upPw2.value === upPw.value ? "they match" : "they don't match yet", $("up-pw2-note"));
    else fieldState(upPw2, "", "", $("up-pw2-note"));
    if (!upGo.classList.contains("busy")) upGo.disabled = !upReady();
  }
  $("form-up").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!upReady() || upGo.classList.contains("busy")) return;
    showErr($("up-error"), "");
    busy(upGo, true, "locking your password on this device…");
    try {
      const { r1, pub, sig } = await newKey(upPw.value, (blinded) => api("register1", { username: upUser.value, blinded }));
      busy(upGo, true, "almost there…");
      const { nonce } = await cw("pow", r1.pow);
      const r = await api("register2", { token: r1.token, pub, sig, nonce, email: upEmail.value.trim(), display: upDisplay.value, age: true, terms: true });
      try { localStorage.setItem("rc_tos", "1"); } catch {}
      upGo.classList.add("done");
      busy(upGo, false, "you're in");
      done(r.user);
    } catch (err) {
      busy(upGo, false, "create account");
      showErr($("up-error"), err.message);
      if (err.field === "username") { nameState = { for: "", free: false }; fieldState(upUser, "bad", err.message, $("up-user-note")); }
      if (err.field === "display") fieldState(upDisplay, "bad", err.message, $("up-display-note"));
      if (err.field === "email") fieldState(upEmail, "bad", err.message, $("up-email-note"));
      paintUp();
    } finally { forget(); }
  });

  // ---------- sign in ----------
  $("form-in").addEventListener("submit", async (e) => {
    e.preventDefault();
    const go = $("in-go");
    if (go.classList.contains("busy")) return;
    const u = $("in-user").value.trim().toLowerCase().replace(/^@/, "");
    const pw = $("in-pw").value;
    showErr($("in-error"), "");
    if (!u || !pw) return showErr($("in-error"), "type your username and password");
    if (!USER_RE.test(u)) return showErr($("in-error"), "no account with that username and password");
    busy(go, true, "checking on this device…");
    try {
      const r = await prove(u, pw, "login");
      go.classList.add("done");
      busy(go, false, "you're in");
      done(r.user);
    } catch (err) {
      busy(go, false, "sign in");
      showErr($("in-error"), err.message);
      $("in-pw").select();
    } finally { forget(); }
  });

  function done(user) {
    remember(user);
    setTimeout(() => {
      if (next) location.href = next;
      else paintMe(user);
    }, 650);
  }

  // ---------- signed in ----------
  let meUser = null;
  function paintMe(user) {
    meUser = user;
    showView("in");
    $("me-badge").textContent = (user.display || user.username || "?")[0].toUpperCase();
    $("me-display").textContent = user.display;
    $("me-user").textContent = "@" + user.username;
    $("me-name").value = user.display;
    $("me-name-go").disabled = true;
    $("me-email").textContent = user.email || "none";
    $("me-since").textContent = new Date(user.created).toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" }).toLowerCase();
    $("me-sessions").textContent = user.sessions === 1 ? "this device" : `${user.sessions} devices`;
    $("pw-user").value = $("del-user").value = user.username;
    $("form-pw").hidden = $("form-del").hidden = true;
  }
  $("me-name").addEventListener("input", () => {
    const v = $("me-name").value, err = displayLocal(v);
    $("me-name-note").textContent = v && err ? err : "";
    $("me-name-go").disabled = !v || !!err || v === (meUser && meUser.display);
  });
  $("form-name").addEventListener("submit", async (e) => {
    e.preventDefault();
    const b = $("me-name-go");
    b.disabled = true;
    try {
      const r = await api("profile", { display: $("me-name").value });
      remember(r.user);
      paintMe(r.user);
      $("me-name-note").textContent = "saved. channels you join from now on use it";
    } catch (err) { $("me-name-note").textContent = err.message; b.disabled = false; }
  });
  $("me-out").addEventListener("click", async () => {
    try { await api("logout", {}); } catch {}
    remember(null);
    location.reload();
  });
  $("me-out-all").addEventListener("click", async (e) => {
    const b = e.currentTarget;
    b.disabled = true;
    try { await api("logout-all", {}); remember(null); location.reload(); }
    catch (err) { b.disabled = false; b.textContent = err.message; }
  });

  // change password
  const pwWatch2 = pwWatch($("pw-new"), $("pw-meter2"), $("pw-checks2"), () => [meUser && meUser.username, meUser && meUser.display, "radiochan"], () => { if (!$("pw-go").classList.contains("busy")) $("pw-go").disabled = !($("pw-old").value && pwWatch2.ok()); });
  $("pw-old").addEventListener("input", () => { $("pw-go").disabled = !($("pw-old").value && pwWatch2.ok()); });
  $("me-pw-btn").addEventListener("click", () => { $("form-del").hidden = true; $("form-pw").hidden = false; $("pw-old").focus(); });
  $("pw-cancel").addEventListener("click", () => { $("form-pw").hidden = true; $("pw-old").value = $("pw-new").value = ""; pwWatch2.check(); });
  $("form-pw").addEventListener("submit", async (e) => {
    e.preventDefault();
    const go = $("pw-go");
    if (go.disabled) return;
    showErr($("pw-error"), "");
    busy(go, true, "locking your new password…");
    try {
      const { r1, pub, sig } = await newKey($("pw-new").value, (blinded) => api("rekey1", { blinded }));
      busy(go, true, "checking your current one…");
      const r = await prove(meUser.username, $("pw-old").value, "password", { newToken: r1.token, newPub: pub, newSig: sig });
      $("pw-old").value = $("pw-new").value = "";
      busy(go, false, "change password");
      paintMe(r.user);
      $("me-sessions").textContent = "this device. the others were signed out";
    } catch (err) {
      busy(go, false, "change password");
      showErr($("pw-error"), err.message);
    } finally { forget(); }
  });

  // delete account
  $("me-del-btn").addEventListener("click", () => { $("form-pw").hidden = true; $("form-del").hidden = false; $("del-pw").focus(); });
  $("del-cancel").addEventListener("click", () => { $("form-del").hidden = true; $("del-pw").value = ""; });
  $("form-del").addEventListener("submit", async (e) => {
    e.preventDefault();
    const go = $("del-go");
    if (!$("del-pw").value || go.classList.contains("busy")) return;
    showErr($("del-error"), "");
    busy(go, true, "checking…");
    try {
      await prove(meUser.username, $("del-pw").value, "delete");
      remember(null);
      try { localStorage.removeItem("rc_acct"); } catch {}
      location.href = "/channels/";
    } catch (err) {
      busy(go, false, "delete my account");
      showErr($("del-error"), err.message);
    } finally { forget(); }
  });

  // ---------- start ----------
  (async () => {
    let me = null;
    try { me = (await api("me")).user; } catch (e) { if (e.net) { $("acct-loading").textContent = e.message; return; } }
    remember(me);
    if (me) return paintMe(me);
    showView("out");
    setTab(location.hash === "#signin" || localStorage.getItem("rc_acct_known") ? "in" : "up");
  })();
})();
