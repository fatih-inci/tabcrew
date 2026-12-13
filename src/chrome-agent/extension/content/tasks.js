// Chat tasks, in the chat page (ChatGPT, Gemini, DeepSeek): finds tabcrew-task blocks in the
// chat's replies and shows a "Send to …" bar under each. A real click queues the task for a
// coding agent that listens with task_listen (lib/tasks.js). See lib/task-protocol.js for the
// format the chat is taught.
(() => {
  if (window.__tcaTasks) return;
  window.__tcaTasks = true;

  // Assistant replies only: a block in a user message (the setup text, a pasted example) or in a
  // tabcrew-result never gets a button.
  const REPLY = [
    '[data-content-search-unit-key$=":assistant"]', '[data-message-author-role="assistant"]', // ChatGPT
    "model-response",                                                                          // Gemini
    ".ds-assistant-message-main-content",                                                      // DeepSeek
  ].join(",");
  // Code blocks: a bare <pre>, or the site's box around it (header with the language and buttons).
  // The box is preferred, so a block whose language is tabcrew-task is found too.
  const BLOCK = "pre,[data-code-block],code-block,.md-code-block";
  const { findTasks: parseTasks } = globalThis.__tcaTaskFormat; // content/task-format.js
  const findTasks = (text) => parseTasks(text, location.host);
  const outermost = (els) => els.filter((e) => !els.some((o) => o !== e && o.contains(e)));

  // ---------- state from the extension ----------
  const bars = new Map();  // key -> {host, task, render}
  const states = new Map(); // key -> task view from lib/tasks.js
  let listeners = [];

  const ask = (msg) => chrome.runtime.sendMessage(msg).catch(() => null);
  async function refresh() {
    const r = await ask({ type: "TCA_TASK_INFO" });
    if (!r) return;
    listeners = r.listeners || [];
    for (const t of r.tasks || []) states.set(t.key, t);
    for (const b of bars.values()) b.render();
  }
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type !== "TCA_TASK_STATE") return;
    listeners = msg.listeners || listeners;
    states.set(msg.task.key, msg.task);
    bars.get(msg.task.key)?.render();
  });

  // ---------- the bar under a task block ----------
  const prettyTo = (to) => (!to || /^(any|\*)$/i.test(to) ? "an agent" : to.replace(/\b\w/g, (c) => c.toUpperCase()));
  const matchesTo = (to, name) => { const t = String(to || "").trim().toLowerCase(); if (!t || t === "any" || t === "*") return true; const n = name.toLowerCase(); return t.split(/[\s,]+/).filter(Boolean).every((w) => n.includes(w)); };

  function makeBar(task) {
    const host = document.createElement("div");
    host.dataset.tcaTask = task.key;
    host.style.cssText = "all:initial;display:block;margin:6px 0 12px";
    const root = host.attachShadow({ mode: "closed" });
    root.innerHTML = `<style>
      .b{display:flex;align-items:center;gap:10px;flex-wrap:wrap;font:13px/1.4 system-ui,-apple-system,"Segoe UI",sans-serif;
         padding:8px 10px;border:1px solid rgba(127,127,127,.35);border-radius:10px;color:inherit}
      .t{flex:1;min-width:160px;opacity:.85;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .t b{font-weight:600}
      button{font:inherit;font-weight:600;padding:5px 12px;border-radius:8px;border:0;background:#111;color:#fff;cursor:pointer}
      button:disabled{opacity:.5;cursor:default}
      .s{opacity:.8}
      @media (prefers-color-scheme:dark){button{background:#f2f2f2;color:#111}}
    </style><div class="b"><span class="t"></span><span class="s"></span><button type="button"></button></div>`;
    const label = root.querySelector(".t"), status = root.querySelector(".s"), btn = root.querySelector("button");

    const render = () => {
      const st = states.get(task.key);
      const who = listeners.filter((l) => matchesTo(task.to, l.name));
      label.innerHTML = "";
      const b = document.createElement("b");
      b.textContent = "tabcrew task";
      label.append(b, ` for ${prettyTo(task.to)}: ${task.title}`);
      label.title = task.body;
      // The agent that took it stopped listening (its session closed): offer to send it again.
      const orphan = st?.state === "delivered" && !listeners.some((l) => l.name === st.agent);
      btn.hidden = !!st && st.state !== "failed" && !orphan;
      btn.disabled = false;
      btn.textContent = orphan ? "Send again" : who.length ? `Send to ${who[0].name}` : `Send to ${prettyTo(task.to)}`;
      status.textContent = !st ? (who.length ? "" : "no agent listening yet; it waits in the queue")
        : st.state === "queued" ? "Queued: waiting for an agent to call task_listen"
        : orphan ? `${st.agent} stopped listening before it answered`
        : st.state === "delivered" ? `${st.agent} is working on it…`
        : st.state === "replied" ? `Answered by ${st.agent}`
        : "";
    };
    btn.addEventListener("click", async (e) => {
      // Only the user's own click: a page script calling click() gives isTrusted false.
      if (!e.isTrusted) return;
      btn.disabled = true;
      const r = await ask({ type: "TCA_TASK_SUBMIT", task: { key: task.key, to: task.to, title: task.title, body: task.body } });
      if (r?.task) { states.set(task.key, r.task); listeners = r.listeners || listeners; }
      else status.textContent = `Could not queue the task${r?.error ? `: ${r.error}` : ""}`;
      render();
    });
    return { host, task, render };
  }

  // ---------- scanning ----------
  function scan() {
    for (const reply of outermost([...document.querySelectorAll(REPLY)])) {
      // textContent first: it needs no layout, and this runs while replies stream in.
      if (!(reply.textContent || "").includes("end tabcrew-task")) continue;
      const text = reply.innerText || "";
      // Place each bar after the code block that holds its task; without a block, after the reply.
      const blocks = outermost([...reply.querySelectorAll(BLOCK)]);
      const placed = new Set();
      for (const blk of blocks) {
        for (const t of findTasks(blk.innerText || "")) { attach(t, blk); placed.add(t.key); }
      }
      for (const t of findTasks(text)) if (!placed.has(t.key)) attach(t, reply.lastElementChild || reply);
    }
  }
  function attach(task, after) {
    let b = bars.get(task.key);
    if (!b) { b = makeBar(task); bars.set(task.key, b); b.render(); }
    // The site may re-render its message and drop our node: put it back.
    if (!b.host.isConnected || b.host.previousElementSibling !== after) after.after(b.host);
    // The text color of the reply around it (the page body's color can differ, e.g. on DeepSeek).
    const color = getComputedStyle(after.parentElement || document.body).color;
    if (b.host.style.color !== color) b.host.style.color = color;
  }

  let timer = null;
  const schedule = () => { if (!timer) timer = setTimeout(() => { timer = null; scan(); }, 500); };
  new MutationObserver((recs) => {
    // Ignore our own bars changing.
    if (recs.every((r) => r.target instanceof Element && r.target.closest?.("[data-tca-task]"))) return;
    schedule();
  }).observe(document.documentElement, { subtree: true, childList: true, characterData: true });
  schedule();
  refresh();
  // Who is listening changes without a page event; check now and then while bars are shown.
  setInterval(() => { if (bars.size && document.visibilityState === "visible") refresh(); }, 15000);
})();
