# ZAI

An AI coding assistant for VSCodium that lives in the editor: a chat with an agent that reads, edits, and runs commands; a codebase index; inline completions; commit messages; code actions and terminal commands. Everything runs on the [GLM Coding Plan](https://z.ai) from Z.AI.

It works with the standard Coding Plan endpoint, so a Lite, Pro, or Max subscription is enough. No proxy, no account system, one API key, and no telemetry.

## What it does

- Chat in the sidebar or in an editor tab, with two modes: **Ask** for questions and **Agent** for changes. Answers stream, tool calls show up as cards, and every chat is saved per workspace
- Agent mode reads files, searches the codebase, edits files, runs commands in a terminal, and commits, with a built-in denylist for the commands that destroy machines
- A local codebase index (BM25 over symbol-aware chunks) backs `codebase_search`, so answers draw on the repository and not only the open file
- Ghost text suggestions on every keystroke, debounced and cancellable, powered by `glm-5.3-flash` by default
- Commit message generation from staged or unstaged changes, written straight into the SCM input box
- Code actions on the lightbulb menu, selection commands in the editor context menu, and two commands for terminal output
- Coding Plan quota in the status bar and in the chat header: the five-hour and weekly windows
- The API key lives in the editor's secret storage, never in settings.json
- Works in VSCodium 1.95+

## Setup

1. Get an API key from the [Z.AI API keys page](https://z.ai/manage-apikey/apikey-list). A Coding Plan subscription covers the default endpoint.
2. Install the extension (see below).
3. Run **ZAI: Set API Key** from the command palette and paste the key.

The key is stored through the editor's SecretStorage API. On headless setups where you cannot open the input box, the extension also reads a `ZAI_API_KEY` environment variable as a fallback.

### Installing the VSIX

Grab a `vsix` from the releases page (or build one with `npx vsce package`), then:

```bash
codium --install-extension vscode-zai-<version>.vsix
```

Or open the Extensions view, pick **Install from VSIX...**, and select the file.

### Building from source

```bash
npm ci
npm run build
npm test
npm run test:ui
npx vsce package
```

`npm run build` bundles the extension host with esbuild into `dist/extension.js` and the chat webview with Vite into `dist/webview/`. `npm test` compiles and runs the host tests with `node --test`; `npm run test:ui` runs the webview tests with vitest and jsdom. Pressing F5 runs `npm run build` first through the `preLaunchTask` in `.vscode/launch.json`. For iteration, `npm run watch:ext` and `npm run watch:webview` rebuild on change.

## Chat

Open the chat with the ZAI icon in the activity bar (the lightning bolt), or with **ZAI: Open Chat**. **ZAI: Open Chat in Editor** opens the same chat in an editor tab beside the current one; you can open several, and all of them show the same session.

The header shows the chat's title as a dropdown of recent chats, and three buttons: new chat, history, and a **⋯** menu with the background reviewer's switch, **Re-index workspace**, and **Settings**. While the codebase index is crawling, a progress line under the header shows how far it is.

### Modes

- **Ask** answers questions. The model only gets read-only tools: it can read files, search, and inspect, but it never edits and never runs a command. When a change is needed it shows the edit as a code block and tells you to switch.
- **Agent** does the work. The model gets every tool: it reads before editing, applies edits, runs commands and tests, and commits when asked. Edits land without a confirmation step; the safeguards are the mode, the workspace boundary, the command denylist, and the undo stack (see "How the agent works").

Switch with the Ask/Agent menu in the composer's toolbar or with `/mode ask|agent`. A new chat starts in the mode the previous one was in. In a restricted (untrusted) workspace, both modes are read-only and the chat shows a banner saying so.

### Streaming, thinking, tool cards

Answers stream as the model writes them. A reply starts with a meta line, "ZAI · model · mode", and renders as plain text on the sidebar, without a bubble. With thinking on (the default in Agent mode, off in Ask) a collapsible **Thinking** block sits above the answer. Consecutive tool calls collapse into one row ("✓ Read 3 files, searched 1 symbol") that expands to a card per call with the tool name, a one-line summary, a status icon, and the files it touched as clickable links; expand a card to see the input and the output, or the diff for an edit. Code blocks are bordered cards with a copy button; when a block names a file, it also gets **Apply**, **View diff**, and **Reject**. While a turn runs, the send button becomes a stop button, and if you scroll up during a stream a **Jump to latest** button appears. The footer of an answer shows the tokens the turn used.

### Sessions

Every chat is saved, per workspace, under the extension's global storage. The history button in the chat header lists them: click to open, double-click (or the pencil) to rename, the trash button to delete after a confirmation, and the download button to export the chat to Markdown. **ZAI: Export Chat to Markdown** exports the current chat; the file lands in `exports/` under the global storage folder. A new chat gets a title from its first message, written by the fast model.

Long chats are compacted: the last four turns go to the model verbatim and the older ones are replaced by a summary, written when the conversation passes `chat.contextBudgetTokens`. `/compact` does it on demand.

### Context chips

The composer's toolbar attaches context to the next message with three icon buttons:

- **Attach file** opens a file picker (files inside the workspace only) and attaches the file's content
- **Add image** attaches a screenshot or photo
- **Add diagnostics** attaches the problems the editor reports, for the whole workspace

When the editor has a selection, a dashed **+ Selection** chip above the message box attaches it (or the line under the cursor when nothing is selected). Typing `@` in the message box opens the file picker. The content is captured once (a file when you pick it, the selection and the problems when you send), so later turns see the same text. Files that match the secret patterns are refused.

Two more ways to point at code and one to show a picture:

- Type `#src/app.ts`, `#src/app.ts:12`, or `#src/app.ts:12-40` anywhere in the message. The token becomes a file attachment holding just those lines, and the message shows `src/app.ts:L12-40` in its place. Paths with spaces go in quotes: `#"my folder/notes.md":3-9`. A bare `#word` is left alone.
- **Add image** (or paste an image into the message box) attaches a screenshot or photo. The chat model is text-only, so each image is first described by a vision model on the same key (`glm-4.6v`, falling back to `glm-5.3-flash`), and the description is what the chat model reads; the thumbnail stays on the message. Error messages in screenshots come through verbatim.

### Slash commands

Type `/` to see the list with descriptions; arrow keys and Enter pick one.

| Command | What it does |
| --- | --- |
| `/new`, `/clear` | Start a new chat |
| `/help` | Show the commands, including the workspace's own |
| `/compact` | Summarize the older turns now |
| `/index` | Show the codebase index status; `/index rebuild` rebuilds it |
| `/model <id>` | Switch the chat model, for example `/model glm-5.4` |
| `/mode ask\|agent` | Switch mode |
| `/review [focus]` | Send the current git changes to the chat with a review request; the optional focus narrows it, for example `/review error handling` |
| `/export` | Export the current chat to Markdown |
| `/<name>` | A custom prompt from `.zai/prompts/<name>.md`, with the text after the command as `${input}` |

## Tools

These are the tools the model can call in Agent mode. Ask mode has the read-only ones.

| Tool | Kind | What it does |
| --- | --- | --- |
| `read_file` | read | Reads a text file with line numbers, optionally a line range. Refuses binary files and secret files. |
| `list_dir` | read | Lists a directory, directories first; depth greater than one lists subdirectories. |
| `glob` | read | Finds files whose path matches a glob. |
| `grep` | read | Searches file contents with a regular expression, up to 200 matches, optionally narrowed by a glob. |
| `get_diagnostics` | read | Returns the editor's errors and warnings. |
| `get_symbols` | read | Returns the symbol outline of one file (functions, classes, methods, variables) with line ranges. |
| `get_open_files` | read | Lists the open editors, with language, cursor line, and selection. |
| `open_file` | read | Opens a file in the editor at a line. Changes nothing on disk. |
| `git_status` | read | Returns staged, changed, and untracked files of the repository. |
| `git_diff` | read | Returns a unified diff, staged or working tree, optionally for one path. |
| `codebase_search` | read | Searches the codebase index by keywords; returns the best chunks with file paths and line ranges. |
| `web_search` | read | Searches the web through the Coding Plan's search server. |
| `web_read` | read | Fetches one page and returns its readable content. |
| `write_file` | write | Writes a whole file, creating parent directories. |
| `edit_file` | write | Replaces exact text in an existing file; each `old_string` must match exactly and be unique unless `replace_all` is set. |
| `run_command` | execute | Runs a shell command in the ZAI terminal and returns its output and exit code. |
| `run_task` | execute | Starts a VS Code task from `tasks.json` by name; its output shows in the terminal panel and is not captured. |
| `git_commit` | write | Commits the staged changes with the given message; `stage: "all"` stages everything first. |
| `todo` | read | Shows a plan in the chat and keeps it current while the agent works. |
| `ask_user` | read | Asks you a question, with choices when the question has a fixed set of answers. |
| `mcp_<server>_<tool>` | read or write | A tool from an MCP server you configured (see "MCP servers"). |

Read-only tools run in parallel when the model asks for several at once; anything else runs one at a time.

## How the agent works

**Mode gating.** The model is offered only the tools its mode allows: read tools in Ask, everything in Agent. A restricted workspace always gets read tools only, whatever the mode, and the write and execute tools refuse with a message that says to trust the workspace.

**Edits.** `edit_file` and `write_file` go through one `WorkspaceEdit` per call, so each call is one step in the editor's undo stack: Ctrl+Z (Edit > Undo) in that editor reverts the whole call, across every file it touched. Every edit of a reply is also collected on a **changes card** under that reply ("2 files changed, +12 −4"), and its **Undo all** reverts the whole reply in one go, later edits first. The edit is saved to disk after it lands, so a command that follows sees the new text. The diff is on the tool card. Relative paths resolve against the first workspace folder. Writes are confined to the workspace folders; `agent.allowOutsideWorkspace` lifts that.

**Commands.** `run_command` runs in a terminal named **ZAI**, reused per working directory, and captures the output through the editor's shell integration: the exit code and the text come back to the model. Without shell integration the command still runs, but the output is not captured and the model is told to ask you for it. ANSI escape sequences are stripped, and long output is cut to its head and tail before it reaches the model (`chat.maxToolResultChars`). A command is interrupted after `agent.commandTimeoutMs` (two minutes by default). The working directory must be inside the workspace unless `agent.allowOutsideWorkspace` is set.

**The built-in denylist.** These commands are refused whatever the settings say, matched case-insensitively anywhere in the command line:

- `rm -rf` (any flag order) aimed at `/`, `~`, `*`, or `.`
- A fork bomb (`:(){ :|:& }`)
- `sudo` and `doas`
- `mkfs` (any filesystem), `dd if=`, and writing to `/dev/sd*`, `/dev/nvme*`, `/dev/hd*`, `/dev/disk*`
- `shutdown`, `reboot`, `halt`, `poweroff`
- `chmod 777` (or `-R`) on `/`
- `crontab -r`
- `curl` or `wget` piped into `sh`, `bash`, `zsh`, or `dash`
- `git push --force` (or `-f`) to `main` or `master`; `--force-with-lease` is allowed
- `git reset --hard` and `git clean` with `-f`, `-d`, or `-x`

It is a rail against the obvious catastrophes, not a sandbox. Add to it with `agent.commandDenylist` (regular expressions, case-insensitive). `agent.commandAsklist` holds patterns that should ask first: a matching command shows a confirmation card in the chat and runs only when you accept.

**Secrets.** Files matching `index.secretPatterns` (by default `.env`, `.env.*`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `id_rsa*`, `id_ed25519*`, `.npmrc`, `.netrc`, `credentials`, `*.kdbx`) are never read by a tool, never indexed, never written, and never attached to a message. The system prompt also tells the model not to repeat a key or token that shows up in a tool result.

**Budget.** A turn stops after `chat.maxSteps` tool rounds (25 by default). Tool results longer than `chat.maxToolResultChars` are cut to their head and tail before the model sees them.

## Hooks and sub-agents

The chat runs on a small harness around the agent loop. Every transition is an event, and two things can plug into it: hooks, which run commands at fixed points, and sub-agents, which the model can hand work to.

**Hooks** live in `.zai/hooks.json` in a workspace folder (and in the `hooks` setting, which is merged after the files), in the shape Claude Code uses:

```json
{
  "hooks": {
    "PreToolUse": [
      { "matcher": "edit_file|write_file", "hooks": [ { "type": "command", "command": "npm run lint", "timeout": 30 } ] }
    ],
    "Stop": [ { "hooks": [ { "type": "command", "command": "node .zai/checks/done.js" } ] } ]
  }
}
```

The events are `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `Stop`, `SubagentStop`, `PreCompact` and `Notification`. `matcher` is a regular expression tested against the tool name; a missing matcher matches everything. Each command runs in the first workspace folder with the event as JSON on stdin (`event`, `sessionId`, `cwd`, `toolName`, `toolInput`, `toolResult`, `prompt`, `agent`, `stopReason`) and `ZAI_HOOK_EVENT`, `ZAI_SESSION_ID`, `ZAI_HOOK_TOOL` in the environment. It is killed after `timeout` seconds (30 by default). What it says back:

- **exit 2** blocks the action; its stderr (or stdout) is told to the model.
- **exit 0 with JSON** decides: `{"decision":"block","reason":"…"}` blocks, `{"continue":true}` sends the agent back to work at `Stop` or `SubagentStop` (at most three times per turn), `{"updatedInput":{…}}` replaces a tool's input when it still passes the tool's schema.
- **exit 0 with plain text** adds the text as context for the model (shown as `[context]` on your prompt, `[hook]` on a tool result).

Anything else, including a crash or a timeout, is treated as allowed and reported as a failed hook in the chat. Hook events show as a one-line badge above the composer. Hooks are commands from the repository, so they run with your trust decision on the workspace; the file is re-read when it changes.

**Sub-agents.** `dispatch_agent` hands a self-contained task to a child agent with a fresh context, its own tools, model and step budget. Four come built in: `explorer` (reads the codebase and reports facts), `planner`, `reviewer`, and `fixer` (full tools). Projects add their own as markdown in `.zai/agents/`:

```markdown
---
name: migrate
description: Plans and applies a database migration in this repo
tools: read_file, edit_file, run_command
model: glm-5.3
maxSteps: 15
---
You are the migration agent. Read db/migrations first, follow the numbering, and run the migration tests before you report.
```

With `wait: true` the reply waits for the child's report and the tool result is the report. With `wait: false` (the default) the reply ends, the child keeps running in the background, and when it finishes its report arrives as a **Sub-agent report** message and the chat runs again from there, so long tasks do not hold the reply open. A sub-agent's transcript (its steps, tool calls, and report) is shown on a card under the reply; `SubagentStop` hooks run before the report is accepted. `stop` cancels the sub-agents of the reply too.

## Codebase index

The index is local and lexical: every file is split into chunks along symbol boundaries, tokenized, and scored with BM25. A search returns the best chunk per file, with a line range and a snippet, boosted for files that are open in the editor. The model reaches it through `codebase_search`, which it is told to try before `grep` when it does not know the exact identifier.

What the index respects:

- `.gitignore` in each workspace folder and in its direct subfolders, unless `search.useIgnoreFiles` is off
- `.zaiignore` in each workspace folder, with the same syntax as `.gitignore`
- A built-in list: `node_modules`, `.git`, `dist`, `out`, `build`, `.venv`, `vendor`, `coverage`
- The editor's own `files.exclude`, `search.exclude` and `files.watcherExclude`, and `index.exclude` for extras, all in the same glob syntax (braces expand; a directory pattern also excludes its contents)
- `index.maxFileSizeKb` (1024) and `index.maxFiles` (5,000; the listing stops at twice that and the oldest file is evicted past the cap)
- The secret patterns below

Changing any of those settings rebuilds the index. The workspace is enumerated exactly once per crawl (the file tree in the system prompt comes from that same listing), files are read four at a time, a crawl gives up after 90 seconds and keeps what it has, and it starts 15 seconds after the chat is first opened so it never competes with your first message. On a 5,000-file monorepo the crawl takes a few seconds and some 260 MB of memory; search answers in around ten milliseconds.

The snapshot is persisted as `lexicon.json` under the extension's global storage, loaded before the crawl so search works right after startup, and saved two seconds after a change. A file watcher keeps it current. While a crawl runs, the progress line under the header shows "Indexing workspace · N of M files"; once it is done, the footer under the composer says "Index ready". **Re-index workspace** in the **⋯** menu, **ZAI: Rebuild Codebase Index**, and `/index rebuild` crawl again. The index starts when the chat is first shown.

Semantic search is experimental and off by default. It runs a local embedding model beside BM25 and fuses the two rankings, so paraphrased queries find code that keyword search misses; the model runtime is not bundled: install it in the extension folder with `npm install --no-save @huggingface/transformers onnxruntime-node`, turn `index.embeddings` on, and the first index downloads `index.embeddingModel` (about 23 MB, int8) into the extension's global storage. Nothing is sent anywhere; vectors are cached per chunk so only changed chunks re-embed. Measured on a 2013 desktop: about 4 files per second and a peak of 1.6 GB of memory while embedding, against a budget of 50 files per second and 300 MB, which is why it is opt-in. `node scripts/check-embed.mjs` prints the numbers for your machine. Until the runtime is present, or whenever the model fails to load, the index stays lexical and the output channel says so once.

## Background reviewer

While you work, the extension watches what changes and offers help when it finds something worth offering. It is on by default; **Watch mode** in the header's **⋯** menu turns it off, and **ZAI: Toggle Background Reviewer** does the same.

- **On save**, and again once you have stopped editing a file for `observe.idleSeconds` (45), it takes what changed in that file (the git diff when the folder is a repository, otherwise the edits since it started watching), the file's problems, and asks `glm-5.3-flash` whether there is something concrete to say. An offer is one of: a **bug** it can point at in the diff, a small **improvement**, a missing **test**, or a strongly implied **next step**. It is told to stay quiet otherwise.
- **New problems** in a file you just touched become an offer at once, with no model call.
- **Every `observe.idleSweepMinutes` (10)** while you are idle with uncommitted changes, it reviews the whole working-tree diff for bugs and improvements, up to five findings a sweep.

Offers collect on the **Suggestions** card above the composer, newest first, each with its kind, the file and line, and a confidence. **Apply in chat** starts an Agent turn with the suggestion and the file attached; the × dismisses it; **Clear** drops them all. When the chat is not on screen and an offer reaches `observe.popupConfidence`, a single notification offers to open the chat. At most `observe.maxPerHour` offers an hour are made, an offer with the same title on the same file is not repeated within ten minutes, and model reviews pause when the plan's quota is above 90% used. **ZAI: Review My Changes Now** reviews the active file and the working tree immediately; **ZAI: Clear Suggestions** empties the card.

## Project instructions

Each turn's system prompt carries the workspace: the detected stack (from `package.json`, `go.mod`, `Cargo.toml`, `composer.json`, `pyproject.toml`, `requirements.txt`, `Gemfile`, `.csproj`, `Dockerfile`, Compose, Wrangler), a file tree, the head of `README.md`, the open files, the active file and its selection, and a summary of the editor's problems.

On top of that, two kinds of files are read as instructions, marked in the prompt as authoritative over the model's general habits:

- `AGENTS.md` at the root of each workspace folder (8,000 characters each, 24,000 in total)
- `.zai/rules/*.md` in each workspace folder, up to 50 files, sorted by name

Change them and the next turn sees the new text.

### Custom prompts

Every `*.md` under `.zai/prompts/` in a workspace folder becomes a slash command named after the file without its extension: `.zai/prompts/summarize.md` gives `/summarize`. The first line may be `description: ...`, which is removed from the template. The template can use `${selection}` (the active editor's selection), `${file}` (the active file's path), and `${input}` (the text typed after the command); `{{selection}}` and friends work too. When two folders define the same name, the first folder wins. The commands show up in `/help` and in the slash popup.

### MCP servers

Servers under `zaiAutocomplete.mcp.servers` are connected when the chat opens and whenever the setting changes. Each entry is either a stdio server or an HTTP one:

```json
"zaiAutocomplete.mcp.servers": {
  "filesystem": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "/path"], "env": {} },
  "context7": { "url": "https://mcp.context7.com/mcp", "headers": { "Authorization": "Bearer ..." } }
}
```

Each server's tools are listed once and exposed as `mcp_<server>_<tool>`, with the server's own description and schema. A server that declares `readOnlyHint` on a tool makes it a read tool, available in Ask mode; everything else is a write tool, Agent mode only. A server that fails to connect is reported in a warning and in the **ZAI** output channel; the others still work. The connect timeout is 20 seconds. stdio servers inherit the editor's environment plus the `env` you give them, and their stderr goes to the output channel. Values in `env` and `headers` are redacted from logs.

### Skills

Skills are packaged workflows: a folder with a `SKILL.md` that holds instructions, and often scripts beside it. The project's `.zai/skills/*/SKILL.md` and your own `~/.agents/skills/*/SKILL.md` are listed by name and description in every turn's system prompt (60 at most), and the model pulls one in with the `load_skill` tool before it relies on it. A skill's frontmatter is `name` and `description`; the body is the instruction. Loaded skills stay listed for the rest of the session. The user folder is only ever read.

### Recalling past chats

`recall_sessions` searches your other chats in this workspace and returns clipped excerpts of the best-matching messages, so an earlier decision or debugging session can be pulled into the current one without retyping it. It skips the chat it is called from.

## Editor integration

- **Editor context menu** (with a selection): **ZAI: Edit Selection with Instructions** asks for the instruction, **ZAI: Explain Selection**, and **ZAI: Add Tests for Selection** send the selection, or the line under the cursor, to the chat. All three open the chat in Agent mode.
- **Lightbulb menu**: **ZAI: Fix this problem** is a quick fix for each error or warning at the cursor (at most three per range), with three lines of context around it. The refactor section has the same explain, edit, and add-tests actions.
- **ZAI: Fix This Problem** does the same from the command palette, for the problem at the cursor.
- **ZAI: Explain Terminal Output** and **ZAI: Fix This Terminal Error** send the terminal's selected output to the chat. `Terminal.selection` is not in the stable 1.95 API, so on builds that do not expose it the command asks you to paste the output instead.

## Commit messages

The sparkle button in the Source Control view title bar (or the **ZAI: Generate Commit Message** command) writes a commit message into the SCM input box.

It describes your staged changes when the index is not empty and falls back to unstaged changes otherwise. New untracked files, which `git diff` never shows, get folded in as content so a brand new module still gets described. With several repositories open, the repo holding the active editor's file wins.

The message follows Conventional Commits: a lowercase imperative subject of at most 72 characters, with a short body only when the subject alone leaves real questions open. It replaces whatever is already in the input box.

The button sits in the view title rather than inside the input box because the input box menu is proposed API that only bundled extensions can ship.

## Quota

The Coding Plan's usage is read the way Z.AI's own console reads it: from the monitor API at the origin of `baseUrl`, with your key as the only authentication. Personal plans answer directly; a key whose account has no plan of its own is looked up among the user's team plans (up to three), and a team's windows are shown with the team's name. Both windows are read, the five-hour one and the weekly one, with the percentage used, the reset time, and the plan level where Z.AI gives them.

It shows in two places: a status bar item on the right (`5h 62%`, with both windows and the reset times in the tooltip) and the usage meters under the composer (`5h` and `Week`, each a small bar with a percentage; amber from 75%, red above 90%). Click the meters to read it again; **ZAI: Refresh Coding Plan Quota** does the same. A reading is reused for 50 seconds and the status bar refreshes every ten minutes. When the key is refused, the account has no plan, or Z.AI cannot be reached, the item says `quota unavailable` with the reason in the tooltip. The status bar item follows `showStatusBar`.

Z.AI publishes no API for this; the response shapes come from its own clients and can change without notice.

## Configuration

All settings live under `zaiAutocomplete`. The defaults work with a standard GLM Coding Plan subscription.

### Inline completions

| Setting | Default | What it controls |
| --- | --- | --- |
| `enabled` | `true` | Master switch for inline suggestions. The status bar item toggles this too. |
| `baseUrl` | `https://api.z.ai/api/coding/paas/v4` | Coding Plan endpoint. Use `https://api.z.ai/api/paas/v4` with a pay-as-you-go key. |
| `model` | `glm-5.3-flash` | Completion model. `glm-5.3` is stronger but slower; `glm-5.3-flashx` needs a plan tier that includes it. The enum also lists `glm-5.4`, `glm-5.2`, and `glm-4.7`. |
| `maxTokens` | `256` | Cap on generated tokens per suggestion. |
| `temperature` | `0.2` | Low keeps suggestions predictable. |
| `debounceMs` | `300` | Idle time after the last keystroke before a request goes out. |
| `prefixChars` | `3000` | Code before the cursor sent as context. |
| `suffixChars` | `1500` | Code after the cursor sent as context. |
| `maxCompletionLines` | `8` | Hard cap on suggestion length. |
| `timeoutMs` | `10000` | Request timeout. |
| `disableThinking` | `true` | Sends `thinking: disabled` so reasoning models answer directly. Turn off if your endpoint rejects the parameter. |
| `commitModel` | `glm-5.3` | Model for commit message generation. It is a one-shot call, so a stronger model is a fine choice. Leave empty to reuse the completion model. |
| `maxCommitDiffChars` | `60000` | Commit message generation reads at most this many characters of diff. |
| `excludeLanguages` | `plaintext`, `log` | Language IDs that never get suggestions. |
| `maxFileChars` | `200000` | Files longer than this are skipped. |
| `showStatusBar` | `true` | Show the status bar item (completions and quota). |

### Chat and models

| Setting | Default | What it controls |
| --- | --- | --- |
| `models.fast` | `glm-5.3-flash` | Quick jobs: session titles, summaries, custom prompts. |
| `models.chat` | `glm-5.3` | Chat in Ask mode. |
| `models.agent` | `glm-5.3` | Chat in Agent mode. Tool calling wants the stronger model. |
| `chat.thinkingAsk` | `false` | Let the model think before answering in Ask mode. Slower, sometimes better. |
| `chat.thinkingAgent` | `true` | Let the model think in Agent mode. |
| `chat.maxSteps` | `25` | Tool rounds one turn may take before the loop stops. |
| `chat.contextBudgetTokens` | `100000` | Conversation size that triggers compaction of older turns. |
| `chat.maxToolResultChars` | `20000` | Longest tool result handed to the model. Longer ones keep head and tail. |
| `chat.temperature` | `0.3` | Sampling temperature for chat. |
| `chat.maxTokens` | `4096` | Upper bound on generated tokens per model call. |
| `chat.timeoutMs` | `120000` | Abort a model call after this many milliseconds without a chunk. |

The model menu in the composer toolbar offers the three `models.*` values plus `glm-5.4`, `glm-5.3`, and `glm-5.3-flash`, and whatever the session already used. `/model <id>` takes any id.

### Agent

| Setting | Default | What it controls |
| --- | --- | --- |
| `agent.allowOutsideWorkspace` | `false` | Let the agent write, and run commands, outside the workspace folders. |
| `agent.commandDenylist` | `[]` | Case-insensitive regex patterns for commands the agent may never run. Added to the built-in list. |
| `agent.commandAsklist` | `[]` | Case-insensitive regex patterns for commands that should ask before running. |
| `agent.commandTimeoutMs` | `120000` | Kill a command the agent ran after this long. |

### Codebase index

| Setting | Default | What it controls |
| --- | --- | --- |
| `index.enabled` | `true` | Keep a codebase index for `codebase_search`. |
| `index.maxFiles` | `5000` | Most files the index holds; the crawl lists at most twice as many paths. |
| `index.maxFileSizeKb` | `1024` | Files larger than this are left out of the index. |
| `index.exclude` | `[]` | Extra glob patterns for files the index should skip, on top of `.gitignore` and `.zaiignore`. |
| `index.secretPatterns` | `.env`, `.env.*`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `id_rsa*`, `id_ed25519*`, `.npmrc`, `.netrc`, `credentials`, `*.kdbx` | Files the agent never reads or indexes. |
| `index.embeddings` | `false` | Experimental: fuse a local embedding ranker into `codebase_search`. Needs the optional model runtime installed (see Codebase index); falls back to BM25 without it. |
| `index.embeddingModel` | `Xenova/all-MiniLM-L6-v2` | Hugging Face model id for the local embedding model, downloaded on first use. |

### Web and MCP

| Setting | Default | What it controls |
| --- | --- | --- |
| `web.searchEnabled` | `true` | Offer `web_search` and `web_read`, which use the Coding Plan's MCP servers. |
| `mcp.servers` | `{}` | MCP servers to expose as tools, keyed by name: `{ command, args, env }` for stdio or `{ url, headers }` for HTTP. |
| `hooks` | `{}` | Hooks in the `.zai/hooks.json` shape, merged after the project's files. See "Hooks and sub-agents". |

### Background reviewer

| Setting | Default | What it controls |
| --- | --- | --- |
| `observe.enabled` | `true` | Watch edits and make offers. The ⋯ menu's Watch mode row toggles it. |
| `observe.onSave` | `true` | Review a file shortly after it is saved. |
| `observe.idleSeconds` | `45` | Review a file once editing has paused this long. |
| `observe.idleSweepMinutes` | `10` | Review the whole working-tree diff this often while idle. |
| `observe.minConfidence` | `0.6` | Offers below this confidence are dropped. |
| `observe.popupConfidence` | `0.8` | Offers this strong also pop up as a notification when the chat is hidden. |
| `observe.maxPerHour` | `6` | Most offers per hour. |
| `observe.notify` | `true` | Show that notification at all. |
| `observe.model` | (empty) | Model for the reviewer; empty uses `models.fast`. |

## Commands

| Command | What it does |
| --- | --- |
| `ZAI: Set API Key` | Prompts for the key, stores it in secret storage |
| `ZAI: Clear API Key` | Removes the stored key |
| `ZAI: Enable/Disable Suggestions` | Flips `zaiAutocomplete.enabled` |
| `ZAI: Suggest Completion at Cursor` | Forces a suggestion without waiting for the debounce |
| `ZAI: Show Logs` | Opens the output channel |
| `ZAI: Generate Commit Message` | Writes a commit message into the SCM input box from staged or unstaged changes |
| `ZAI: Open Chat` | Focuses the chat in the sidebar |
| `ZAI: Open Chat in Editor` | Opens the chat in an editor tab beside the current one |
| `ZAI: Edit Selection with Instructions` | Asks how to change the selection, then sends it to the chat in Agent mode |
| `ZAI: Explain Selection` | Sends the selection to the chat in Agent mode with a request to explain it |
| `ZAI: Add Tests for Selection` | Sends the selection to the chat in Agent mode with a request to write tests |
| `ZAI: Fix This Problem` | Sends the problem at the cursor, with context, to the chat in Agent mode |
| `ZAI: Explain Terminal Output` | Sends the terminal's selected output to the chat in Agent mode |
| `ZAI: Fix This Terminal Error` | Sends the terminal's selected output to the chat in Agent mode |
| `ZAI: Rebuild Codebase Index` | Drops the index and crawls the workspace again |
| `ZAI: Refresh Coding Plan Quota` | Asks Z.AI for the quota again |
| `ZAI: Export Chat to Markdown` | Writes the current chat to a Markdown file and offers to open it |
| `ZAI: Toggle Background Reviewer` | Turns the background reviewer on or off |
| `ZAI: Review My Changes Now` | Reviews the active file and the working tree for bugs and improvements |
| `ZAI: Clear Suggestions` | Dismisses every offer on the Suggestions card |

There is no default keybinding that could shadow editor keys. To add your own, put entries like these in `keybindings.json`:

```json
[
  { "key": "ctrl+alt+z", "command": "zai.chat.open" },
  { "key": "ctrl+alt+i", "command": "zai.edit.selection", "when": "editorHasSelection" },
  { "key": "ctrl+alt+e", "command": "zai.explain.selection", "when": "editorHasSelection" }
]
```

## Privacy

Each chat turn sends the system prompt (the workspace map, the project instruction files, the skill list, the open files, the active file and its selection, and the problems summary), the recent conversation, the attachments you added, and the tool results the model asked for. `/review` sends the diff. `run_command` sends the command's output; MCP servers receive whatever the model sends them. An attached image is sent once to the vision model for a description, and only that description goes into the chat. The background reviewer sends the changed lines of a file you edited, or the working-tree diff, to the fast model. Hooks run commands on your machine with the event as input; what they read is up to them. The codebase index stays on the machine: searches return local chunks and nothing is uploaded for indexing. The quota request sends your key as authentication and nothing else. Inline completions send the prefix and suffix of the current file as described under "How it works".

There is no telemetry and no account. Requests carry your API key and go to `baseUrl`. If that trade is not acceptable for a file, do not attach it, or add its name to `index.secretPatterns` so the tools refuse it.

## Troubleshooting

- **401 on every request**: the key is wrong for the endpoint. Coding Plan keys go with the `coding` base URL, pay-as-you-go keys with the plain one.
- **429 with `glm-5.3-flashx`**: your plan does not include FlashX yet. Switch back to `glm-5.3-flash`.
- **The chat says "No API key"**: run **ZAI: Set API Key**, or set `ZAI_API_KEY` in the environment before starting the editor. The welcome screen has a button for it too.
- **Chat answers but never edits or runs commands**: the mode is Ask, or the workspace is restricted. Switch to Agent; for a restricted workspace, use **Workspaces: Manage Workspace Trust**.
- **A tool card says the output was not captured**: the ZAI terminal has no shell integration (an unusual shell, or the terminal was just created). The command ran; paste the output into the chat if the model needs it.
- **The chat says the index is off**: `index.enabled` is false, or the chat has not been shown yet since startup; the index starts with the chat. `/index` shows the state and `/index rebuild` crawls again.
- **Search returns nothing**: the index may still be crawling (the chip says Indexing), the file may be excluded by `.gitignore`, `.zaiignore`, or `index.exclude`, or over the size limit.
- **"N MCP server(s) failed to connect"**: open **ZAI: Show Logs**; each server's error is there. Check that `command` is on the PATH the editor sees, and that an HTTP server's `url` is reachable.
- **The chat view is blank**: the webview bundle is missing. Run `npm run build` (which builds `dist/webview`) and reload the window.
- **Edits refused as outside the workspace**: the path is not under a workspace folder. Open the folder, or set `agent.allowOutsideWorkspace`.
- **No suggestions at all**: check the status bar. A key icon means no key is set, a crossed zap means the last request errored, and the output channel has details.
- **Suggestions feel slow**: lower `prefixChars` and `suffixChars`, or stay on `glm-5.3-flash`.

## How it works

### Inline completions

The extension registers an `InlineCompletionItemProvider` and builds one chat request per trigger: a system prompt that describes the completion contract, and a user message containing the file context with a `<CURSOR>` marker. The response goes through a sanitizer that strips fences, drops prose preambles, removes code echoed from before the cursor, and trims bracket duplication against the text after the cursor. What survives shows up as ghost text.

Thinking is disabled on requests by default (`reasoning_tokens: 0`), which keeps `glm-5.3-flash` around the one second mark for small completions.

### The chat turn

A turn is a loop: the model streams a reply, and if it asks for tools, they run and their results go back as the next message, until the model answers without tools, the step budget runs out, or you press stop. The host owns the state (sessions, slash commands, attachments) and posts it to every chat surface; the webview is a React app built by Vite, loaded under a nonce-based content security policy. Partial text is kept when a turn is stopped mid-stream.

## License

[MIT](LICENSE)
