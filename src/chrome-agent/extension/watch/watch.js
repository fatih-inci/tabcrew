// Live view of one chat task: what the agent runs, edits and says while it works (task_progress),
// and the answer it posted. Opened from the Watch link under the task in the chat, or the popup.
const $ = (id) => document.getElementById(id);
const taskId = new URLSearchParams(location.search).get("task") || "";
const KIND = { cmd: "Command", edit: "Files", say: "Message", think: "Thinking", tool: "Tool", plan: "Plan", error: "Error" };
const MARK = { ok: "✓", fail: "✕" };
let task = null;
let shown = "";
let follow = true; // keep the newest step in view until the user scrolls up
let bodyOpen = false;

const dur = (ms) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, "0")} s`;
};
const offset = (t) => {
  if (!task?.took || !t) return "";
  const s = Math.max(0, Math.round((t - task.took) / 1000));
  return `+${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};
function toast(text) {
  const t = $("toast");
  t.textContent = text;
  t.classList.add("show");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.remove("show"), 1400);
}

// "update src/a.js" lines from an edit step (codex: "<kind> <path>", claude: just the path).
const fileLines = (text) => text.split("\n").filter(Boolean).map((l) => {
  const m = /^(add|update|delete|modify|create|remove)\s+(.+)$/i.exec(l.trim());
  return m ? { kind: m[1].toLowerCase().replace("create", "add").replace("modify", "update").replace("remove", "delete"), path: m[2] } : { kind: "update", path: l.trim() };
});

function stepEl(st, keepOpen) {
  const li = el("li", `step ${st.kind} ${st.status}`);
  li.dataset.id = st.id;
  li.append(el("span", "dot", MARK[st.status] || ""));
  const body = el("div", "body");
  const head = el("div", "head2");
  head.append(el("span", "k", KIND[st.kind] || st.kind), el("span", "t", offset(st.at)));
  body.append(head);
  if (st.kind === "edit") {
    for (const f of fileLines(st.text)) {
      const row = el("div", "fl");
      row.append(el("span", `badge ${f.kind}`, f.kind), el("span", "mono", f.path));
      body.append(row);
    }
  } else if (st.kind === "think" && st.text.length > 220) {
    const d = el("details");
    d.append(el("summary", null, st.text.slice(0, 120).replace(/\s+\S*$/, "") + "…"), el("div", "txt", st.text));
    if (keepOpen.has(st.id)) d.open = true;
    body.append(d);
  } else {
    body.append(el(st.kind === "cmd" ? "code" : "div", "txt", st.text));
  }
  if (st.out && st.out.trim()) {
    const d = el("details");
    d.dataset.out = "1";
    const lines = st.out.trim().split("\n").length;
    d.append(el("summary", null, `Output · ${lines} line${lines === 1 ? "" : "s"}`), el("pre", null, st.out));
    // A running or failed command shows its output; the user's own choice wins after that.
    d.open = keepOpen.has(st.id) ? keepOpen.get(st.id) : st.status !== "ok";
    body.append(d);
  }
  li.append(body);
  return li;
}

