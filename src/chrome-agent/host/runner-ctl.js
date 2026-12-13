// Starts and stops tabcrew's runner (mcp/runner.mjs) for the native host, so chat tasks are
// handled while Chrome is open without a terminal. The user turns it on in the extension popup
// (agent + repo folder); the setting comes with the extension's hello and with runner_config.
// The runner lives as long as this host: it stops when Chrome closes.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const RUNNER = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "mcp", "runner.mjs");
const AGENTS = new Set(["codex", "claude"]);
const LOG_LINES = 30;
const RESTART_MS = [5000, 15000, 60000]; // after the runner exits by itself

/** Ends a process and everything it started (the runner's Codex or Claude and their commands). */
export function killTree(p) {
  if (!p?.pid) return;
  try {
    if (process.platform === "win32") spawn("taskkill", ["/pid", String(p.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).on("error", () => {});
    else process.kill(-p.pid, "SIGTERM"); // the runner leads its own process group (detached)
  } catch { try { p.kill(); } catch {} }
}

/** Checks a setting from the extension. Returns {agent, repo} or {off:true} or {error}. */
export function checkConfig(c) {
  if (!c || !c.agent || c.agent === "off") return { off: true };
  if (!AGENTS.has(c.agent)) return { error: `unknown agent ${String(c.agent).slice(0, 20)}` };
  const repo = typeof c.repo === "string" ? c.repo.trim() : "";
  if (!repo || repo.length > 500 || /[\0\r\n]/.test(repo)) return { error: "choose the repo folder" };
  if (!path.isAbsolute(repo)) return { error: "the repo folder must be a full path" };
  let st;
  try { st = fs.statSync(repo); } catch { return { error: `no folder ${repo}` }; }
  if (!st.isDirectory()) return { error: `${repo} is not a folder` };
  return { agent: c.agent, repo: path.resolve(repo) };
}

export function createRunnerCtl({ send, browserId = () => null, spawnFn = spawn, kill = killTree, log = () => {} }) {
  let want = null;      // {agent, repo} the user turned on
  let child = null;
  let lines = [];
  let state = { status: "off" };
  let fails = 0, restartTimer = null;

  const report = (patch) => {
    state = { ...patch, log: lines.slice(-8) };
    send({ type: "runner_state", ...state });
  };

  function start() {
    clearTimeout(restartTimer);
    if (!want || child) return;
    const args = [RUNNER, "--agent", want.agent, "--repo", want.repo, "--parent", String(process.pid)];
    const id = browserId();
    if (id) args.push("--browser", id); // use this browser even when several are connected
    const env = { ...process.env };
    delete env.TCA_BROWSER;
    let p;
    try {
      p = spawnFn(process.execPath, args, { cwd: want.repo, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, detached: process.platform !== "win32" });
    } catch (e) {
      return report({ status: "error", error: e.message, agent: want.agent, repo: want.repo });
    }
    child = p;
    const startedAt = Date.now();
    const take = (d) => {
      for (const l of String(d).split(/\r?\n/)) if (l.trim()) lines.push(l.slice(0, 300));
      if (lines.length > LOG_LINES) lines = lines.slice(-LOG_LINES);
      if (child === p) report({ ...state, status: "running" });
    };
    p.stdout?.on("data", take);
    p.stderr?.on("data", take);
    p.on("error", (e) => { lines.push(`could not start: ${e.message}`); });
    p.on("exit", (code) => {
      if (child !== p) return;
      child = null;
      if (!want) return report({ status: "off" });
      // It stopped by itself (bad setting, crash): try again a few times, slower each time.
      if (Date.now() - startedAt > 120000) fails = 0;
      const wait = RESTART_MS[Math.min(fails++, RESTART_MS.length - 1)];
      report({ status: "error", error: `the runner stopped (exit ${code}); trying again in ${wait / 1000} s`, agent: want.agent, repo: want.repo });
      restartTimer = setTimeout(start, wait);
    });
    log(`runner started: ${want.agent} in ${want.repo}`);
    report({ status: "running", agent: want.agent, repo: want.repo, pid: p.pid });
  }

  function stop() {
    clearTimeout(restartTimer);
    const p = child;
    child = null;
    if (p) kill(p);
  }

  /** A setting from the extension: start, restart with the new one, or stop. */
  function configure(c) {
    const v = checkConfig(c);
    if (v.error) { want = null; stop(); return report({ status: "error", error: v.error }); }
    if (v.off) { want = null; stop(); lines = []; return report({ status: "off" }); }
    if (child && want && want.agent === v.agent && want.repo === v.repo) return report(state); // unchanged
    stop();
    want = v;
    fails = 0;
    lines = [];
    start();
  }

  return { configure, stop, get state() { return state; } };
}
