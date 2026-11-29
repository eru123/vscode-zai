# Changelog

## 0.3.0

Breaking: `engines.vscode` is now `^1.95.0` (it was `^1.84.0`).

### Chat

- Redesigned webview on VS Code theme variables: a header with the chat title as a dropdown and new/history/⋯ menus, an indexing progress line, right-aligned user bubbles with context chips, full-width replies with a "ZAI · model · mode" meta line, tool steps grouped into one collapsible row, code-block cards with Apply / View diff / Reject, an empty state with suggestions and recent chats, a single-card composer with mode and model menus and send/stop states, and usage meters in the footer
- Chat in the sidebar (ZAI activity bar icon) and in editor tabs (`ZAI: Open Chat`, `ZAI: Open Chat in Editor`), all showing the same session
- Ask mode with read-only tools and Agent mode with edits and commands; `/mode` and the header buttons switch between them
- Streaming answers, a collapsible thinking block, tool cards with file links and diffs, and a stop button
- Sessions saved per workspace: history, rename, delete, export to Markdown (`ZAI: Export Chat to Markdown`, `/export`), automatic titles
- Compaction of older turns when the conversation passes `chat.contextBudgetTokens`, and `/compact` on demand
- Context chips: Add file, Selection, Diagnostics
- `#src/app.ts:12-40` references in a message become line-range file attachments
- Image attachments (paste or pick): described by `glm-4.6v` on the same key, thumbnail kept on the message
- Slash commands: `/new`, `/clear`, `/help`, `/compact`, `/index`, `/index rebuild`, `/model <id>`, `/mode ask|agent`, `/review [focus]`, `/export`
- Custom prompts from `.zai/prompts/*.md` with `${selection}`, `${file}`, and `${input}`
- Project instructions from `AGENTS.md` and `.zai/rules/*.md`, plus a workspace map (stack, file tree, README head) in the system prompt
- Skills: `.zai/skills/*/SKILL.md` and `~/.agents/skills/*/SKILL.md` listed in the system prompt, loaded on demand with `load_skill`
- `recall_sessions` searches the workspace's other chats and returns clipped excerpts

### Harness

- Event-driven runtime around the agent loop with hooks at `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `Stop`, `SubagentStop`, `PreCompact` and `Notification`, configured in `.zai/hooks.json` and the `hooks` setting (Claude Code shape: exit 2 blocks, JSON stdout decides, plain stdout is context)
- A `Stop` hook can send the agent back to work, up to three times a turn
- Sub-agents through `dispatch_agent`: built-in `explorer`, `planner`, `reviewer`, `fixer`, plus `.zai/agents/*.md`; `wait: true` for the report now, `wait: false` to end the reply and resume the chat when the child finishes, with the child's transcript on a card

### Background reviewer

- Watches saves, idle edits and diagnostics; asks `models.fast` whether there is a bug, improvement, missing test or next step worth offering, and shows offers on a Suggestions card with Apply in chat and Dismiss
- New problems in a touched file become an offer without a model call; an idle sweep reviews the working-tree diff every ten minutes
- Rate limits, a confidence threshold, deduplication and a quota guard; a notification when the chat is hidden; Watch chip, `ZAI: Toggle Background Reviewer`, `ZAI: Review My Changes Now`, `ZAI: Clear Suggestions`

### Agent

- Tools: `read_file`, `list_dir`, `glob`, `grep`, `get_diagnostics`, `get_symbols`, `get_open_files`, `open_file`, `git_status`, `git_diff`, `codebase_search`, `write_file`, `edit_file`, `run_command`, `run_task`, `git_commit`, `todo`, `ask_user`, `dispatch_agent`, `load_skill`, `recall_sessions`
- Edits applied as one `WorkspaceEdit` per tool call, so Ctrl+Z reverts a call in one step; every edit of a reply is also on a changes card with **Undo all**; diffs on the tool card
- Commands run in the ZAI terminal with output captured through shell integration; a built-in denylist, `agent.commandDenylist`, and `agent.commandAsklist` with a confirmation card
- Writes and command working directories confined to the workspace unless `agent.allowOutsideWorkspace` is set; secret files never read, indexed, or written
- `todo` plan card and `ask_user` question card in the chat
- Restricted (untrusted) workspaces are read-only in both modes

### Codebase index

- Local BM25 index over symbol-aware chunks, with a symbol outline per file and a boost for open files
- Respects `.gitignore`, `.zaiignore`, built-in excludes, the editor's `files.exclude`, `search.exclude` and `files.watcherExclude`, `index.exclude`, size and file-count limits, and the secret patterns; setting changes rebuild it
- Snapshot persisted under global storage, loaded before the crawl, kept current by a file watcher
- One workspace enumeration per crawl (nested ignore files and the system prompt's file tree come from the same listing), four files read at a time, a 90-second crawl budget, a listing cap of twice `index.maxFiles`, and the crawl starts 15 seconds after the chat opens so it never competes with a first message; `index.maxFiles` defaults to 5,000
- `codebase_search` tool, `/index`, `/index rebuild`, `ZAI: Rebuild Codebase Index`, and a status chip in the chat header
- Optional local embedding ranker fused with BM25 (`index.embeddings`, off by default): the worker and the fusion ship, the model runtime does not; measured too slow and too memory-hungry on an older CPU to enable by default

### Editor integration

- Code actions: `ZAI: Fix this problem` as a quick fix, and explain, edit, and add-tests actions on the lightbulb menu
- `ZAI: Edit Selection with Instructions`, `ZAI: Explain Selection`, `ZAI: Add Tests for Selection` on the editor context menu
- `ZAI: Fix This Problem` for the problem at the cursor
- `ZAI: Explain Terminal Output` and `ZAI: Fix This Terminal Error`

### Quota

- Coding Plan usage in the status bar and in a chat header chip: five-hour and weekly windows, personal and team plans, reset times
- `ZAI: Refresh Coding Plan Quota`; readings cached for 50 seconds, refreshed every ten minutes

### MCP

- `zaiAutocomplete.mcp.servers` with stdio (`command`, `args`, `env`) and HTTP (`url`, `headers`) servers, exposed as `mcp_<server>_<tool>`
- `web_search` and `web_read` through the Coding Plan's MCP servers, behind `web.searchEnabled`

### Build

- Extension host bundled with esbuild, chat webview built with Vite
- `npm run build`, `npm test`, and `npm run test:ui`
- `npm run test:e2e`: a real VS Code extension host (`@vscode/test-electron`) runs Ask, Agent edit, Undo all, command capture, quota and index against the live Coding Plan; `test/live.test.ts` covers the streaming, quota and web endpoints when `ZAI_LIVE=1`
- Published to GitHub Releases and Open VSX from a `v*` tag

## 0.2.0

- Commit message generation from staged changes, falling back to unstaged changes and untracked files
- Sparkle button in the Source Control title bar plus a command palette entry
- `commitModel` and `maxCommitDiffChars` settings

## 0.1.0

Initial release.

- Inline ghost text completions from the GLM Coding Plan endpoint
- API key in secret storage with an environment variable fallback
- Output sanitizer for fences, echoed code, and bracket duplication
- Status bar state, manual trigger command, and per-language exclusions
