// Parser for tabcrew-task blocks (format: lib/task-protocol.js). Loaded before content/tasks.js
// in the same content-script world, and by test/tasks.test.js. Plain script: no imports.
//
// The text comes from the page (innerText of a code block or a whole reply), so it may carry
// the site's own words around the task: a code block header ("Copy", "Kopyala", "İndir") between
// the marker and the fields when the chat put tabcrew-task as the code block's language.
globalThis.__tcaTaskFormat = (() => {
  const TASK_RE = /^[ \t]*(?:```)?[ \t]*tabcrew-task[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*end tabcrew-task[ \t]*$/gm;
  const FIELD = /^\s*(to|title)\s*:\s*(.*)$/i;
  const SEP = /^\s*---\s*$/;
  const HEAD_MAX = 8; // the header (fields, maybe a few UI words) ends within this many lines

  /** "to: codex\ntitle: …\n---\nbody" → {to, title, body}. The fields and the --- line are optional. */
  function parse(inner) {
    const lines = inner.split(/\r?\n/);
    const head = {};
    let start = 0;
    const sep = lines.slice(0, HEAD_MAX + 1).findIndex((l) => SEP.test(l));
    if (sep >= 0) {
      // Everything above --- is header: keep the fields, drop anything else (UI words).
      for (const l of lines.slice(0, sep)) { const m = FIELD.exec(l); if (m) head[m[1].toLowerCase()] = m[2].trim(); }
      start = sep + 1;
    } else {
      // No ---: the fields come first, after at most a few UI words; the body starts after them.
      const first = lines.slice(0, HEAD_MAX).findIndex((l) => FIELD.test(l));
      if (first >= 0) {
        start = first;
        for (; start < lines.length; start++) { const m = FIELD.exec(lines[start]); if (!m) break; head[m[1].toLowerCase()] = m[2].trim(); }
      }
    }
    const body = lines.slice(start).join("\n").trim();
    return { to: head.to || "any", title: head.title || body.split("\n")[0].slice(0, 80), body };
  }

  const fnv = (s) => { let h = 0x811c9dc5; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; } return h.toString(16).padStart(8, "0"); };

  /** Every complete task in a text, each with a key that is stable for the same task on the same site. */
  function findTasks(text, host) {
    const out = [];
    for (const m of String(text || "").matchAll(TASK_RE)) {
      const t = parse(m[1]);
      if (t.body) out.push({ ...t, key: `${host}|${fnv(`${t.to}\n${t.title}\n${t.body}`)}` });
    }
    return out;
  }

  return { parse, findTasks };
})();
