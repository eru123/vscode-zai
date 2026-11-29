import * as vscode from 'vscode';
import type { ChatLaunch } from '../edit/inlineEdit';
import type { AttachmentRef } from '../chat/types';

export const TERMINAL_COMMANDS = {
  explain: 'zai.terminal.explain',
  fix: 'zai.terminal.fix',
} as const;

/**
 * The text selected in the terminal. `Terminal.selection` is not part of the
 * stable 1.95 API, so this reads it the untyped way and returns undefined
 * where the running VS Code does not have it.
 */
export function readTerminalSelection(terminal: vscode.Terminal | undefined): string | undefined {
  const selection = (terminal as { selection?: unknown } | undefined)?.selection;
  return typeof selection === 'string' && selection.trim() !== '' ? selection : undefined;
}

/** The selected terminal output, else whatever the user pastes into the input box. */
export async function collectTerminalOutput(): Promise<string | undefined> {
  const selected = readTerminalSelection(vscode.window.activeTerminal);
  if (selected !== undefined) {
    return selected;
  }
  return vscode.window.showInputBox({
    prompt: 'Paste the terminal output to send to ZAI',
    placeHolder: 'On newer VS Code builds, selecting the output in the terminal sends it directly',
    ignoreFocusOut: true,
  });
}

export function explainTerminalText(): string {
  return 'Explain this terminal output: what happened, whether it indicates a problem, and what to do next.';
}

export function fixTerminalText(): string {
  return 'This terminal output shows a problem. Work out the cause, fix it in the workspace, and explain what you changed.';
}

function attachment(content: string): AttachmentRef {
  return { kind: 'selection', label: 'Terminal output', content };
}

/** "ZAI: Explain terminal output" and "ZAI: Fix terminal output", for the command palette or a keybinding. */
export function registerTerminalCommands(launch: ChatLaunch): vscode.Disposable[] {
  const explain = vscode.commands.registerCommand(TERMINAL_COMMANDS.explain, async () => {
    const output = await collectTerminalOutput();
    if (!output?.trim()) {
      return;
    }
    launch.open({ text: explainTerminalText(), mode: 'agent', attachments: [attachment(output)] });
  });

  const fix = vscode.commands.registerCommand(TERMINAL_COMMANDS.fix, async () => {
    const output = await collectTerminalOutput();
    if (!output?.trim()) {
      return;
    }
    launch.open({ text: fixTerminalText(), mode: 'agent', attachments: [attachment(output)] });
  });

  return [explain, fix];
}
