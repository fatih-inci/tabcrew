import "./chrome-stub.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createTasks, matches } from "../extension/lib/tasks.js";
import { PROTOCOL } from "../extension/lib/task-protocol.js";
import { TOOLS } from "../shared/tools.js";
import "../extension/content/task-format.js";
const { findTasks } = globalThis.__tcaTaskFormat;

function memStorage() {
  const m = {};
  return { get: async (k) => ({ [k]: m[k] }), set: async (o) => Object.assign(m, o) };
}
const make = () => {
  const sent = [];
  const t = createTasks({ storage: memStorage(), notifyTab: (tabId, msg) => sent.push({ tabId, msg }) });
  return { t, sent };
};
const codex = { id: "a1", name: "Codex · tabcrew" };
const claude = { id: "a2", name: "Claude Code · tabcrew" };
const src = { tabId: 7, url: "https://chatgpt.com/c/abc", site: "chatgpt" };

test("tasks: to matches the agent name", () => {
  assert.ok(matches("codex", codex.name));
  assert.ok(matches("Claude", claude.name));
  assert.ok(matches("claude code", claude.name));
  assert.ok(matches("any", codex.name));
  assert.ok(matches("", codex.name));
  assert.ok(matches("tabcrew", codex.name)); // a folder name works too
  assert.ok(!matches("codex", claude.name));
});

test("tasks: a queued task goes to the matching listener only", async () => {
  const { t } = make();
  await t.submit({ key: "k1", to: "codex", title: "Fix it", body: "do the thing" }, src);
  const none = JSON.parse(await t.listen({ wait: 1 }, { agent: claude }));
  assert.equal(none.task, null);
  const got = JSON.parse(await t.listen({ wait: 1 }, { agent: codex }));
  assert.equal(got.task.title, "Fix it");
  assert.equal(got.task.body, "do the thing");
  assert.equal(JSON.parse(await t.listen({ wait: 1 }, { agent: codex })).task, null, "delivered once");
});

test("tasks: a waiting listener wakes up when a task arrives", async () => {
  const { t } = make();
  const started = Date.now();
  const p = t.listen({ wait: 20 }, { agent: codex });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal((await t.info()).listeners[0].waiting, true);
  await t.submit({ key: "k2", to: "any", title: "T", body: "B" }, src);
  const got = JSON.parse(await p);
  assert.equal(got.task.body, "B");
  assert.ok(Date.now() - started < 2000);
});

test("tasks: the same block clicked twice is queued once", async () => {
  const { t } = make();
  const a = await t.submit({ key: "k3", to: "codex", title: "T", body: "B" }, src);
  const b = await t.submit({ key: "k3", to: "codex", title: "T", body: "B" }, src);
  assert.equal(a.task.id, b.task.id);
  assert.equal((await t.info()).tasks.length, 1);
});

test("tasks: reply posts into the source tab, only by the agent that took the task", async () => {
  const { t, sent } = make();
  await t.submit({ key: "k4", to: "codex", title: "Add retry", body: "B" }, src);
  const { task } = JSON.parse(await t.listen({ wait: 1 }, { agent: codex }));
  const posted = [];
  const deps = { getTab: async (id) => ({ id, url: "https://chatgpt.com/c/abc" }), checkPerm: async () => {}, send: async (tab, text) => { posted.push({ tab, text }); return JSON.stringify({ site: "chatgpt", ok: true }); } };
  await assert.rejects(t.reply({ taskId: task.id, text: "x" }, { agent: claude }, deps), { code: "task_not_yours" });
  const r = JSON.parse(await t.reply({ taskId: task.id, text: "Done: tests pass." }, { agent: codex }, deps));
  assert.equal(r.ok, true);
  assert.equal(posted[0].tab.id, 7);
  assert.match(posted[0].text, /^tabcrew-result from Codex · tabcrew\ntask: Add retry\n\nDone: tests pass\.$/);
  assert.equal((await t.info()).tasks[0].state, "replied");
  assert.ok(sent.some((s) => s.tabId === 7 && s.msg.task.state === "replied"));
});

