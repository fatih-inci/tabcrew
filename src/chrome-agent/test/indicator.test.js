// The page indicator's title mark against sites that rewrite their own title.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import "./chrome-stub.js";
import { bareTitle, titleMark } from "../extension/lib/title-mark.js";

const SRC = fs.readFileSync(new URL("../extension/content/indicator.js", import.meta.url), "utf8");

/** Runs indicator.js on a fake page. `site(title)` returns the title the site wants after each change. */
function page(title, site = (t) => t) {
  let onMessage, writes = 0;
  const observers = [];
  const pending = new Set();
  const notify = (fn) => { if (!pending.has(fn)) { pending.add(fn); queueMicrotask(() => { pending.delete(fn); fn(); }); } };
  const document = {
    head: {}, visibilityState: "hidden", addEventListener() {},
    get title() { return title; },
    // The cap keeps an endless fight from hanging the test run.
    set title(t) { if (t === title || ++writes > 200) return; title = t; observers.forEach(notify); },
    documentElement: { appendChild() {} },
    createElement: () => ({ style: {}, attachShadow: () => ({ querySelector: () => ({ style: {} }) }) }),
  };
  vm.runInNewContext(SRC, {
    window: {}, document, innerWidth: 800, innerHeight: 600, clearTimeout() {},
    setTimeout: (fn, ms) => { if (ms === 1500) fn(); }, // only the "done" pause
    MutationObserver: class { constructor(fn) { this.fn = fn; } observe() { observers.push(this.fn); } },
    chrome: { runtime: { onMessage: { addListener: (fn) => { onMessage = fn; } } } },
  });
  observers.push(() => { document.title = site(title); });
  const settle = () => new Promise((r) => setImmediate(r));
  return {
    send: async (type) => { onMessage({ type }, null, () => {}); await settle(); },
    set: async (t) => { document.title = t; await settle(); },
    get title() { return title; }, get writes() { return writes; },
  };
}

test("title mark: a plain title gets ⏳, then ✅", async () => {
  const p = page("Docs");
  await p.send("TCA_ACTIVE");
  assert.equal(p.title, "⏳ Docs");
  await p.set("Docs 2");
  assert.equal(p.title, "⏳ Docs 2");
  await p.send("TCA_DONE");
  assert.equal(p.title, "✅ Docs 2");
});

test("title mark: a site that keeps its unread count first does not start a loop (x.com)", async () => {
  const p = page("Home / X", (t) => (t.startsWith("(2) ") ? t : `(2) ${t}`));
  await p.send("TCA_ACTIVE");
  assert.equal(p.title, "(2) ⏳ Home / X");
  for (let i = 0; i < 5; i++) { await p.send("TCA_DONE"); await p.send("TCA_ACTIVE"); }
  await p.send("TCA_DONE");
  assert.equal(p.title, "(2) ✅ Home / X");
  assert.ok(p.writes < 20, `${p.writes} title writes`);
});

test("title mark: another prefix in front of the mark is left alone", async () => {
  const p = page("Inbox", (t) => (t.startsWith("* ") ? t : `* ${t}`));
  for (let i = 0; i < 5; i++) { await p.send("TCA_ACTIVE"); await p.send("TCA_DONE"); }
  assert.equal(p.title, "* ✅ Inbox");
});

test("title mark: gives up on a site that always removes it", async () => {
  const p = page("Fixed", () => "Fixed");
  await p.send("TCA_ACTIVE");
  assert.equal(p.title, "Fixed");
  assert.ok(p.writes < 40, `${p.writes} title writes`);
});

test("title mark: agents and the popup see the real title and the state", () => {
  assert.equal(bareTitle("⏳ Docs"), "Docs");
  assert.equal(bareTitle("(2) ✅ Home / X"), "(2) Home / X");
  assert.equal(bareTitle("Release ✅ list"), "Release ✅ list");
  assert.equal(bareTitle(undefined), "");
  assert.equal(titleMark("(20+) ⏳ X"), "⏳");
  assert.equal(titleMark("X"), "");
});
