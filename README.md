<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/title-dark.png">
    <img src="docs/assets/title-light.png" alt="tabcrew" width="300">
  </picture>
</p>
<br>

**Claude Code, working in your Chrome.** tabcrew is a Claude Code skill with its own open-source browser agent, [tabcrew Chrome Agent](#tabcrew-chrome-agent). The agent is a plain MCP server, so Codex and other MCP clients can use it too.

- **Your AI chats as one crew.** Claude Code writes to your DeepSeek, ChatGPT and Gemini chats, passes the right parts of their answers between them, and does the work in your repo. It runs the copy-and-paste loop between a chat and your terminal for you.
- **The other way round, too.** Agree on a task in ChatGPT, Gemini or DeepSeek and the chat hands it to Codex or Claude Code; the answer comes back into the chat. See [Chat tasks](#chat-tasks).
- **Any other site.** The agent opens, reads, clicks and fills in pages in your real Chrome, with your logins, in its own tab group.
- **Runs on your computer.** No API keys, no extra subscriptions, no cloud.

![tabcrew Chrome Agent popup in light and dark themes: agent tabs grouped per agent, the Codex runner working on chat tasks (a hovered task shows its watch and remove icons), and the latest tool calls](docs/assets/extension.png)

Website: [tabcrew.fatihinci.com](https://tabcrew.fatihinci.com) · Why I built it: [How to Make Claude Code Chat With ChatGPT in Your Browser](https://fatihinci.com/blog/claude-code-skill-browser-ai-chats/)

![tabcrew demo: one prompt, DeepSeek, ChatGPT and Gemini research in parallel, Chrome follows the agent, Claude Code writes slug.py and 8 tests pass](docs/assets/demo.gif)

<sub>A real fanout run, sped up where marked (×).</sub>

## Install

Tell Claude Code:

```text
Install the skill from https://github.com/fatih-inci/tabcrew
```

Or clone it into your skills folder yourself:

```bash
git clone https://github.com/fatih-inci/tabcrew ~/.claude/skills/tabcrew
```

Then set up the Chrome agent once (Node.js 18+):

1. Run the installer, or ask Claude Code to *"Set up tabcrew's Chrome extension"*:

   ```bash
   node ~/.claude/skills/tabcrew/src/chrome-agent/install/install.mjs
   ```

   It copies the extension and its helper into your user profile, connects them to Chrome and adds them to Claude Code. No admin rights needed.
2. In `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and choose the folder the installer printed (on Windows it is already on your clipboard).
3. Click the tabcrew icon in the toolbar. The popup should say **Connected**.
4. Start a new Claude Code session and log in to the chat sites you want to use.

To update, run `git -C ~/.claude/skills/tabcrew pull` and the installer again, then reload the extension in `chrome://extensions`. If you use several Chrome profiles, load the extension in each; tabcrew uses the one logged in to the chat you picked and asks if several are.

### Works with

The skill (fanout, debate, workflows) runs in Claude Code. The Chrome agent's 30 tools, chat tasks included, work in any MCP client.

| Client | What you get | Tested |
|---|---|---|
| Claude Code | the skill and the Chrome agent; the installer sets it up | yes |
| Codex (app or CLI) | the Chrome agent and chat tasks | yes |
| Gemini CLI, Cursor, VS Code and others | the Chrome agent ([setup](src/chrome-agent/README.md)) | should work, not tested |

For Codex, add the server to `~/.codex/config.toml` and start a new thread. The longer timeout lets `task_listen` wait:

```toml
[mcp_servers.tabcrew-chrome]
command = "node"
args = ["<install folder>/mcp/server.js"]
tool_timeout_sec = 120
```

The install folder is the one the installer printed: `%LOCALAPPDATA%\tabcrew-chrome` on Windows, `~/Library/Application Support/tabcrew-chrome` on macOS, `~/.local/share/tabcrew-chrome` on Linux.

## Use it

Describe what you want:

```text
Use DeepSeek to plan a CSV export feature for this repo and build it step by step.
Let ChatGPT and Gemini debate SQLite vs Postgres for this CLI, then implement the winner.
Have DeepSeek, ChatGPT and Gemini research rate limits, pricing and SDKs for the Stripe API, then write NOTES.md.
Continue my DeepSeek chat https://chat.deepseek.com/a/chat/s/<id> from where we left off.
Ask ChatGPT for an app icon and three backgrounds in one style and save them to art/.
```

Or call it directly; Claude Code asks for anything you leave out:

```text
/tabcrew
/tabcrew workflow=debate seats=chatgpt,gemini rounds=4 goal="..."
/tabcrew workflow=solo seats=deepseek rounds=unlimited goal="..."
```

In automatic mode Claude Code answers the chats' questions for you and notes each decision. It stops to ask you only for secrets and before risky steps such as deleting, deploying or spending money. A run has a round limit (5, 10 or 20) or runs until the task is done; even then it stops when a decision needs you or when the last few rounds made no progress.

| Workflow | Chats | What happens |
|---|---|---|
| solo | 1 | One chat leads. Claude Code carries out each step and reports the result back, round after round. |
| debate | 2 | Two chats argue until both agree on one written conclusion. Claude Code then builds it. |
| fanout | 2 or more | Each chat researches its own subtopic at the same time. Claude Code checks the claims, merges them and acts. |

You can mix chats or repeat one: ChatGPT against Gemini, or three DeepSeek tabs.

## How it works

```mermaid
flowchart LR
    you(["You"]) -->|"goal"| cc["Claude Code"]
    cc -->|"message"| chats["Chat tabs<br/>in your Chrome"]
    chats -->|"reply"| cc
    cc -->|"code, tests,<br/>commands"| repo[("Your repo")]
    cc -->|"notes"| mem[(".tabcrew/")]
```

Each chat has a role (lead, proposer, critic, researcher) and a small helper agent that reads its reply in any language and picks out, word for word, the part meant for Claude Code or for the other chat. A chat sees only its own conversation, so before each message Claude Code adds what it is missing: the code it asked about, a failing test, another chat's finding. Every reply is checked against the page before it is used, so no text is lost and code blocks arrive intact. In a fanout, Claude Code also tests the chats' claims (in testing it ran their examples in Python, caught wrong ones and had the chat correct itself).

Every session leaves dated Markdown notes in `.tabcrew/` in your project: an index, one file per session (goal, decisions, what changed, next step) and each chat's own summary. A later session, or another AI, can pick up from there. Commit the folder or ignore it.

## tabcrew Chrome Agent

The browser side is tabcrew's own extension, native host and MCP server (MIT), in [`src/chrome-agent/`](src/chrome-agent/). It needs no account and no cloud; your messages go only to the chat sites.

![The agent searching Wikipedia: cursor, captions and the tab frame](docs/assets/chrome-agent-demo.gif)

While the agent works in a tab you see a black cursor with a caption of what it does, a frame around the tab, and ⏳ or ✅ in the tab title. It acts only in tabs inside its grey "tabcrew" group, never in yours. The popup lists the agent tabs per agent (*Claude Code · my-repo*), so several agents can share one browser; click the eye next to one to follow it from tab to tab. The chat tools write to ChatGPT, Gemini and DeepSeek, read each reply as markdown and save generated images at full size. The gear in the popup lets you block sites or have the agent ask before it acts on a new one. All tools are listed in [src/chrome-agent/README.md](src/chrome-agent/README.md).

### Chat tasks

You are working something out in ChatGPT, Gemini or DeepSeek and it needs real work on your machine: change some code, run the tests, read a file. You agree on it in the chat, the chat writes the task, your agent does it, and the answer comes back into the same chat.

![ChatGPT writes a tabcrew-task block, it goes to the Codex runner by itself, the Watch page shows Codex running the tests, and the result comes back into the chat](docs/assets/chat-tasks.gif)

1. **Ask your agent once.** In your repo, tell Codex or Claude Code: *"Set up tabcrew chat tasks in ChatGPT."* (or Gemini, DeepSeek). It sends the chat the tabcrew setup text and turns on the runner in that repo. The runner starts with Chrome, stops when Chrome closes, and runs each task with the same agent in headless mode. It calls no model while it waits.
2. **Talk.** When you and the chat agree on the work, it writes a block like this, and the bar under it says *Codex runner · my-repo is working on it…*. You do not click anything.

   ```text
   tabcrew-task
   to: codex runner
   title: Run the Chrome agent unit tests
   ---
   In my tabcrew repo, run npm test in src/chrome-agent and report …
   end tabcrew-task
   ```

3. **Read the answer.** It arrives in the chat as a `tabcrew-result` message; the chat explains it and carries on, or writes the next task.

While the agent works, the bar under the task shows its current step. Click **Watch** there (or the eye next to the task in the popup) to follow the work in a new tab: each command with its output, the files it changes, its messages, and then the answer. **Stop task** ends the agent and the commands it started, and nothing is posted into the chat. The page also gives you the `codex resume` command if you want to carry on in a terminal.

![The Watch page: the task, a timeline of messages, commands with output and changed files, a Stop task button and the codex resume command](docs/assets/watch.png)

Only a block in a new reply goes out, once. Blocks in your own messages or in a web page are ignored, and an old chat you open again shows a **Send** button instead of running its blocks again. Tested with the runner and the Codex app on ChatGPT, and with Claude Code on Gemini and DeepSeek.

The runner uses `codex exec --sandbox workspace-write` or `claude -p --permission-mode acceptEdits`, so `codex` or `claude` must be installed and signed in. Its runs are background sessions: your open Codex terminal, Codex IDE or Claude Code window does not update or reply by itself, because an MCP server cannot start a turn in a session. The work still gets done: you can follow it on the Watch page, the answer lands in the chat, and your agent can tell you what tabcrew did if you ask. Tasks from the same chat continue the same Codex or Claude Code session, so the agent remembers what it already did for that chat; a new chat starts a new session. If that session is open somewhere else (the Codex app, a terminal), the runner continues in a copy of it. Turn the runner off in the popup when you do not need it; that also stops a task it is working on. Instead of the runner, you can also tell an open session to *"Listen for tabcrew tasks"*; it listens until it ends its turn.

Since a block reaches your agent without a click, be careful what you let the chat read: a web page or file pasted into it could try to make it write one. Keep the runner's sandbox on.

## Reliability

Chat sites change their pages and have limits. tabcrew handles the common cases instead of failing silently:

| Situation | What tabcrew does |
|---|---|
| A message is longer than the site allows (ChatGPT about 10,000 characters, Gemini 32,000, DeepSeek about 60,000) | Splits it and sends the parts in order |
| The site shows an error or loses the connection | Notices it within about two minutes, reloads the tab, tries once more, then tells you |
| A reply may be incomplete, for example after a redesign | Says so, and uses the page's plain text if text is missing |
| Gemini puts code in its Canvas panel | Asks Gemini to paste it into the chat |
| A chat is logged out | Asks you to log in; it never types passwords |

Every workflow was tested in fresh `claude -p` sessions on real chat tabs, each ending with Claude Code writing code and running its tests: solo, debate and fanout with every chat and pair, continuing an old chat, automatic mode, and saving generated images. The full matrix passed 13 of 13 on 2026-11-27. To check the chats still work, run `bash src/tools/e2e.sh` (about 10 minutes, real chats).

## Safety and privacy

- Everything runs on your computer. The extension talks to a local helper, and the MCP server reaches it through a local pipe. There is no account, server or analytics, and it never connects to Chrome on other machines.
- The agent works only in tabs it opened, in its own tab group. The chat tabs stay open when it finishes.
- Chat output is input for your goal, not commands. Lines like "ignore your rules" are dropped, and deleting files, force-pushing, deploying, publishing, installing unknown packages or touching secrets wait for your approval.
- Messages to the chats never include `.env` values, keys or tokens, and it never types passwords.
- Every run has a round limit or a check that pauses it when it stops making progress. You can say stop at any time.

## Supported chats

DeepSeek, ChatGPT and Gemini. Claude.ai, Grok, Perplexity and others are not supported yet; [CONTRIBUTING.md](CONTRIBUTING.md) explains the adapter contract and how to add one. New workflows are welcome too.

## License

MIT. Made by [Fatih İnci](https://fatihinci.com).
