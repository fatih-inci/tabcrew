import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { checkConfig, createRunnerCtl } from "../host/runner-ctl.js";

function fakeSpawn() {
  const calls = [];
  const fn = (cmd, args, opts) => {
    const p = new EventEmitter();
    p.stdout = new EventEmitter();
    p.stderr = new EventEmitter();
    p.pid = 1000 + calls.length;
    p.killed = false;
    p.kill = () => { p.killed = true; queueMicrotask(() => p.emit("exit", null)); };
    calls.push({ cmd, args, opts, p });
    return p;
  };
  return { fn, calls };
}
const dir = os.tmpdir();

test("runner: setting checks", () => {
  assert.deepEqual(checkConfig({ agent: "off" }), { off: true });
  assert.deepEqual(checkConfig(null), { off: true });
  assert.ok(checkConfig({ agent: "rm -rf", repo: dir }).error);
  assert.ok(checkConfig({ agent: "codex", repo: "" }).error);
  assert.ok(checkConfig({ agent: "codex", repo: "relative/path" }).error);
  assert.ok(checkConfig({ agent: "codex", repo: `${dir}/no-such-folder-tca` }).error);
  assert.equal(checkConfig({ agent: "claude", repo: dir }).agent, "claude");
});

test("runner: starts with the setting, restarts on change, stops when off", async () => {
  const sent = [];
  const sp = fakeSpawn();
  const ctl = createRunnerCtl({ send: (m) => sent.push(m), browserId: () => "dev1", spawnFn: sp.fn, kill: (p) => p.kill() });
  ctl.configure({ agent: "codex", repo: dir });
  assert.equal(sp.calls.length, 1);
  const { args, opts } = sp.calls[0];
  assert.ok(args[0].endsWith("runner.mjs"));
  assert.deepEqual(args.slice(1, 5), ["--agent", "codex", "--repo", dir]);
  assert.ok(args.includes("--parent"));
  assert.equal(args[args.indexOf("--browser") + 1], "dev1", "the runner uses this browser");
  assert.equal(opts.env.TCA_BROWSER, undefined, "not in the env: the agent's commands would inherit it");
  assert.equal(sent.at(-1).status, "running");

  ctl.configure({ agent: "codex", repo: dir }); // same setting (hello again): no restart
  assert.equal(sp.calls.length, 1);

  ctl.configure({ agent: "claude", repo: dir });
  assert.ok(sp.calls[0].p.killed);
  assert.equal(sp.calls.length, 2);

  ctl.configure({ agent: "off" });
  assert.ok(sp.calls[1].p.killed);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(sent.at(-1).status, "off");
  assert.equal(sp.calls.length, 2, "no restart after the user turned it off");
});

test("runner: a bad setting is reported, nothing starts", () => {
  const sent = [];
  const sp = fakeSpawn();
  const ctl = createRunnerCtl({ send: (m) => sent.push(m), spawnFn: sp.fn, kill: (p) => p.kill() });
  ctl.configure({ agent: "codex", repo: "not/absolute" });
  assert.equal(sp.calls.length, 0);
  assert.equal(sent.at(-1).status, "error");
});

test("runner: output lines reach the popup", () => {
  const sent = [];
  const sp = fakeSpawn();
  const ctl = createRunnerCtl({ send: (m) => sent.push(m), spawnFn: sp.fn, kill: (p) => p.kill() });
  ctl.configure({ agent: "codex", repo: dir });
  sp.calls[0].p.stdout.emit("data", "13:00:00 task t1 from chatgpt: Run tests\n");
  assert.match(sent.at(-1).log.at(-1), /task t1/);
  ctl.stop();
});

test("runner: codex --json events become steps", async () => {
  const { codexStep, claudeSteps } = await import("../mcp/runner.mjs");
  assert.deepEqual(codexStep({ type: "thread.started", thread_id: "th1" }), { session: "th1" });
  const run = codexStep({ type: "item.started", item: { id: "i1", type: "command_execution", command: `"C:\\\\WINDOWS\\\\System32\\\\WindowsPowerShell\\\\v1.0\\\\powershell.exe" -Command 'npm test'`, aggregated_output: "", exit_code: null } }).step;
  assert.equal(run.text, "npm test");
  assert.equal(run.status, "run");
  const done = codexStep({ type: "item.completed", item: { id: "i1", type: "command_execution", command: "npm test", aggregated_output: "ok", exit_code: 1 } }).step;
  assert.equal(done.status, "fail");
  assert.equal(codexStep({ type: "item.completed", item: { id: "i2", type: "file_change", changes: [{ path: "a.js", kind: "update" }], status: "completed" } }).step.text, "update a.js");
  assert.equal(codexStep({ type: "turn.started" }), null);
  const tools = new Map();
  const [use] = claudeSteps({ type: "assistant", message: { id: "m", content: [{ type: "tool_use", id: "tu1", name: "Bash", input: { command: "ls" } }] } }, tools);
  assert.equal(use.step.kind, "cmd");
  const [res] = claudeSteps({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu1", content: "a\nb" }] } }, tools);
  assert.equal(res.step.status, "ok");
  assert.equal(res.step.out, "a\nb");
  assert.equal(claudeSteps({ type: "result", result: "done", session_id: "s" }, tools)[0].result, "done");
});

test("runner: one agent session per chat", async () => {
  const { chatKey, sessionStore, agentArgs } = await import("../mcp/runner.mjs");
  assert.equal(chatKey("https://chatgpt.com/c/AbC-1?model=x#y"), "chatgpt.com/c/abc-1");
  assert.equal(chatKey("https://chatgpt.com/"), "");
  assert.equal(chatKey("not a url"), "");
  const file = path.join(os.tmpdir(), `tca-sessions-${process.pid}.json`);
  let t = 1000;
  const s = sessionStore(file, () => t);
  s.set("k", "sess-1");
  assert.equal(sessionStore(file, () => t).get("k"), "sess-1"); // kept in the file
  t += 8 * 864e5;
  assert.equal(sessionStore(file, () => t).get("k"), null);     // older than a week
  s.forget("k"); fs.rmSync(file, { force: true });
  const o = { agent: "codex", repo: "/r", sandbox: "workspace-write", extra: [] };
  assert.deepEqual(agentArgs(o, "out", { resume: "sess-1" }).slice(0, 3), ["exec", "resume", "sess-1"]);
  assert.deepEqual(agentArgs(o, "out", { fork: "sess-1" }).slice(0, 3), ["exec", "fork", "sess-1"]);
  assert.ok(!agentArgs(o, "out", null).includes("resume"));
  assert.deepEqual(agentArgs({ ...o, agent: "claude" }, "out", { resume: "sess-2" }).slice(0, 3), ["-p", "--resume", "sess-2"]);
  assert.ok(agentArgs({ ...o, agent: "claude" }, "out", { fork: "sess-2" }).includes("--fork-session"));
});
