// The operator's report inbox. The key is typed here by the operator, kept
// only for this tab (sessionStorage) and sent straight to the room server.
(() => {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const API = RC.HTTP;
  let key = sessionStorage.getItem("rc_admin") || "";

  async function call(path, body) {
    const res = await fetch(API + path, {
      method: body ? "POST" : "GET",
      headers: { authorization: "Bearer " + key, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) { const e = new Error(data.error || "request failed"); e.status = res.status; throw e; }
    return data;
  }
  function toast(t) { const el = $("toast"); el.textContent = t; el.hidden = false; setTimeout(() => { el.hidden = true; }, 3000); }
  function lock(msg) {
    key = "";
    sessionStorage.removeItem("rc_admin");
    $("inbox").hidden = true; $("lock").hidden = true; $("key-form").hidden = false;
    $("key-error").hidden = !msg; $("key-error").textContent = msg || "";
  }
  const ago = (t) => { const m = Math.round((Date.now() - t) / 60000); return m < 1 ? "just now" : m < 60 ? `${m}m ago` : m < 1440 ? `${Math.round(m / 60)}h ago` : `${Math.round(m / 1440)}d ago`; };
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };

  async function load() {
    let data;
    try { data = await call("/admin/reports"); } catch (e) { return lock(e.message); }
    sessionStorage.setItem("rc_admin", key);
    $("key-form").hidden = true; $("inbox").hidden = false; $("lock").hidden = false;
    const list = $("list");
    list.textContent = "";
    const n = data.reports.length;
    $("count").textContent = n ? `${n} ${n === 1 ? "report" : "reports"}, newest first. kept for 30 days` : "no reports";
    // how many separate people reported the same channel or person
    const tally = new Map();
    for (const r of data.reports) { const k = r.code + "|" + r.targetId; if (!tally.has(k)) tally.set(k, new Set()); tally.get(k).add(r.byId); }
    for (const r of data.reports) {
      const card = el("div", "report-card");
      const head = el("div", "report-head");
      head.append(el("span", "rc-fm", r.fm ? `${r.fm} fm` : ""), el("b", "", `“${r.title}”`), el("span", "muted", `${ago(r.at)}   ${r.open ? `${r.listeners} listening` : "channel closed"}${r.private ? "   private" : ""}`));
      const what = el("p", "", r.kind === "message" ? `${r.by} reported a message from ${r.targetName}` : r.kind === "person" ? `${r.by} reported ${r.targetName} (${r.targetRole})` : `${r.by} reported the channel${r.host ? `, hosted by ${r.host}` : ""}`);
      const cnt = tally.get(r.code + "|" + r.targetId).size;
      if (cnt > 1) what.append(el("span", "report-n", ` ${cnt} people reported this`));
      card.append(head, what);
      if (r.reason) card.append(el("p", "report-reason", r.reason));
      if (r.recentChat && r.recentChat.length) { const q = el("div", "report-chat"); r.recentChat.forEach((t) => q.append(el("div", "", t))); card.append(q); }
      const row = el("div", "row");
      if (r.open) {
        const open = el("a", "btn slim", "open channel"); open.href = `/channel/${r.code}/`; open.target = "_blank"; open.rel = "noopener";
        const close = el("button", "btn slim leave-red", "close channel");
        let armed = false;
        close.addEventListener("click", async () => {
          if (!armed) { armed = true; close.textContent = "click again to close it for everyone"; setTimeout(() => { armed = false; close.textContent = "close channel"; }, 4000); return; }
          try { await call("/admin/close", { code: r.code }); toast("channel closed"); load(); } catch (e) { toast(e.message); }
        });
        row.append(open, close);
      }
      const dis = el("button", "btn slim ghost", "dismiss");
      dis.addEventListener("click", async () => { try { await call("/admin/dismiss", { id: r.id }); card.remove(); } catch (e) { toast(e.message); } });
      row.append(dis);
      card.append(row);
      list.append(card);
    }
  }

  $("key-form").addEventListener("submit", (e) => { e.preventDefault(); key = $("key").value; $("key").value = ""; load(); });
  $("lock").addEventListener("click", () => lock(""));
  $("refresh").addEventListener("click", load);
  let clearArmed = false;
  $("clear").addEventListener("click", async () => {
    if (!clearArmed) { clearArmed = true; $("clear").textContent = "click again to delete every report"; setTimeout(() => { clearArmed = false; $("clear").textContent = "clear all"; }, 4000); return; }
    try { await call("/admin/dismiss", { all: true }); load(); } catch (e) { toast(e.message); }
  });
  if (key) load();
})();
