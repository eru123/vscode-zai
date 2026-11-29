import { z } from 'zod';
import { defineTool } from '../agent/tools';
import type { Tool } from '../agent/tools';
import { defaultStat, displayPath, resolveWorkspacePath } from './readFs';

type Vscode = typeof import('vscode');

const MAX_SYMBOLS = 300;

/** vscode.SymbolKind, by number, so the module needs no runtime import. */
export const SYMBOL_KINDS = [
  'File',
  'Module',
  'Namespace',
  'Package',
  'Class',
  'Method',
  'Property',
  'Field',
  'Constructor',
  'Enum',
  'Interface',
  'Function',
  'Variable',
  'Constant',
  'String',
  'Number',
  'Boolean',
  'Array',
  'Object',
  'Key',
  'Null',
  'EnumMember',
  'Struct',
  'Event',
  'Operator',
  'TypeParameter',
] as const;

/** A node of the symbol tree, in the shape both DocumentSymbol and SymbolInformation map onto. */
export interface SymbolLike {
  name: string;
  kind: number;
  detail?: string;
  range: { start: { line: number }; end: { line: number } };
  children?: SymbolLike[];
}

export type ProvideSymbols = (path: string) => Promise<SymbolLike[]>;

export interface SymbolsToolDeps {
  provideSymbols?: ProvideSymbols;
  stat?: typeof defaultStat;
}

function vscodeApi(): Vscode {
  return require('vscode') as Vscode;
}

/** Whatever the document symbol provider returned, as SymbolLike. */
function toSymbols(value: unknown): SymbolLike[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const out: SymbolLike[] = [];
  for (const item of value as Record<string, unknown>[]) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const range = (item.range as SymbolLike['range'] | undefined) ??
      ((item.location as { range?: SymbolLike['range'] } | undefined)?.range);
    if (!range || typeof item.name !== 'string') {
      continue;
    }
    out.push({
      name: item.name,
      kind: typeof item.kind === 'number' ? item.kind : 0,
      detail: typeof item.detail === 'string' ? item.detail : undefined,
      range,
      children: toSymbols(item.children),
    });
  }
  return out;
}

const defaultProvideSymbols: ProvideSymbols = async (path) => {
  const vscode = vscodeApi();
  const symbols = await vscode.commands.executeCommand(
    'vscode.executeDocumentSymbolProvider',
    vscode.Uri.file(path)
  );
  return toSymbols(symbols);
};

function flatten(
  symbols: readonly SymbolLike[],
  depth: number,
  out: string[]
): void {
  for (const symbol of symbols) {
    if (out.length >= MAX_SYMBOLS) {
      return;
    }
    const kind = SYMBOL_KINDS[symbol.kind] ?? `Symbol${symbol.kind}`;
    const range = `${symbol.range.start.line + 1}-${symbol.range.end.line + 1}`;
    const indent = '  '.repeat(depth);
    out.push(`${indent}${kind} ${symbol.name} ${range}${symbol.detail ? ` — ${symbol.detail}` : ''}`);
    if (symbol.children && symbol.children.length > 0) {
      flatten(symbol.children, depth + 1, out);
    }
  }
}

/** `get_symbols`: the outline of one file, so the model can navigate without reading it all. */
export function createSymbolsTool(deps: SymbolsToolDeps = {}): Tool {
  const provideSymbols = deps.provideSymbols ?? defaultProvideSymbols;
  const stat = deps.stat ?? defaultStat;
  return defineTool({
    name: 'get_symbols',
    description:
      'Returns the symbol outline of one source file — functions, classes, methods, variables — ' +
      'as "Kind name line-range" lines, children indented under their parent. Use it to find where ' +
      'something is defined in a large file before reading just those lines.',
    kind: 'read',
    schema: z.object({
      path: z
        .string()
        .describe('File to outline. Relative paths are resolved against each workspace folder in order.'),
    }),
    run: async (args, ctx) => {
      const resolved = await resolveWorkspacePath(args.path, ctx.workspaceFolders, stat);
      const target = resolved ?? args.path;
      const symbols = await provideSymbols(target);
      const lines: string[] = [];
      flatten(symbols, 0, lines);
      return {
        content:
          lines.length > 0
            ? lines.join('\n')
            : `No symbols found in ${displayPath(target, ctx.workspaceFolders)}.`,
        details: {
          path: displayPath(target, ctx.workspaceFolders),
          count: lines.length,
          truncated: lines.length >= MAX_SYMBOLS,
        },
      };
    },
  });
}