test("tasks: reply refuses a tab that moved to another site", async () => {
  const { t } = make();
  await t.submit({ key: "k5", to: "codex", title: "T", body: "B" }, src);
  const { task } = JSON.parse(await t.listen({ wait: 1 }, { agent: codex }));
  const deps = { getTab: async (id) => ({ id, url: "https://evil.example/" }), checkPerm: async () => {}, send: async () => { throw new Error("must not send"); } };
  await assert.rejects(t.reply({ taskId: task.id, text: "x" }, { agent: codex }, deps), { code: "task_tab_moved" });
});

test("tasks: setup text names tabcrew and the block markers; tools are declared", () => {
  assert.match(PROTOCOL, /^tabcrew-task$/m);
  assert.match(PROTOCOL, /^end tabcrew-task$/m);
  assert.match(PROTOCOL, /tabcrew-result/);
  assert.match(PROTOCOL, /as soon as it appears/, "the chat knows blocks go without a click");
  assert.doesNotMatch(PROTOCOL, /until I click/);
  for (const n of ["task_listen", "task_reply"]) assert.ok(TOOLS.some((x) => x.name === n), n);
});

test("tasks: a task taken by an agent that stopped listening can be sent again", async () => {
  let clock = 1_000_000;
  const t = createTasks({ storage: memStorage(), notifyTab: () => {}, now: () => clock });
  await t.submit({ key: "k6", to: "codex", title: "T", body: "B" }, src);
  JSON.parse(await t.listen({ wait: 1 }, { agent: codex }));
  const still = await t.submit({ key: "k6", to: "codex", title: "T", body: "B" }, src);
  assert.equal(still.task.state, "delivered", "the agent is still active");
  clock += 10 * 60 * 1000; // a long task: the agent does not call task_listen while it works
  assert.ok(t.activeListeners().some((l) => l.id === codex.id), "busy with the task, still counted");
  assert.equal((await t.submit({ key: "k6", to: "codex", title: "T", body: "B" }, src)).task.state, "delivered");
  clock += 60 * 60 * 1000; // no answer for over an hour: the agent's session is gone
  const again = await t.submit({ key: "k6", to: "codex", title: "T", body: "B" }, src);
  assert.equal(again.task.state, "queued");
  const other = { id: "a3", name: "Codex · other" };
  assert.equal(JSON.parse(await t.listen({ wait: 1 }, { agent: other })).task.body, "B");
});

test("task format: plain block, as ChatGPT and Gemini write it (with a code box header above)", () => {
  const text = "Plaintext\ntabcrew-task\nto: codex\ntitle: Run the tests\n---\nRun npm test.\nReport the result.\nend tabcrew-task";
  const [t] = findTasks(text, "chatgpt.com");
  assert.deepEqual({ to: t.to, title: t.title, body: t.body }, { to: "codex", title: "Run the tests", body: "Run npm test.\nReport the result." });
  assert.match(t.key, /^chatgpt\.com\|[0-9a-f]{8}$/);
});

test("task format: tabcrew-task as the code block language, with the site's buttons in between (DeepSeek)", () => {
  const text = "tabcrew-task\nKopyala\nİndir\nto: claude\ntitle: List the providers\n---\nOpen providers/index.js.\nend tabcrew-task";
  const [t] = findTasks(text, "chat.deepseek.com");
  assert.deepEqual({ to: t.to, title: t.title, body: t.body }, { to: "claude", title: "List the providers", body: "Open providers/index.js." });
});

test("task format: no --- line, several tasks, unfinished task ignored", () => {
  const text = "tabcrew-task\nto: any\nDo A.\nend tabcrew-task\n\ntext\n\ntabcrew-task\ntitle: B\n---\nDo B.\nend tabcrew-task\n\ntabcrew-task\nto: codex\nstill streaming";
  const ts = findTasks(text, "h");
  assert.equal(ts.length, 2);
  assert.deepEqual([ts[0].to, ts[0].body], ["any", "Do A."]);
  assert.deepEqual([ts[1].title, ts[1].body], ["B", "Do B."]);
  assert.equal(findTasks(text, "h")[1].key, ts[1].key, "stable key");
});

