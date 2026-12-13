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

// ---------- running the agent ----------
function prompt(task) {
  return [
    `A task handed to you from an AI chat (${task.site || "chat"}) through tabcrew. The chat cannot see this repository; you work in it.`,
    "",
    `Title: ${task.title || "(none)"}`,
    "",
    task.body,
    "",
    "When you are done, end with a short report for the chat: what you did, the results (tests, output), and anything it should know. That last message is posted into the chat as your answer.",
  ].join("\n");
}

function runAgent(o, task) {
  return new Promise((resolve) => {
    const outFile = path.join(os.tmpdir(), `tabcrew-runner-${process.pid}-${task.id}.txt`);
    const cmd = o.agent === "codex" ? "codex" : "claude";
    const args = o.agent === "codex"
      ? ["exec", "-C", o.repo, "--sandbox", o.sandbox, "--skip-git-repo-check", "-o", outFile, ...o.extra, "-"]
      : ["-p", "--permission-mode", "acceptEdits", ...o.extra];
    // No shell: the task text goes in on stdin, never on a command line. (codex and claude install
    // as real executables, also on Windows.)
    const p = spawn(cmd, args, { cwd: o.repo, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let out = "", err = "";
    p.stdout.setEncoding("utf8"); p.stderr.setEncoding("utf8");
    p.stdout.on("data", (d) => { out += d; if (out.length > 1e6) out = out.slice(-5e5); });
    p.stderr.on("data", (d) => { err += d; if (err.length > 1e5) err = err.slice(-5e4); });
    const timer = setTimeout(() => { p.kill(); err += `\n(stopped after ${o.minutes} minutes)`; }, o.minutes * 60000);
    p.on("error", (e) => { clearTimeout(timer); resolve({ ok: false, text: `Could not start ${cmd}: ${e.message}` }); });
    p.on("close", (code) => {
      clearTimeout(timer);
      let text = "";
      if (o.agent === "codex") { try { text = fs.readFileSync(outFile, "utf8"); fs.rmSync(outFile, { force: true }); } catch {} }
      else text = out;
      text = text.trim();
      if (code === 0 && text) return resolve({ ok: true, text });
      const tail = (err || out).trim().split("\n").slice(-15).join("\n");
      resolve({ ok: false, text: `${o.agent === "codex" ? "Codex" : "Claude Code"} did not finish the task (exit ${code}).${text ? `\n\n${text}` : ""}${tail ? `\n\nLast output:\n${tail}` : ""}` });
    });
    p.stdin.on("error", () => {}); // the agent may exit before reading it all
    p.stdin.end(prompt(task));
  });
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
  process.on("SIGINT", () => { stop = true; log("stopping"); process.exit(0); });
  process.on("SIGTERM", () => process.exit(0));
  widenPath();
  // Started by the native host: end with it, even if it was killed without a goodbye.
  if (o.parent > 0) setInterval(() => { try { process.kill(o.parent, 0); } catch (e) { if (e.code !== "EPERM") { log("host is gone, stopping"); process.exit(0); } } }, 5000).unref();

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
        const res = await runAgent(o, t);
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

main();
