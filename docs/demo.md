# Demo walkthrough

About eight minutes of screen time, in this order, on a real project (the one the
bosses know). Everything below is driven from the chat in the sidebar; the
activity bar icon is the bolt.

## Before anyone joins the call

1. Install the build you will show: `npm run build && npx vsce package`, then
   `codium --install-extension vscode-zai-0.3.0.vsix` (or **Install from VSIX...**).
2. Set the key once: **ZAI: Set API Key**. The status bar shows `$(zap) GLM` ready.
3. Open the project and the chat once so the index builds. The chip in the chat
   header must say **ready** with a file count before the demo starts.
4. Check the quota chip. The plan is shared with the team; if the weekly window
   is above 90%, keep the demo to Ask mode and one small edit.
5. Have a scratch branch or a clean tree. Agent mode edits files for real.
6. Keep one earlier session in the history with a good answer. It is the
   fallback if the network or the API misbehaves live.

## The flow

**1. Ask, grounded in the project (90 s).** Welcome screen → "Explain the
structure of this project". Point at the tool cards while it runs: it searched
the index, read files, then answered with `path:line` references. Click one.

**2. Context chips (60 s).** Select a function in the editor, click **Selection**
in the composer, add a second file with **Add file**, then ask: "How does this
function get called, and what does the other file expect from it?" The chips
show exactly what leaves the editor.

**3. Review my changes (60 s).** Type `/review`. It attaches the git diff and
reports bugs, risks and missing tests with file references.

**4. Agent mode, one real change (2 min).** Switch the toggle to **Agent**. Ask
for something small and verifiable: "Add a retry with exponential backoff to
`fetchX` in `src/...`, then run the unit tests for that file." Watch the
sequence: plan card, `read_file`, `edit_file` with the diff in the tool card,
`run_command` in the ZAI terminal with the output captured, final summary. Then
click **Undo all** on the changes card and show the file is back.

**5. Code action (45 s).** Put the cursor on a red squiggle → lightbulb →
**ZAI: Fix this problem**. It opens the chat with the diagnostic and the
selection already attached.

**6. Terminal command (30 s).** With an error printed in the terminal:
**ZAI: Explain terminal output**.

**7. The rails (30 s).** Open Settings → `zaiAutocomplete`: show the command
denylist, `agent.allowOutsideWorkspace`, the secret patterns, and the
per-feature models. Say the sentence: "It is automatic by default, inside the
workspace, with the catastrophic commands refused whatever the model asks."

**8. Quota (15 s).** Hover the quota chip: five-hour and weekly windows, reset
times, plan level, read from Z.AI with the same key.

## What to say

- Own key, no account, no proxy, no telemetry. The index and the chat history
  stay on the machine.
- VSCodium only, on purpose: no bundled assistant competing for the same
  surface.
- The index is lexical and local: gitignore-aware, symbol-aware chunks, kept
  current by a watcher, ready right after startup from a snapshot.
- Project instructions: `AGENTS.md` and `.zai/rules/*.md` are read into every
  turn; teams can ship rules with the repo.
- Extensible: MCP servers configured in settings become tools; `.zai/prompts`
  become slash commands.

## If something goes wrong live

- **No answer or an error card**: the chat shows the status (401 key, 429
  plan limit). Switch to the saved session and keep talking.
- **Agent loop is slow**: stop it with the Stop button; the partial step stays
  in the transcript. Finish the task in Ask mode.
- **Terminal output not captured**: shell integration has not activated in a
  fresh terminal; the tool says so. Show the ZAI terminal instead.
- **Index chip says indexing**: wait; search still works on the previous
  snapshot.
