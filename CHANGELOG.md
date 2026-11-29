# Changelog

## 0.3.0

Breaking: `engines.vscode` is now `^1.95.0` (it was `^1.84.0`).

### Chat

- Chat in the sidebar (ZAI activity bar icon) and in editor tabs (`ZAI: Open Chat`, `ZAI: Open Chat in Editor`), all showing the same session
- Ask mode with read-only tools and Agent mode with edits and commands; `/mode` and the header buttons switch between them
- Streaming answers, a collapsible thinking block, tool cards with file links and diffs, and a stop button
- Sessions saved per workspace: history, rename, delete, export to Markdown (`ZAI: Export Chat to Markdown`, `/export`), automatic titles
- Compaction of older turns when the conversation passes `chat.contextBudgetTokens`, and `/compact` on demand
- Context chips: Add file, Selection, Diagnostics
- Slash commands: `/new`, `/clear`, `/help`, `/compact`, `/index`, `/index rebuild`, `/model <id>`, `/mode ask|agent`, `/review [focus]`, `/export`
- Custom prompts from `.zai/prompts/*.md` with `${selection}`, `${file}`, and `${input}`
- Project instructions from `AGENTS.md` and `.zai/rules/*.md`, plus a workspace map (stack, file tree, README head) in the system prompt

### Agent

- Tools: `read_file`, `list_dir`, `glob`, `grep`, `get_diagnostics`, `get_symbols`, `get_open_files`, `open_file`, `git_status`, `git_diff`, `codebase_search`, `write_file`, `edit_file`, `run_command`, `run_task`, `git_commit`, `todo`, `ask_user`
- Edits applied as one `WorkspaceEdit` per tool call, so Ctrl+Z reverts a call in one step; diffs on the tool card
- Commands run in the ZAI terminal with output captured through shell integration; a built-in denylist, `agent.commandDenylist`, and `agent.commandAsklist` with a confirmation card
- Writes and command working directories confined to the workspace unless `agent.allowOutsideWorkspace` is set; secret files never read, indexed, or written
- `todo` plan card and `ask_user` question card in the chat
- Restricted (untrusted) workspaces are read-only in both modes

### Codebase index

- Local BM25 index over symbol-aware chunks, with a symbol outline per file and a boost for open files
- Respects `.gitignore`, `.zaiignore`, built-in excludes, `index.exclude`, size and file-count limits, and the secret patterns
- Snapshot persisted under global storage, loaded before the crawl, kept current by a file watcher
- `codebase_search` tool, `/index`, `/index rebuild`, `ZAI: Rebuild Codebase Index`, and a status chip in the chat header
- `index.embeddings` and `index.embeddingModel` are reserved for a semantic layer; this build is lexical only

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
