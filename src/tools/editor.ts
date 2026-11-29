import { z } from 'zod';
import { defineTool } from '../agent/tools';
import type { Tool } from '../agent/tools';
import { defaultStat, displayPath, resolveWorkspacePath } from './readFs';

type Vscode = typeof import('vscode');

export interface EditorLike {
  path: string;
  language: string;
  active: boolean;
  /** 1-based line of the cursor. */
  cursorLine: number;
  selection: {
    start: { line: number; character: number };
    end: { line: number; character: number };
  };
}

export type GetOpenFiles = () => Promise<EditorLike[]>;
/** Opens the file in the editor and puts the cursor on `line` (1-based). */
export type ShowFile = (path: string, line?: number) => Promise<void>;

export interface EditorToolDeps {
  getOpenFiles?: GetOpenFiles;
  showFile?: ShowFile;
  stat?: typeof defaultStat;
}

function vscodeApi(): Vscode {
  return require('vscode') as Vscode;
}

const defaultGetOpenFiles: GetOpenFiles = async () => {
  const vscode = vscodeApi();
  const active = vscode.window.activeTextEditor;
  return vscode.window.visibleTextEditors.map((editor) => ({
    path: editor.document.uri.fsPath,
    language: editor.document.languageId,
    active: editor === active,
    cursorLine: editor.selection.active.line + 1,
    selection: {
      start: {
        line: editor.selection.start.line + 1,
        character: editor.selection.start.character + 1,
      },
      end: {
        line: editor.selection.end.line + 1,
        character: editor.selection.end.character + 1,
      },
    },
  }));
};

const defaultShowFile: ShowFile = async (path, line) => {
  const vscode = vscodeApi();
  const document = await vscode.workspace.openTextDocument(vscode.Uri.file(path));
  const editor = await vscode.window.showTextDocument(document, {
    preview: false,
    viewColumn: vscode.window.activeTextEditor?.viewColumn,
  });
  const at = Math.max(0, Math.min((line ?? 1) - 1, Math.max(document.lineCount - 1, 0)));
  const position = new vscode.Position(at, 0);
  editor.selection = new vscode.Selection(position, position);
  editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenter);
};

/** `get_open_files`: what the person is looking at, with cursors and selections. */
export function createGetOpenFilesTool(deps: EditorToolDeps = {}): Tool {
  const getOpenFiles = deps.getOpenFiles ?? defaultGetOpenFiles;
  return defineTool({
    name: 'get_open_files',
    description:
      'Lists the files open in the editor, one per line, with language, cursor line, and selection. ' +
      'A leading "*" marks the active editor. Use it to see what the person is working on before ' +
      'answering a question about "this file".',
    kind: 'read',
    schema: z.object({}),
    run: async (_args, ctx) => {
      const editors = await getOpenFiles();
      const content =
        editors.length === 0
          ? 'No editors are open.'
          : editors
              .map((editor) => {
                const selection = `${editor.selection.start.line}:${editor.selection.start.character}-${editor.selection.end.line}:${editor.selection.end.character}`;
                return `${editor.active ? '*' : ' '} ${displayPath(editor.path, ctx.workspaceFolders)} [${
                  editor.language
                }] cursor ${editor.cursorLine} selection ${selection}`;
              })
              .join('\n');
      return {
        content,
        details: {
          count: editors.length,
          files: editors.map((editor) => ({
            path: displayPath(editor.path, ctx.workspaceFolders),
            language: editor.language,
            active: editor.active,
            cursorLine: editor.cursorLine,
          })),
        },
      };
    },
  });
}

/** `open_file`: puts a file in front of the person, at a line. */
export function createOpenFileTool(deps: EditorToolDeps = {}): Tool {
  const showFile = deps.showFile ?? defaultShowFile;
  const stat = deps.stat ?? defaultStat;
  return defineTool({
    name: 'open_file',
    description:
      'Opens a file in the editor and scrolls to a line, so the person can look at the code being ' +
      'discussed. It changes nothing on disk. Use it when pointing at a definition or an error.',
    kind: 'read',
    schema: z.object({
      path: z
        .string()
        .describe('File to open. Relative paths are resolved against each workspace folder in order.'),
      line: z.number().int().positive().describe('Line to reveal, 1-based.').optional(),
    }),
    run: async (args, ctx) => {
      const resolved = await resolveWorkspacePath(args.path, ctx.workspaceFolders, stat);
      if (!resolved) {
        throw new Error(`File not found: ${args.path}`);
      }
      await showFile(resolved, args.line);
      return {
        content: `Opened ${displayPath(resolved, ctx.workspaceFolders)}${args.line ? ` at line ${args.line}` : ''}.`,
        details: { path: displayPath(resolved, ctx.workspaceFolders), line: args.line },
      };
    },
  });
}

/** Both editor tools, for a registry that wants them together. */
export function createEditorTools(deps: EditorToolDeps = {}): Tool[] {
  return [createGetOpenFilesTool(deps), createOpenFileTool(deps)];
}
