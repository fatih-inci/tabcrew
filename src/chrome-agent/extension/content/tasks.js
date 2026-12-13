// Chat tasks, in the chat page (ChatGPT, Gemini, DeepSeek): finds tabcrew-task blocks in the
// chat's replies, shows a bar under each, and sends a new block to the coding agents (task_listen,
// lib/tasks.js) by itself once the reply is finished. See lib/task-protocol.js for the format the
// chat is taught.
//
// Only a block in a new reply is sent by itself, once the reply stopped changing. A reply is new
// when this page saw it being written (first seen without the block's end line), or when its
// message id first shows up after the chat finished loading (ChatGPT adds the reply's element
// only when it is done). Replies of an old chat are there when it loads, so their blocks get a
// button instead and opening a chat never runs its tasks again. A block is sent by itself once;
// chrome.storage.local remembers it across restarts.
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

  // ---------- which blocks go by themselves ----------
  const SETTLE_MS = 1500;               // the reply has not changed this long: the chat is done writing
  const growing = new WeakSet();        // replies seen before their block was finished
  const lastText = new WeakMap(), changedAt = new WeakMap(), firstLen = new WeakMap();
  const LOAD_MS = 4000;                 // replies that show up this soon after a chat opens are old
  const idSeen = new Map();             // reply message id -> was it new when first seen
  let chatPath = location.pathname, chatOpened = Date.now();
  const replyId = (r) => r.getAttribute("data-content-search-unit-key") || r.closest("[data-message-id]")?.getAttribute("data-message-id") || null;
  const sentIdx = new WeakMap();        // reply -> indexes of its blocks already sent by themselves
  const AUTO_KEY = "tca_auto_sent";
  let autoSent = null;                  // keys sent by themselves, in any tab, kept across restarts
  const autoLoaded = chrome.storage.local.get(AUTO_KEY).then((r) => { autoSent = new Set(r[AUTO_KEY] || []); }).catch(() => { autoSent = new Set(); });
  const rememberAuto = (key) => {
    autoSent.add(key);
    chrome.storage.local.set({ [AUTO_KEY]: [...autoSent].slice(-300) }).catch(() => {});
  };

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
    if (msg.removed) states.delete(msg.task.key); // removed in the popup: the bar offers Send again
    else states.set(msg.task.key, msg.task);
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
      .s{opacity:.8;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      a{font-weight:600;color:inherit;cursor:pointer;text-decoration:underline;text-underline-offset:2px}
      @media (prefers-color-scheme:dark){button{background:#f2f2f2;color:#111}}
    </style><div class="b"><span class="t"></span><span class="s"></span><a class="w" role="button" tabindex="0" hidden>Watch</a><a class="x" role="button" tabindex="0" hidden>Stop</a><button type="button"></button></div>`;
    const label = root.querySelector(".t"), status = root.querySelector(".s"), btn = root.querySelector("button"), watch = root.querySelector(".w"), stopEl = root.querySelector(".x");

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
      // Live view of the work in a new tab, once an agent has taken the task.
      watch.hidden = !st || !["delivered", "replied", "stopped"].includes(st.state);
      stopEl.hidden = !st || !["queued", "delivered"].includes(st.state);
      const pending = !st && bar.auto; // a new block, sent by itself when the reply is finished
      btn.hidden = pending || (!!st && st.state !== "failed" && st.state !== "stopped" && !orphan);
      btn.disabled = false;
      btn.textContent = orphan || st?.state === "stopped" ? "Send again" : who.length ? `Send to ${who[0].name}` : `Send to ${prettyTo(task.to)}`;
      status.textContent = pending ? "Sending when the reply is finished…"
        : !st ? (who.length ? "From earlier in this chat" : "From earlier in this chat; no agent listening")
        : st.state === "queued" ? (who.length ? `Sent to ${who[0].name}` : "Queued: no agent is listening yet")
        : orphan ? `${st.agent} stopped listening before it answered`
        : st.state === "delivered" ? (st.now ? `${st.agent}: ${st.now}…` : `${st.agent} is working on it…`)
        : st.state === "stopped" ? (st.byUser ? "Stopped by you" : `Stopped: ${st.agent || "the runner"} was turned off`)
        : st.state === "replied" ? `Answered by ${st.agent}`
        : "";
    };
    const submit = async () => {
      btn.disabled = true;
      const r = await ask({ type: "TCA_TASK_SUBMIT", task: { key: task.key, to: task.to, title: task.title, body: task.body } });
      if (r?.task) { states.set(task.key, r.task); listeners = r.listeners || listeners; bar.auto = false; render(); }
      else { bar.auto = false; render(); status.textContent = `Could not send the task${r?.error ? `: ${r.error}` : ""}`; }
    };
    const openWatch = (e) => {
      if (!e.isTrusted) return;
      const st = states.get(task.key);
      if (st?.id) ask({ type: "TCA_TASK_WATCH", taskId: st.id });
    };
    watch.addEventListener("click", openWatch);
    const stopTask = (e) => {
      if (!e.isTrusted) return; // only the user's own click
      const st = states.get(task.key);
      if (st?.id) ask({ type: "TCA_TASK_STOP", taskId: st.id });
    };
    stopEl.addEventListener("click", stopTask);
    stopEl.addEventListener("keydown", (e) => { if (e.key === "Enter") stopTask(e); });
    watch.addEventListener("keydown", (e) => { if (e.key === "Enter") openWatch(e); });
    btn.addEventListener("click", (e) => {
      // Only the user's own click: a page script calling click() gives isTrusted false.
      if (e.isTrusted) submit();
    });
    const bar = { host, task, render, submit, auto: false };
    return bar;
  }

  // ---------- scanning ----------
  function scan() {
    const now = Date.now();
    // Another chat opened in the same page (the sites are single-page apps): its replies are old.
    if (location.pathname !== chatPath) {
      // A new chat gets its address while its first reply is written; that reply still counts.
      const fromNew = chatPath === "/" || chatPath === "/app";
      chatPath = location.pathname;
      if (!fromNew) chatOpened = now;
    }
    const replies = outermost([...document.querySelectorAll(REPLY)]);
    for (const r of replies) {
      const id = replyId(r);
      if (id && !idSeen.has(id)) idSeen.set(id, now - chatOpened > LOAD_MS);
    }
    for (const reply of replies) {
      // textContent first: it needs no layout, and this runs while replies stream in.
      const raw = reply.textContent || "";
      // Watched from (nearly) empty: a reply being written now, not an old one the page loads.
      if (!firstLen.has(reply)) firstLen.set(reply, raw.length);
      if (!raw.includes("end tabcrew-task")) { if (firstLen.get(reply) < 400) growing.add(reply); continue; }
      // A reply we watched being written, and the latest one: wait until it stops changing, then
      // send its new blocks.
      const id = replyId(reply);
      const fresh = (growing.has(reply) || (id && idSeen.get(id))) && reply === replies[replies.length - 1];
      if (fresh && lastText.get(reply) !== raw) { lastText.set(reply, raw); changedAt.set(reply, now); later(SETTLE_MS + 100); }
      const auto = fresh ? { reply, settled: now - changedAt.get(reply) >= SETTLE_MS } : null;
      const text = reply.innerText || "";
      // Place each bar after the code block that holds its task; without a block, after the reply.
      const blocks = outermost([...reply.querySelectorAll(BLOCK)]);
      const placed = new Set();
      let i = 0;
      for (const blk of blocks) {
        for (const t of findTasks(blk.innerText || "")) { attach(t, blk, auto, i++); placed.add(t.key); }
      }
      for (const t of findTasks(text)) if (!placed.has(t.key)) attach(t, reply.lastElementChild || reply, auto, i++);
    }
  }
  function attach(task, after, auto, idx) {
    let b = bars.get(task.key);
    if (!b) { b = makeBar(task); bars.set(task.key, b); b.auto = !!auto && !states.has(task.key); b.render(); }
    if (auto && b.auto) sendByItself(b, auto, idx);
    // The site may re-render its message and drop our node: put it back.
    if (!b.host.isConnected || b.host.previousElementSibling !== after) after.after(b.host);
    // The text color of the reply around it (the page body's color can differ, e.g. on DeepSeek).
    const color = getComputedStyle(after.parentElement || document.body).color;
    if (b.host.style.color !== color) b.host.style.color = color;
  }

  // Once per block: by its key (also across tabs and restarts) and by its place in the reply (the
  // site may re-render a finished reply a little differently, which changes the key).
  async function sendByItself(b, { reply, settled }, idx) {
    if (!settled || b.sending) return;
    b.sending = true;
    await autoLoaded;
    const done = sentIdx.get(reply) || new Set();
    if (autoSent.has(b.task.key) || done.has(idx)) { b.auto = false; b.render(); return; }
    done.add(idx);
    sentIdx.set(reply, done);
    rememberAuto(b.task.key);
    await b.submit();
  }

  let timer = null, lateTimer = null;
  const schedule = () => { if (!timer) timer = setTimeout(() => { timer = null; scan(); }, 500); };
  // A rescan after the reply had time to settle, even if the page stays quiet.
  const later = (ms) => { clearTimeout(lateTimer); lateTimer = setTimeout(scan, ms); };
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
