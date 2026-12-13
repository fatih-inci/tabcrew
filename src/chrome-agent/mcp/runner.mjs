#!/usr/bin/env node
// tabcrew runner: always listening for chat tasks, so you don't have to keep a Codex or Claude
// Code session waiting in task_listen.
//
//   node runner.mjs [--agent codex|claude] [--repo DIR] [--name "Codex · my-repo"]
//                   [--sandbox workspace-write] [--minutes 30] [-- extra args for the agent]
//
// It starts the tabcrew MCP server (server.js next to this file) as its own MCP client, waits in
// task_listen, and runs each task with the agent's headless mode in the repo:
//   codex:  codex exec -C <repo> --sandbox <sandbox> -o <file> -      (the task on stdin)
//   claude: claude -p --permission-mode acceptEdits                     (the task on stdin)
// Then it posts the agent's last message into the chat with task_reply and listens again. While
// it waits it calls no model, so an idle runner costs nothing.
//
// Usually the native host starts it (host/runner-ctl.js) when the user turns it on in the
// extension popup; then --parent is the host's pid and the runner ends when the host does.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, "server.js");
const LISTEN_S = 100;          // task_listen's longest wait
const REPLY_MAX = 8000;        // characters of the agent's answer posted into the chat

// ---------- options ----------
function parseArgs(argv) {
  const o = { agent: "codex", repo: process.cwd(), name: "", sandbox: "workspace-write", minutes: 30, parent: 0, browser: "", extra: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") { o.extra = argv.slice(i + 1); break; }
    const v = () => { if (i + 1 >= argv.length) usage(`${a} needs a value`); return argv[++i]; };
    if (a === "--agent") o.agent = v();
    else if (a === "--repo") o.repo = v();
    else if (a === "--name") o.name = v();
    else if (a === "--sandbox") o.sandbox = v();
    else if (a === "--minutes") o.minutes = Number(v());
    else if (a === "--parent") o.parent = Number(v());
    else if (a === "--browser") o.browser = v();
    else if (a === "-h" || a === "--help") usage();
    else usage(`unknown option ${a}`);
  }
  if (!["codex", "claude"].includes(o.agent)) usage("--agent is codex or claude");
  o.repo = path.resolve(o.repo);
  if (!fs.existsSync(o.repo)) usage(`no folder ${o.repo}`);
  if (!(o.minutes > 0)) usage("--minutes must be a positive number");
  // "runner" keeps it apart from an open Codex or Claude Code session in the same folder.
  o.name ||= `${o.agent === "codex" ? "Codex" : "Claude Code"} runner · ${path.basename(o.repo)}`;
  return o;
}
function usage(err) {
  if (err) console.error(`runner: ${err}`);
  console.error("usage: node runner.mjs [--agent codex|claude] [--repo DIR] [--name NAME] [--sandbox MODE] [--minutes N] [--parent PID] [--browser ID] [-- agent args]");
  process.exit(err ? 2 : 0);
}

const log = (...a) => console.log(new Date().toTimeString().slice(0, 8), ...a);

// Chrome on macOS and Linux starts the host (and so the runner) with a short PATH: add the
// places codex and claude usually live.
function widenPath() {
  if (process.platform === "win32") return;
  const home = os.homedir();
  const extra = ["/opt/homebrew/bin", "/usr/local/bin", `${home}/.local/bin`, `${home}/.npm-global/bin`, `${home}/.bun/bin`, `${home}/.volta/bin`, path.dirname(process.execPath)];
  const have = (process.env.PATH || "").split(":");
  process.env.PATH = [...have, ...extra.filter((d) => !have.includes(d))].join(":");
}

