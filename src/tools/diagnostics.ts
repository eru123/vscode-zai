import { z } from 'zod';
import { isPathInside } from '../agent/permissions';
import { defineTool } from '../agent/tools';
import type { Tool } from '../agent/tools';
import { displayPath } from './readFs';

type Vscode = typeof import('vscode');

const MAX_DIAGNOSTICS = 200;

/** vscode.DiagnosticSeverity, spelled out so the module needs no runtime import. */
const SEVERITIES = ['Error', 'Warning', 'Information', 'Hint'] as const;

export interface DiagnosticLike {
  /** 0 = error, 1 = warning, 2 = information, 3 = hint. */
  severity: number;
  message: string;
  source?: string;
  range: { start: { line: number; character: number } };
}

/** One entry per file: its absolute path and the problems the languages report for it. */
export type GetDiagnostics = () => Promise<
  readonly (readonly [string, readonly DiagnosticLike[]])[]
>;

export interface DiagnosticsToolDeps {
  getDiagnostics?: GetDiagnostics;
}

const defaultGetDiagnostics: GetDiagnostics = async () => {
  const entries = vscodeApi().languages.getDiagnostics();
  return entries.map(([uri, diagnostics]) => [
    uri.fsPath,
    diagnostics.map((diagnostic) => ({
      severity: diagnostic.severity,
      message: diagnostic.message,
      source: diagnostic.source,
      range: diagnostic.range,
    })),
  ]);
};

function vscodeApi(): Vscode {
  return require('vscode') as Vscode;
}

function severityName(severity: number): string {
  return SEVERITIES[severity] ?? `Severity${severity}`;
}

/** `get_diagnostics`: the problems pane, as text the model can act on. */
export function createDiagnosticsTool(deps: DiagnosticsToolDeps = {}): Tool {
  const getDiagnostics = deps.getDiagnostics ?? defaultGetDiagnostics;
  return defineTool({
    name: 'get_diagnostics',
    description:
      'Returns the errors and warnings the editor reports for workspace files, one per line as ' +
      '"Severity path:line:column message [source]". Use it after an edit to check that the code ' +
      'still type-checks and lints, or at the start of a bug hunt. Pass uris to limit it to certain files.',
    kind: 'read',
    schema: z.object({
      uris: z
        .array(z.string())
        .describe('Only these files, as absolute paths or paths relative to a workspace folder.')
        .optional(),
    }),
    run: async (args, ctx) => {
      const wanted = args.uris?.map((uri) => uri.split('\\').join('/'));
      const rows: { severity: number; path: string; line: number; column: number; text: string }[] = [];
      const files = new Set<string>();
      for (const [path, diagnostics] of await getDiagnostics()) {
        const shown = displayPath(path, ctx.workspaceFolders);
        if (wanted && !wanted.includes(shown) && !wanted.includes(path)) {
          continue;
        }
        if (!wanted && !ctx.workspaceFolders.some((folder) => isPathInside(folder, path))) {
          continue; // the model works on the workspace, not on the whole disk
        }
        for (const diagnostic of diagnostics) {
          files.add(shown);
          const line = diagnostic.range.start.line + 1;
          const column = diagnostic.range.start.character + 1;
          rows.push({
            severity: diagnostic.severity,
            path: shown,
            line,
            column,
            text: `${severityName(diagnostic.severity)} ${shown}:${line}:${column} ${diagnostic.message.trimEnd()}${
              diagnostic.source ? ` [${diagnostic.source}]` : ''
            }`,
          });
        }
      }
      // Errors before warnings, then file order, so the first lines are the ones that matter.
      rows.sort(
        (a, b) =>
          a.severity - b.severity ||
          a.path.localeCompare(b.path) ||
          a.line - b.line ||
          a.column - b.column
      );
      const shown = rows.slice(0, MAX_DIAGNOSTICS);
      const content =
        shown.length === 0
          ? 'No diagnostics.'
          : shown.map((row) => row.text).join('\n');
      return {
        content,
        details: {
          count: shown.length,
          files: [...files],
          truncated: rows.length > MAX_DIAGNOSTICS,
        },
      };
    },
  });
}
