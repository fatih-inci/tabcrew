// Chat tasks: work handed from an AI chat tab (ChatGPT, Gemini, DeepSeek) to a coding agent on
// this machine, and the agent's answer back into the same chat.
//
//   chat writes a tabcrew-task block → content/tasks.js sends it as soon as the reply shows it
//   → submit() queues it → an agent waiting in task_listen gets it → task_reply posts the
//   answer into the chat tab as a "tabcrew-result" message.
//
// The user decides in the chat; the block is sent without a click. Only blocks the content
// script saw being written are sent by themselves: blocks in an old chat that loads already
// written get a button, so opening a chat never runs its tasks again.
import { ToolError } from "./router.js";

const KEY = "tca_tasks";          // session storage: the task list survives a service-worker restart
const MAX_TASKS = 50;
const LISTEN_DEFAULT_S = 45;      // below Codex's default 60 s MCP tool timeout
const LISTEN_MAX_S = 100;         // below the MCP server's 120 s tool timeout
const ACTIVE_MS = 3 * 60 * 1000;  // an agent counts as listening this long after its last task_listen
const WORK_MS = 60 * 60 * 1000;   // ...and as busy this long after it took a task it has not answered
const MAX_STEPS = 200;            // task_progress steps kept per task (the watch page shows them)
const STEP_TEXT = 1000, STEP_OUT = 2000;
const KINDS = new Set(["cmd", "edit", "say", "think", "tool", "plan", "error"]);

/** Does a task addressed `to` go to the agent called `agentName` ("Codex · my-repo")? */
export function matches(to, agentName) {
  const t = String(to || "").trim().toLowerCase();
  if (!t || t === "any" || t === "*") return true;
  const n = String(agentName || "").toLowerCase();
  return t.split(/[\s,]+/).filter(Boolean).every((w) => n.includes(w));
}