// ---------- a minimal MCP client over stdio ----------
function startServer(env) {
  const p = spawn(process.execPath, [SERVER], { env, stdio: ["pipe", "pipe", "inherit"] });
  const pending = new Map();
  let buf = "", id = 0, closed = null;
  p.stdout.setEncoding("utf8");
  p.stdout.on("data", (d) => {
    buf += d;
    for (let i; (i = buf.indexOf("\n")) >= 0;) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let m;
      try { m = JSON.parse(line); } catch { continue; }
      const w = pending.get(m.id);
      if (!w) continue;
      pending.delete(m.id);
      m.error ? w.reject(new Error(m.error.message || "MCP error")) : w.resolve(m.result);
    }
  });
  p.on("exit", (code) => {
    closed = new Error(`MCP server exited (${code})`);
    for (const w of pending.values()) w.reject(closed);
    pending.clear();
  });
  const request = (method, params) => new Promise((resolve, reject) => {
    if (closed) return reject(closed);
    const n = ++id;
    pending.set(n, { resolve, reject });
    p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: n, method, params }) + "\n");
  });
  const notify = (method, params) => p.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  // A tool's text answer, or an Error with the tool's message.
  async function call(name, args) {
    const r = await request("tools/call", { name, arguments: args });
    const text = (r?.content || []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
    if (r?.isError) throw new Error(text || `${name} failed`);
    return text;
  }
  return { request, notify, call, kill: () => p.kill(), get closed() { return closed; } };
}

// ---------- one agent session per chat ----------
// Tasks from the same chat continue the same Codex or Claude Code session, so the agent remembers
// what it did for that chat. The key is the chat's address (e.g. chatgpt.com/c/<id>); a chat
// without one (a new chat's start page) always gets a new session. Kept in a small file so a
// restarted runner (Chrome restarted) still finds them; entries older than SESSION_DAYS are dropped.
const SESSION_DAYS = 7, SESSION_MAX = 100;
export function chatKey(url) {
  try {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol) || u.pathname.replace(/\/+$/, "") === "") return "";
    return (u.host + u.pathname).replace(/\/+$/, "").toLowerCase();
  } catch { return ""; }
}
export function sessionStore(file, now = Date.now) {
  let map = {};
  try { map = JSON.parse(fs.readFileSync(file, "utf8")) || {}; } catch {}
  const fresh = (e) => e && typeof e.session === "string" && now() - (e.at || 0) < SESSION_DAYS * 864e5;
  return {
    get(key) { return key && fresh(map[key]) ? map[key].session : null; },
    set(key, session) {
      if (!key || !session) return;
      map[key] = { session, at: now() };
      const keep = Object.entries(map).filter(([, e]) => fresh(e)).sort((a, b) => b[1].at - a[1].at).slice(0, SESSION_MAX);
      map = Object.fromEntries(keep);
      try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(map)); } catch {}
    },
    forget(key) { if (map[key]) { delete map[key]; try { fs.writeFileSync(file, JSON.stringify(map)); } catch {} } },
  };
}

// ---------- running the agent ----------
function prompt(task, followUp) {
  return [
    followUp
      ? `Another task from the same AI chat (${task.site || "chat"}), handed to you through tabcrew. You did its earlier tasks in this session. The chat cannot see this repository; you work in it.`
      : `A task handed to you from an AI chat (${task.site || "chat"}) through tabcrew. The chat cannot see this repository; you work in it.`,
    "",
    `Title: ${task.title || "(none)"}`,
    "",
    task.body,
    "",
    "When you are done, end with a short report for the chat: what you did, the results (tests, output), and anything it should know. That last message is posted into the chat as your answer.",
  ].join("\n");
}