test("tasks: an agent whose connection closed stops showing as listening", async () => {
  const { t } = make();
  const ac = new AbortController();
  const p = t.listen({ wait: 60 }, { agent: codex, signal: ac.signal });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal((await t.info()).listeners.length, 1);
  ac.abort();
  await p;
  assert.equal((await t.info()).listeners.length, 0);
});

test("tasks: progress steps reach the task, only from the agent that took it", async () => {
  const { t, sent } = make();
  await t.submit({ key: "kp", to: "codex", title: "T", body: "do it" }, src);
  const r = JSON.parse(await t.listen({ wait: 1 }, { agent: codex }));
  await assert.rejects(t.progress({ taskId: r.task.id, steps: [{ id: "c1", kind: "cmd", text: "npm test", status: "run" }] }, { agent: claude }), /another agent/);
  await t.progress({ taskId: r.task.id, steps: [{ id: "c1", kind: "cmd", text: "npm test", status: "run" }], session: "abc" }, { agent: codex });
  assert.equal(sent.at(-1).msg.task.now, "Running npm test");
  await t.progress({ taskId: r.task.id, steps: [{ id: "c1", kind: "cmd", text: "npm test", status: "ok", out: "33 pass" }, { id: "x", kind: "bogus", text: "?" }] }, { agent: codex });
  const full = await t.get(r.task.id);
  assert.equal(full.steps.length, 1, "same id updates, unknown kinds are dropped");
  assert.equal(full.steps[0].out, "33 pass");
  assert.equal(full.session, "abc");
});

test("tasks: turning the runner off stops its task, and Send again queues it anew", async () => {
  const { t } = make();
  const runner = { id: "run-codex-app", name: "Codex runner · app" };
  await t.submit({ key: "ks", to: "codex runner", title: "T", body: "do it" }, src);
  const r = JSON.parse(await t.listen({ wait: 1 }, { agent: runner }));
  await t.stopAgents((id) => id.startsWith("run-"));
  assert.equal((await t.get(r.task.id)).state, "stopped");
  assert.equal((await t.info()).listeners.length, 0);
  const again = await t.submit({ key: "ks", to: "codex runner", title: "T", body: "do it" }, src);
  assert.equal(again.task.state, "queued");
});

test("tasks: Stop on one task tells its agent to stop and refuses its answer", async () => {
  const { t } = make();
  await t.submit({ key: "kx", to: "codex", title: "T", body: "do it" }, src);
  const r = JSON.parse(await t.listen({ wait: 1 }, { agent: codex }));
  assert.equal(await t.stop(r.task.id), true);
  const p = JSON.parse(await t.progress({ taskId: r.task.id, steps: [] }, { agent: codex }));
  assert.equal(p.stop, true);
  await assert.rejects(t.reply({ taskId: r.task.id, text: "done" }, { agent: codex }, { getTab: async () => ({ url: src.url }), checkPerm: async () => {}, send: async () => ({ ok: true }) }), /stopped/);
  assert.equal((await t.get(r.task.id)).byUser, true);
  assert.equal(await t.stop(r.task.id), false, "already stopped");
});

test("tasks: remove takes a task off the list and stops it if it runs", async () => {
  const { t, sent } = make();
  await t.submit({ key: "kr", to: "codex", title: "T", body: "do it" }, src);
  const r = JSON.parse(await t.listen({ wait: 1 }, { agent: codex }));
  assert.equal(await t.remove(r.task.id), true);
  assert.equal((await t.info()).tasks.length, 0);
  assert.equal(sent.at(-1).msg.removed, true);
  assert.equal(await t.remove(r.task.id), false);
});
