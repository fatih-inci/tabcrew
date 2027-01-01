// The page indicator (content/indicator.js) puts ⏳ / ✅ in the tab title for the user: first, or
// right after the site's unread count ("(2) ⏳ Home"). Agents get the real title.
// content/indicator.js is not a module and has its own copy of this pattern.
const MARK_RE = /^(\(\d+\+?\) )?(⏳|✅) /;
export const bareTitle = (t) => String(t || "").replace(MARK_RE, "$1");
export const titleMark = (t) => MARK_RE.exec(t || "")?.[2] || "";