// The agent's live events, turned into task_progress steps:
//   codex exec --json            {"type":"item.started|item.completed","item":{type:"command_execution"|...}}
//   claude -p --output-format stream-json   {"type":"assistant","message":{content:[{type:"tool_use"}]}}
const unwrap = (cmd) => {
  // codex on Windows wraps commands: "...\powershell.exe" -Command 'npm test'
  const m = /^"?[^"]*?(?:powershell|pwsh|bash|sh|cmd)(?:\.exe)?"?\s+(?:-Command|-lc|-c|\/c)\s+(['"])([\s\S]*)\1\s*$/i.exec(String(cmd || "").trim());
  return m ? m[2].replace(/''/g, "'") : String(cmd || "");
};
export function codexStep(ev) {
  if (ev?.type === "thread.started") return { session: ev.thread_id };
  const it = ev?.item;
  if (!it || !/^item\.(started|updated|completed)$/.test(ev.type)) return ev?.type === "error" ? { step: { id: `e${Date.now()}`, kind: "error", text: ev.message || "error", status: "fail" } } : null;
  const done = ev.type === "item.completed";
  switch (it.type) {
    case "command_execution":
      return { step: { id: it.id, kind: "cmd", text: unwrap(it.command), status: !done ? "run" : it.exit_code === 0 ? "ok" : "fail", out: it.aggregated_output || "" } };
    case "file_change":
      return { step: { id: it.id, kind: "edit", text: (it.changes || []).map((c) => `${c.kind || "update"} ${c.path}`).join("\n") || "files", status: done ? (it.status === "failed" ? "fail" : "ok") : "run" } };
    case "agent_message": return done ? { step: { id: it.id, kind: "say", text: it.text || "", status: "ok" } } : null;
    case "reasoning": return done && it.text ? { step: { id: it.id, kind: "think", text: it.text, status: "ok" } } : null;
    case "todo_list": return { step: { id: it.id, kind: "plan", text: (it.items || []).map((x) => `${x.completed ? "[x]" : "[ ]"} ${x.text}`).join("\n"), status: "ok" } };
    case "mcp_tool_call": return { step: { id: it.id, kind: "tool", text: `${it.server || ""} ${it.tool || ""}`.trim(), status: !done ? "run" : it.status === "failed" ? "fail" : "ok" } };
    case "web_search": return { step: { id: it.id, kind: "tool", text: `web search: ${it.query || ""}`, status: done ? "ok" : "run" } };
    case "error": return { step: { id: it.id, kind: "error", text: it.message || "error", status: "fail" } };
    default: return null;
  }
}
export function claudeSteps(ev, pendingTools) {
  const out = [];
  if (ev?.type === "system" && ev.session_id) out.push({ session: ev.session_id });
  if (ev?.type === "assistant") {
    for (const c of ev.message?.content || []) {
      if (c.type === "text" && c.text?.trim()) out.push({ step: { id: `m${ev.message?.id || ""}${out.length}`, kind: "say", text: c.text, status: "ok" } });
      if (c.type === "tool_use") {
        const i = c.input || {};
        const [kind, text] = c.name === "Bash" ? ["cmd", i.command]
          : ["Edit", "Write", "MultiEdit", "NotebookEdit"].includes(c.name) ? ["edit", i.file_path || i.notebook_path]
          : ["tool", `${c.name} ${i.file_path || i.pattern || i.path || i.url || ""}`.trim()];
        const step = { id: c.id, kind, text: String(text || c.name), status: "run" };
        pendingTools.set(c.id, step);
        out.push({ step });
      }
    }
  }
  if (ev?.type === "user") {
    for (const c of ev.message?.content || []) {
      const st = c.type === "tool_result" && pendingTools.get(c.tool_use_id);
      if (!st) continue;
      const text = Array.isArray(c.content) ? c.content.map((x) => x.text || "").join("") : String(c.content || "");
      out.push({ step: { ...st, status: c.is_error ? "fail" : "ok", ...(st.kind === "cmd" ? { out: text } : {}) } });
    }
  }
  if (ev?.type === "result") out.push({ result: ev.result || "", session: ev.session_id });
  return out;
}

