import * as vscode from 'vscode';
import type { ChatLaunch } from '../edit/inlineEdit';
import {
  fixRequest,
  startAddTests,
  startEditSelection,
  startExplainSelection,
} from '../edit/inlineEdit';

/** The commands the code actions run; they need no menu entries of their own. */
export const CODE_ACTION_COMMANDS = {
  fix: 'zai.codeAction.fix',
  explain: 'zai.codeAction.explain',
  edit: 'zai.codeAction.edit',
  tests: 'zai.codeAction.tests',
} as const;

/** Most problems shown at once, so a broken file does not flood the menu. */
const MAX_FIX_ACTIONS = 3;

/** The editor showing this document: the active one if it matches, else any visible one. */
function editorFor(uri: vscode.Uri): vscode.TextEditor | undefined {
  const active = vscode.window.activeTextEditor;
  if (active && active.document.uri.toString() === uri.toString()) {
    return active;
  }
  return vscode.window.visibleTextEditors.find((editor) => editor.document.uri.toString() === uri.toString());
}

/** Problems at the range: errors and warnings only, hints are not worth a chat. */
export function problemsAt(
  diagnostics: readonly vscode.Diagnostic[],
  range: vscode.Range
): vscode.Diagnostic[] {
  return diagnostics.filter(
    (diagnostic) =>
      (diagnostic.severity === vscode.DiagnosticSeverity.Error ||
        diagnostic.severity === vscode.DiagnosticSeverity.Warning) &&
      range.intersection(diagnostic.range) !== undefined
  );
}

/** Whether the editor asked for this kind of action, so each menu shows only what fits it. */
function kindWanted(only: vscode.CodeActionKind | undefined, kind: vscode.CodeActionKind): boolean {
  if (only === undefined) {
    return true;
  }
  return only.contains(kind) || kind.contains(only);
}

function command(
  title: string,
  kind: vscode.CodeActionKind,
  commandId: string,
  args: unknown[] = []
): vscode.CodeAction {
  const action = new vscode.CodeAction(title, kind);
  action.command = { command: commandId, title, arguments: args };
  return action;
}

/**
 * "ZAI: ..." code actions for files: a quick fix for each problem at the range,
 * and explain, edit, and add-tests for the selection.
 */
export function registerCodeActions(launch: ChatLaunch): vscode.Disposable {
  const fix = vscode.commands.registerCommand(
    CODE_ACTION_COMMANDS.fix,
    async (uri?: unknown, range?: unknown, message?: unknown, source?: unknown, code?: unknown) => {
      if (!(uri instanceof vscode.Uri) || !(range instanceof vscode.Range) || typeof message !== 'string') {
        return;
      }
      launch.open({
        ...fixRequest(editorFor(uri), {
          range,
          message,
          source: typeof source === 'string' ? source : undefined,
          code: typeof code === 'string' || typeof code === 'number' ? code : undefined,
          severity: vscode.DiagnosticSeverity.Error,
        }),
        mode: 'agent',
      });
    }
  );

  const explain = vscode.commands.registerCommand(CODE_ACTION_COMMANDS.explain, () =>
    startExplainSelection(launch)
  );

  const edit = vscode.commands.registerCommand(CODE_ACTION_COMMANDS.edit, async () => {
    const instruction = await vscode.window.showInputBox({
      prompt: 'Describe the change to make to the selection',
      placeHolder: 'e.g. rename fetchUser to loadAccount and update the callers',
      ignoreFocusOut: true,
    });
    if (instruction?.trim()) {
      startEditSelection(launch, instruction);
    }
  });

  const tests = vscode.commands.registerCommand(CODE_ACTION_COMMANDS.tests, () => startAddTests(launch));

  const provider = vscode.languages.registerCodeActionsProvider(
    { scheme: 'file' },
    {
      provideCodeActions(document, range, context) {
        // A bare cursor counts as its whole line, so a problem on that line gets a fix.
        const scope = range.isEmpty ? document.lineAt(range.start.line).range : range;
        const actions: vscode.CodeAction[] = [];
        if (kindWanted(context.only, vscode.CodeActionKind.QuickFix)) {
          for (const diagnostic of problemsAt(context.diagnostics, scope).slice(0, MAX_FIX_ACTIONS)) {
            const action = command('ZAI: Fix this problem', vscode.CodeActionKind.QuickFix, CODE_ACTION_COMMANDS.fix, [
              document.uri,
              diagnostic.range,
              diagnostic.message,
              diagnostic.source,
              diagnostic.code,
            ]);
            action.diagnostics = [diagnostic];
            actions.push(action);
          }
        }
        if (kindWanted(context.only, vscode.CodeActionKind.Refactor)) {
          actions.push(
            command('ZAI: Explain selection', vscode.CodeActionKind.Refactor, CODE_ACTION_COMMANDS.explain),
            command('ZAI: Edit with instructions', vscode.CodeActionKind.Refactor, CODE_ACTION_COMMANDS.edit),
            command('ZAI: Add tests for selection', vscode.CodeActionKind.Refactor, CODE_ACTION_COMMANDS.tests)
          );
        }
        return actions;
      },
    },
    {
      providedCodeActionKinds: [vscode.CodeActionKind.QuickFix, vscode.CodeActionKind.Refactor],
    }
  );

  return vscode.Disposable.from(fix, explain, edit, tests, provider);
}