function render(t) {
  task = t;
  if (!t) { document.querySelector(".layout").hidden = true; $("missing").hidden = false; return; }
  const working = t.state === "delivered";
  const STATE = {
    queued: ["Waiting for an agent", ""],
    delivered: [t.now ? t.now : "Working", "run"],
    replied: ["Answered", "ok"],
    stopped: [t.byUser ? "Stopped by you" : "Stopped: runner turned off", "bad"],
  };
  const [label, cls] = STATE[t.state] || [t.state, ""];
  document.title = `${working ? "● " : ""}${t.title || "tabcrew task"}`;
  $("title").textContent = t.title || t.id;
  $("meta").textContent = [t.agent || `to ${t.to}`, t.site].filter(Boolean).join(" · ");
  $("state").textContent = label;
  $("state").className = `chip ${cls}`;
  $("stop").hidden = !["queued", "delivered"].includes(t.state);
  $("progress").hidden = !working;

  $("body").textContent = t.body || "";
  $("body").classList.toggle("clamp", !bodyOpen);
  $("more").hidden = bodyOpen || (t.body || "").split("\n").length <= 4 && (t.body || "").length < 400;

  // Facts
  $("fStatus").textContent = { queued: "Queued", delivered: "Working", replied: "Answered", stopped: "Stopped" }[t.state] || t.state;
  $("fTime").textContent = t.took ? dur((t.done || Date.now()) - t.took) : "–";
  const cmds = t.steps.filter((s) => s.kind === "cmd");
  const failed = cmds.filter((s) => s.status === "fail").length;
  $("fCmds").textContent = `${cmds.length}${failed ? ` · ${failed} failed` : ""}`;
  const files = new Map();
  for (const s of t.steps.filter((x) => x.kind === "edit")) for (const f of fileLines(s.text)) files.set(f.path, f.kind);
  $("filesCard").hidden = !files.size;
  $("files").replaceChildren(...[...files].map(([p, k]) => {
    const li = el("li");
    const span = el("span", "p mono", p);
    span.title = p;
    li.append(el("span", `badge ${k}`, k), span);
    return li;
  }));
  if (t.session) {
    $("resumeCmd").textContent = /codex/i.test(t.agent || "") ? `codex resume ${t.session}` : `claude --resume ${t.session}`;
    $("resumeCard").hidden = false;
  }
  if (t.url) { $("chat").href = t.url; $("chat").hidden = false; }

  // Steps: rebuilt only when they change, keeping what the user opened or closed.
  const key = JSON.stringify(t.steps);
  if (key !== shown) {
    const keepOpen = new Map([...document.querySelectorAll(".step details")].map((d) => [d.closest(".step").dataset.id, d.open]));
    $("steps").replaceChildren(...t.steps.map((st) => stepEl(st, keepOpen)));
    shown = key;
    toBottom();
  } else {
    for (const n of document.querySelectorAll(".step .t")) n.textContent = offset(t.steps.find((s) => s.id === n.closest(".step").dataset.id)?.at);
  }
  $("empty").hidden = t.steps.length > 0;
  $("empty").textContent = t.state === "queued" ? "No agent has taken the task yet." : working ? "Waiting for the agent's first step…" : "The agent reported no steps.";
  $("answerBox").hidden = !t.answer;
  $("answer").textContent = t.answer || "";
  showFollow();
  toBottom(); // also when the answer appears or an output grows
}

async function load() {
  try {
    const r = await chrome.runtime.sendMessage({ type: "TCA_TASK_GET", taskId });
    render(r?.task || null);
  } catch {}
}

// Auto-scroll: keep the newest step in view. Only the user's own scrolling up (wheel, touch, keys,
// the scrollbar) stops it; scrolling back to the bottom, or Follow, turns it on again.
const atBottom = () => innerHeight + scrollY >= document.documentElement.scrollHeight - 80;
function toBottom() {
  if (!follow) return;
  scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" });
  // The running command's output box follows its newest line too.
  for (const pre of document.querySelectorAll(".step.run pre")) pre.scrollTop = pre.scrollHeight;
}
const showFollow = () => { $("follow").hidden = follow || task?.state !== "delivered"; };
let userScroll = false;
const mark = () => { userScroll = true; };
addEventListener("wheel", (e) => { if (e.deltaY < 0) { follow = false; showFollow(); } else mark(); }, { passive: true });
addEventListener("touchmove", mark, { passive: true });
addEventListener("mousedown", (e) => { if (e.clientX > document.documentElement.clientWidth - 4) mark(); });
addEventListener("keydown", (e) => { if (["ArrowUp", "PageUp", "Home"].includes(e.key)) { follow = false; showFollow(); } else if (["ArrowDown", "PageDown", "End", " "].includes(e.key)) mark(); });
addEventListener("scroll", () => {
  if (atBottom()) follow = true;
  else if (userScroll) follow = false;
  userScroll = false;
  showFollow();
}, { passive: true });
// Opening an output or a thought to read it pauses following (Follow, or the bottom, resumes it).
$("steps").addEventListener("click", (e) => { if (e.target.closest("summary") && !atBottom()) { follow = false; showFollow(); } });
$("follow").onclick = () => { follow = true; showFollow(); toBottom(); };
$("more").onclick = () => { bodyOpen = true; render(task); };
$("copyResume").onclick = () => navigator.clipboard.writeText($("resumeCmd").textContent).then(() => toast("Copied"));
$("stop").onclick = async () => {
  $("stop").disabled = true;
  const r = await chrome.runtime.sendMessage({ type: "TCA_TASK_STOP", taskId }).catch(() => null);
  toast(r?.ok ? "Stopping the agent…" : "The task is not running");
  $("stop").disabled = false;
  load();
};
chrome.runtime.onMessage.addListener((m) => { if (m?.type === "TCA_TASK_CHANGED" && m.taskId === taskId) load(); });
load();
setInterval(load, 2000); // also keeps the time moving