let current = null; // the agent working on a task now
/** Ends the agent and the commands it started (Turn off in the popup, Ctrl+C, the host gone). */
function stopAgent() {
  const p = current;
  current = null;
  if (!p?.pid) return;
  try {
    if (process.platform === "win32") spawn("taskkill", ["/pid", String(p.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).on("error", () => {});
    else process.kill(-p.pid, "SIGTERM");
  } catch { try { p.kill(); } catch {} }
}

// from: null (a new session), { resume: id } (continue it) or { fork: id } (a new session that
// starts with a copy of it: Codex lets only one program write to a session, so when the session
// is open elsewhere, in the Codex app or a terminal, a fork still carries its memory).
export function agentArgs(o, outFile, from = null) {
  if (o.agent === "codex") {
    // `codex exec resume|fork` take no -C or --sandbox: the folder is the working directory, and
    // the sandbox is set through its config key.
    const tail = ["-c", `sandbox_mode="${o.sandbox}"`, "--skip-git-repo-check", "--json", "-o", outFile, ...o.extra, "-"];
    if (from?.resume) return ["exec", "resume", from.resume, ...tail];
    if (from?.fork) return ["exec", "fork", from.fork, ...tail];
    return ["exec", "-C", o.repo, "--sandbox", o.sandbox, "--skip-git-repo-check", "--json", "-o", outFile, ...o.extra, "-"];
  }
  const id = from?.resume || from?.fork;
  return ["-p", ...(id ? ["--resume", id] : []), ...(from?.fork ? ["--fork-session"] : []), "--permission-mode", "acceptEdits", "--output-format", "stream-json", "--verbose", ...o.extra];
}

function runAgent(o, task, onSteps = () => {}, from = null) {
  return new Promise((resolve) => {
    const outFile = path.join(os.tmpdir(), `tabcrew-runner-${process.pid}-${task.id}.txt`);
    const cmd = o.agent === "codex" ? "codex" : "claude";
    const args = agentArgs(o, outFile, from);
    // No shell: the task text goes in on stdin, never on a command line. (codex and claude install
    // as real executables, also on Windows.)
    const p = spawn(cmd, args, { cwd: o.repo, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, detached: process.platform !== "win32" });
    current = p;
    let buf = "", err = "", result = "", tail = [], sessionId = null;
    const tools = new Map();
    const onLine = (line) => {
      if (!line.trim()) return;
      let ev;
      try { ev = JSON.parse(line); } catch { tail.push(line); tail = tail.slice(-15); return; }
      const got = o.agent === "codex" ? [codexStep(ev)].filter(Boolean) : claudeSteps(ev, tools);
      for (const g of got) if (typeof g.result === "string") result = g.result;
      const steps = got.filter((g) => g.step).map((g) => g.step);
      const session = got.find((g) => g.session)?.session;
      if (session) sessionId = session;
      if (steps.length || session) onSteps(steps, session);
    };
    p.stdout.setEncoding("utf8"); p.stderr.setEncoding("utf8");
    p.stdout.on("data", (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) { onLine(buf.slice(0, i)); buf = buf.slice(i + 1); }
      if (buf.length > 1e6) buf = "";
    });
    p.stderr.on("data", (d) => { err += d; if (err.length > 1e5) err = err.slice(-5e4); });
    const timer = setTimeout(() => { stopAgent(); err += `\n(stopped after ${o.minutes} minutes)`; }, o.minutes * 60000);
    p.on("error", (e) => { clearTimeout(timer); current = null; resolve({ ok: false, started: false, text: `Could not start ${cmd}: ${e.message}` }); });
    p.on("close", (code) => {
      clearTimeout(timer);
      if (current === p) current = null;
      onLine(buf);
      let text = result;
      if (o.agent === "codex") { try { text = fs.readFileSync(outFile, "utf8"); fs.rmSync(outFile, { force: true }); } catch {} }
      text = text.trim();
      if (code === 0 && text) return resolve({ ok: true, text, session: sessionId });
      const last = (err.trim() || tail.join("\n")).split("\n").slice(-15).join("\n");
      resolve({ ok: false, session: sessionId, text: `${o.agent === "codex" ? "Codex" : "Claude Code"} did not finish the task (exit ${code}).${text ? `\n\n${text}` : ""}${last ? `\n\nLast output:\n${last}` : ""}` });
    });
    p.stdin.on("error", () => {}); // the agent may exit before reading it all
    p.stdin.end(prompt(task, !!from));
  });
}

/** Sends steps to task_progress at most every 1.5 s, merging updates of the same step. It also
 *  checks in every few seconds while the agent is quiet: the answer says if the user pressed Stop. */
function progressSender(mcp, taskId, onStop) {
  const queue = new Map();
  let session = null, timer = null, busy = Promise.resolve(), stopped = false;
  const beat = setInterval(() => { if (!timer) flush(); }, 4000);
  const flush = () => {
    timer = null;
    const steps = [...queue.values()];
    queue.clear();
    const args = { taskId, steps, ...(session ? { session } : {}) };
    session = null;
    busy = busy.then(() => mcp.call("task_progress", args)).then((t) => {
      let r = null;
      try { r = JSON.parse(t); } catch {}
      if (r?.stop && !stopped) { stopped = true; onStop(); }
    }).catch(() => {});
    return busy;
  };
  return {
    add(steps, sess) {
      for (const st of steps) queue.set(st.id, st);
      if (sess) session = sess;
      timer ||= setTimeout(flush, 1500);
    },
    done() { clearTimeout(timer); clearInterval(beat); return flush(); },
    get stopped() { return stopped; },
  };
}

const clip = (s) => (s.length > REPLY_MAX ? `${s.slice(0, REPLY_MAX)}\n\n[cut: the answer was ${s.length} characters]` : s);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function reply(mcp, taskId, text) {
  // The chat may still be writing (e.g. it reacts to something else): try again for a while.
  for (let i = 0; i < 12; i++) {
    let r;
    try { r = JSON.parse(await mcp.call("task_reply", { taskId, text, final: true })); }
    catch (e) { log(`task_reply failed: ${e.message}`); return false; }
    if (r.ok) return true;
    if (r.err !== "still_generating") { log(`task_reply: ${r.err || "not posted"}`); return false; }
    await sleep(5000);
  }
  return false;
}

// ---------- main loop ----------
async function main() {
  const o = parseArgs(process.argv.slice(2));
  const id = `run-${o.agent}-${path.basename(o.repo).replace(/[^\w-]/g, "").slice(0, 16) || "repo"}`;
  // The browser goes only to our own MCP server: the agent and the commands it runs (tests that
  // start their own tabcrew server, for one) must not inherit it.
  const browser = o.browser || process.env.TCA_BROWSER || "";
  delete process.env.TCA_BROWSER;
  const env = { ...process.env, TCA_AGENT_ID: id, TCA_AGENT_NAME: o.name, ...(browser ? { TCA_BROWSER: browser } : {}) };
  log(`tabcrew runner: ${o.name}, repo ${o.repo}. Waiting for chat tasks (Ctrl+C to stop).`);
  let stop = false;
  process.on("SIGINT", () => { stop = true; log("stopping"); stopAgent(); process.exit(0); });
  process.on("SIGTERM", () => { stopAgent(); process.exit(0); });
  widenPath();
  const sessions = sessionStore(path.join(os.homedir(), ".tabcrew", `runner-sessions-${o.agent}.json`));
  // Started by the native host: end with it, even if it was killed without a goodbye.
  if (o.parent > 0) setInterval(() => { try { process.kill(o.parent, 0); } catch (e) { if (e.code !== "EPERM") { log("host is gone, stopping"); stopAgent(); process.exit(0); } } }, 5000).unref();

  while (!stop) {
    const mcp = startServer(env);
    try {
      await mcp.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "tabcrew-runner", version: "1" } });
      mcp.notify("notifications/initialized", {});
      for (;;) {
        const r = JSON.parse(await mcp.call("task_listen", { wait: LISTEN_S }));
        if (!r.task) continue;
        const t = r.task;
        log(`task ${t.id} from ${t.site}: ${t.title}`);
        const started = Date.now();
        const prog = progressSender(mcp, t.id, () => { log("stopped by the user"); stopAgent(); });
        const key = chatKey(t.chatUrl) && `${o.repo.toLowerCase()}|${chatKey(t.chatUrl)}`;
        const resume = sessions.get(key);
        if (resume) log(`continuing session ${resume} of this chat`);
        const run = (from) => runAgent(o, t, (steps, session) => prog.add(steps, session), from);
        let res = await run(resume ? { resume } : null);
        // The session is open elsewhere (the Codex app, a terminal): continue in a copy of it.
        if (resume && !res.ok && !res.session && !prog.stopped) {
          log("that session is busy; continuing in a copy of it");
          res = await run({ fork: resume });
        }
        // It could not be opened at all (deleted, another machine): start a new one.
        if (resume && !res.ok && !res.session && !prog.stopped) {
          log("could not continue that session; starting a new one");
          sessions.forget(key);
          res = await run(null);
        }
        if (res.session) sessions.set(key, res.session);
        await prog.done();
        if (prog.stopped) continue;
        log(`${res.ok ? "done" : "failed"} in ${Math.round((Date.now() - started) / 1000)} s`);
        const posted = await reply(mcp, t.id, clip(res.text));
        log(posted ? "answer posted into the chat" : "the answer could not be posted");
      }
    } catch (e) {
      // The browser or the extension went away (Chrome closed, extension reloaded): retry.
      log(`${e.message}; retrying in 10 s`);
    } finally {
      mcp.kill();
    }
    await sleep(10000);
  }
}

const same = (x, y) => (process.platform === "win32" ? x.toLowerCase() === y.toLowerCase() : x === y);
if (process.argv[1] && same(path.resolve(process.argv[1]), fileURLToPath(import.meta.url))) main();
