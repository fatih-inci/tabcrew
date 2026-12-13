import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import os from "node:os";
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
  const ctl = createRunnerCtl({ send: (m) => sent.push(m), browserId: () => "dev1", spawnFn: sp.fn });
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
  const ctl = createRunnerCtl({ send: (m) => sent.push(m), spawnFn: sp.fn });
  ctl.configure({ agent: "codex", repo: "not/absolute" });
  assert.equal(sp.calls.length, 0);
  assert.equal(sent.at(-1).status, "error");
});

test("runner: output lines reach the popup", () => {
  const sent = [];
  const sp = fakeSpawn();
  const ctl = createRunnerCtl({ send: (m) => sent.push(m), spawnFn: sp.fn });
  ctl.configure({ agent: "codex", repo: dir });
  sp.calls[0].p.stdout.emit("data", "13:00:00 task t1 from chatgpt: Run tests\n");
  assert.match(sent.at(-1).log.at(-1), /task t1/);
  ctl.stop();
});