export function createTasks({ storage = chrome.storage.session, notifyTab = defaultNotify, onChange = defaultChange, now = Date.now } = {}) {
  let tasks = null;
  const listeners = new Map(); // agentId -> {name, seen, waiting, wake}

  async function load() {
    if (!tasks) tasks = (await storage.get(KEY))[KEY] || [];
    return tasks;
  }
  const save = () => storage.set({ [KEY]: tasks });

  // An agent doing a task does not call task_listen; it stays (busy) until it answers.
  const working = (id, t = now()) => (tasks || []).some((x) => x.state === "delivered" && x.agent?.id === id && t - (x.took || 0) <= WORK_MS);

  function activeListeners() {
    const t = now();
    for (const [id, l] of listeners) if (!l.waiting && t - l.seen > ACTIVE_MS && !working(id, t)) listeners.delete(id);
    return [...listeners.entries()].map(([id, l]) => ({ id, name: l.name, waiting: l.waiting }));
  }

  // now: what the agent is doing at the moment (the last step it reported), for the bar in the chat.
  const view = (x) => ({ key: x.key, id: x.id, to: x.to, title: x.title, state: x.state, agent: x.agent?.name || null, at: x.at, site: x.site, now: x.state === "delivered" ? x.now || null : null, steps: x.steps?.length || 0, byUser: !!x.byUser });

  function notify(x) {
    notifyTab(x.tabId, { type: "TCA_TASK_STATE", task: view(x), listeners: activeListeners() });
    onChange(x.id);
  }

  /** Called by the content script: a new block in the chat's reply, or the user's click. */
  async function submit({ key, to, title, body }, { tabId, url, site }) {
    await load();
    if (typeof body !== "string" || !body.trim()) throw new Error("empty task");
    key = String(key || "").slice(0, 80);
    const old = tasks.find((x) => x.key === key && x.state !== "failed");
    const live = activeListeners();
    // An agent that took the task and then stopped listening (its session closed) never answers:
    // a new click queues the task again.
    if (old && (old.state === "stopped" || (old.state === "delivered" && !live.some((l) => l.id === old.agent?.id)))) {
      old.state = "queued";
      old.agent = null;
      old.steps = [];
      old.now = null;
      old.byUser = false;
      old.answer = null;
      await save();
      for (const l of listeners.values()) if (l.waiting && matches(old.to, l.name)) l.wake?.();
      return { task: view(old), listeners: activeListeners() };
    }
    if (old) return { task: view(old), listeners: live };
    const x = {
      id: `t${Math.random().toString(36).slice(2, 8)}`,
      key, to: String(to || "any").slice(0, 60), title: String(title || "").slice(0, 200), body: body.slice(0, 100000),
      tabId, url, site, at: now(), state: "queued", agent: null,
    };
    tasks.push(x);
    while (tasks.length > MAX_TASKS) tasks.shift();
    await save();
    // Wake every waiting agent this task is for; the first one to run claims it.
    for (const l of listeners.values()) if (l.waiting && matches(x.to, l.name)) l.wake?.();
    return { task: view(x), listeners: activeListeners() };
  }

  async function claim(agent) {
    await load();
    const x = tasks.find((t) => t.state === "queued" && matches(t.to, agent.name));
    if (!x) return null;
    x.state = "delivered";
    x.agent = { id: agent.id, name: agent.name };
    x.took = now();
    await save();
    notify(x);
    return x;
  }

  /** task_listen: return the next task for this agent, waiting up to `wait` seconds for one. */
  async function listen({ wait } = {}, { agent, signal } = {}) {
    if (!agent) throw new ToolError("task_listen needs an agent identity (call it through the tabcrew MCP server)", "task_no_agent");
    const l = listeners.get(agent.id) || { name: agent.name, seen: 0, waiting: false, wake: null };
    l.name = agent.name;
    l.seen = now();
    listeners.set(agent.id, l);
    const until = now() + Math.min(Math.max(Number(wait) || LISTEN_DEFAULT_S, 1), LISTEN_MAX_S) * 1000;
    l.waiting = true;
    try {
      for (;;) {
        const x = await claim(agent);
        if (x) {
          return JSON.stringify({
            task: { id: x.id, to: x.to, title: x.title, body: x.body, site: x.site, chatUrl: x.url },
            next: "Do the task in your own workspace. Then call task_reply with this taskId and your answer (what you did, results, anything the chat should know). The answer is posted into the chat it came from. Then call task_listen again to keep listening.",
          });
        }
        const left = until - now();
        if (left <= 0 || signal?.aborted) break;
        await new Promise((res) => {
          const timer = setTimeout(res, Math.min(left, 10000));
          l.wake = () => { clearTimeout(timer); res(); };
          signal?.addEventListener("abort", l.wake, { once: true });
        });
        l.wake = null;
      }
    } finally {
      l.waiting = false;
      l.wake = null;
      l.seen = now();
      // Cancelled: the agent's MCP connection closed (session ended, runner turned off).
      if (signal?.aborted && !working(agent.id)) listeners.delete(agent.id);
    }
    return JSON.stringify({ task: null, next: "No task yet. Call task_listen again to keep listening." });
  }

  /** task_reply: post the agent's answer into the chat the task came from. */
  async function reply({ taskId, text, final = true } = {}, { agent } = {}, { getTab, checkPerm, send }) {
    await load();
    const x = tasks.find((t) => t.id === taskId);
    if (!x) throw new ToolError(`No task ${taskId}. Tasks you can answer come from task_listen.`, "task_not_found");
    if (!agent || x.agent?.id !== agent.id) throw new ToolError(`Task ${taskId} was given to another agent.`, "task_not_yours");
    if (typeof text !== "string" || !text.trim()) throw new ToolError("text is required (or path, a local text file)", "input_invalid");
    if (x.state === "stopped") throw new ToolError(`The user stopped task ${taskId}; nothing was posted.`, "task_stopped");
    let tab;
    try { tab = await getTab(x.tabId); } catch { throw new ToolError(`The chat tab of task ${taskId} was closed.`, "task_tab_closed"); }
    const host = (u) => { try { return new URL(u).host; } catch { return ""; } };
    if (host(tab.url) !== host(x.url)) throw new ToolError(`The chat tab of task ${taskId} now shows another site (${host(tab.url)}).`, "task_tab_moved");
    await checkPerm("type", tab.url, "task_reply");
    const head = `tabcrew-result from ${agent.name}${final ? "" : " (progress)"}\ntask: ${x.title || x.id}`;
    const out = await send(tab, `${head}\n\n${text.trim()}`);
    let r = out;
    try { r = typeof out === "string" ? JSON.parse(out) : out; } catch {}
    if (r?.ok) {
      if (final) { x.state = "replied"; x.done = now(); x.answer = text.trim().slice(0, 20000); }
      await save();
      notify(x);
    }
    return JSON.stringify({ taskId, ...r, ...(r?.ok ? {} : { next: r?.err === "still_generating" ? "The chat is still writing. Wait a few seconds and call task_reply again." : "The answer was not posted; see err." }) });
  }

  /** task_progress: the agent reports what it is doing (commands, edits, messages) while it works. */
  async function progress({ taskId, steps, session } = {}, { agent } = {}) {
    await load();
    const x = tasks.find((t) => t.id === taskId);
    if (!x) throw new ToolError(`No task ${taskId}.`, "task_not_found");
    if (!agent || x.agent?.id !== agent.id) throw new ToolError(`Task ${taskId} was given to another agent.`, "task_not_yours");
    if (!Array.isArray(steps)) throw new ToolError("steps must be a list", "input_invalid");
    // The user pressed Stop: tell the agent to end the work (the runner kills its agent).
    if (x.state === "stopped") return JSON.stringify({ ok: false, stop: true, next: "The user stopped this task. Stop working on it and do not reply." });
    x.steps ||= [];
    if (typeof session === "string" && session.trim()) x.session = session.trim().slice(0, 120);
    for (const st of steps.slice(0, 100)) {
      if (!st || !KINDS.has(st.kind)) continue;
      const step = {
        id: String(st.id || `s${x.steps.length}`).slice(0, 40),
        kind: st.kind,
        text: String(st.text || "").slice(0, STEP_TEXT),
        status: ["run", "ok", "fail"].includes(st.status) ? st.status : "ok",
        ...(st.out ? { out: String(st.out).slice(-STEP_OUT) } : {}),
        at: now(),
      };
      const i = x.steps.findIndex((s) => s.id === step.id);
      if (i >= 0) x.steps[i] = { ...step, at: x.steps[i].at }; else x.steps.push(step);
    }
    if (x.steps.length > MAX_STEPS) x.steps = x.steps.slice(-MAX_STEPS);
    const cur = [...x.steps].reverse().find((s) => s.status === "run") || x.steps.at(-1);
    x.now = cur ? nowLabel(cur) : null;
    await save();
    notify(x);
    return JSON.stringify({ ok: true, steps: x.steps.length });
  }

  /** The user turned the runner off: its unfinished tasks are stopped (the bar offers Send again). */
  async function stopAgents(isTheirs) {
    await load();
    for (const x of tasks) {
      if (x.state !== "delivered" || !x.agent || !isTheirs(x.agent.id)) continue;
      x.state = "stopped";
      x.now = null;
      x.done = now();
      listeners.delete(x.agent.id);
      notify(x);
    }
    await save();
  }

  /** The user pressed Stop on one task (watch page or the bar in the chat). */
  async function stop(taskId) {
    await load();
    const x = tasks.find((t) => t.id === taskId);
    if (!x || !["queued", "delivered"].includes(x.state)) return false;
    x.state = "stopped";
    x.now = null;
    x.done = now();
    x.byUser = true;
    await save();
    notify(x);
    return true;
  }

  /** Remove a task from the list (the popup's trash icon). A running one is stopped first. */
  async function remove(taskId) {
    await load();
    const i = tasks.findIndex((t) => t.id === taskId);
    if (i < 0) return false;
    if (["queued", "delivered"].includes(tasks[i].state)) await stop(taskId);
    const [x] = tasks.splice(i, 1);
    await save();
    notifyTab(x.tabId, { type: "TCA_TASK_STATE", task: { key: x.key, id: x.id }, removed: true, listeners: activeListeners() });
    onChange(x.id);
    return true;
  }

  /** Everything about one task, for the watch page. */
  async function get(taskId) {
    await load();
    const x = tasks.find((t) => t.id === taskId);
    if (!x) return null;
    return { ...view(x), body: x.body, url: x.url, took: x.took || null, done: x.done || null, steps: x.steps || [], session: x.session || null, answer: x.answer || null, byUser: !!x.byUser };
  }

  async function info(match) {
    await load();
    return { tasks: tasks.filter(match || (() => true)).map(view), listeners: activeListeners() };
  }

  return { submit, listen, reply, progress, stop, remove, stopAgents, get, info, activeListeners };
}

/** A short line for the bar: "Running npm test", "Editing src/app.js". */
export function nowLabel(st) {
  const t = st.text.split("\n")[0].slice(0, 80);
  switch (st.kind) {
    case "cmd": return st.status === "run" ? `Running ${t}` : `Ran ${t}`;
    case "edit": return `Editing ${t}`;
    case "tool": return `Using ${t}`;
    case "think": return "Thinking";
    case "plan": return "Planning";
    case "error": return `Error: ${t}`;
    default: return t;
  }
}

function defaultChange(taskId) {
  try { chrome.runtime.sendMessage({ type: "TCA_TASK_CHANGED", taskId })?.catch?.(() => {}); } catch {}
}

function defaultNotify(tabId, msg) {
  if (tabId != null) chrome.tabs.sendMessage(tabId, msg).catch(() => {});
}
