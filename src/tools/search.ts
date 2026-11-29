import { promises as fs } from 'node:fs';
import { z } from 'zod';
import { truncateMiddle } from '../agent/budget';
import { defineTool } from '../agent/tools';
import type { Tool } from '../agent/tools';
import { displayPath } from './readFs';

type Vscode = typeof import('vscode');

const MAX_GREP_RESULTS = 200;
const MAX_GREP_CHARS = 40_000;
const MAX_GLOB_RESULTS = 500;
const DEFAULT_GLOB_RESULTS = 200;
const DEFAULT_GREP_RESULTS = 100;
const BINARY_SNIFF_BYTES = 8192;

/** Everything the model should not have to pay for: dependencies, build output, git data. */
export const DEFAULT_SEARCH_EXCLUDE =
  '{**/node_modules/**,**/.git/**,**/dist/**,**/out/**}';

export interface FileHit {
  path: string;
}

export type FindFiles = (
  pattern: string,
  exclude: string,
  maxResults: number
) => Promise<FileHit[]>;

export interface GrepHit {
  path: string;
  /** 1-based line of the match. */
  line: number;
  /** 1-based column of the match. */
  character: number;
  /** The line the match sits on, without its newline. */
  text: string;
}

export interface GrepQuery {
  pattern: string;
  caseSensitive: boolean;
}

export interface GrepOptions {
  /** A glob limiting which files are searched. */
  include?: string;
  maxResults: number;
}

export type FindTextInFiles = (query: GrepQuery, options: GrepOptions) => Promise<GrepHit[]>;

export interface SearchToolDeps {
  findFiles?: FindFiles;
  findTextInFiles?: FindTextInFiles;
  /** Only the fallback grep reads files itself. */
  readFile?: (path: string) => Promise<Uint8Array>;
}

/** The editor API, loaded on first use so tests that inject adapters never touch it. */
function vscodeApi(): Vscode {
  return require('vscode') as Vscode;
}

const defaultFindFiles: FindFiles = async (pattern, exclude, maxResults) => {
  const uris = await vscodeApi().workspace.findFiles(pattern, exclude, maxResults);
  return uris.map((uri) => ({ path: uri.fsPath }));
};

/** The shape of one result of `workspace.findTextInFiles`, declared locally. */
interface TextSearchResultLike {
  uri: { fsPath: string };
  ranges:
    | { start: { line: number; character: number } }
    | { start: { line: number; character: number } }[];
  preview?: { text?: string };
}

function rangeOf(result: TextSearchResultLike): { start: { line: number; character: number } } {
  return Array.isArray(result.ranges) ? result.ranges[0] : result.ranges;
}

/**
 * Grep without `workspace.findTextInFiles` (proposed in VS Code 1.95): the
 * file list comes from `findFiles`, the matching from a plain RegExp.
 */
async function scanFiles(
  query: GrepQuery,
  options: GrepOptions,
  findFiles: FindFiles,
  readFile: (path: string) => Promise<Uint8Array>
): Promise<GrepHit[]> {
  let matcher: RegExp;
  try {
    matcher = new RegExp(query.pattern, query.caseSensitive ? 'g' : 'gi');
  } catch (err) {
    throw new Error(`Invalid regular expression "${query.pattern}": ${err instanceof Error ? err.message : String(err)}`);
  }
  const files = await findFiles(
    options.include ?? '**/*',
    DEFAULT_SEARCH_EXCLUDE,
    Math.max((options.maxResults || DEFAULT_GREP_RESULTS) * 2, 200)
  );
  const limit = options.maxResults > 0 ? options.maxResults : DEFAULT_GREP_RESULTS;
  const decoder = new TextDecoder();
  const hits: GrepHit[] = [];
  for (const file of files) {
    if (hits.length >= limit) {
      break;
    }
    let bytes: Uint8Array;
    try {
      bytes = await readFile(file.path);
    } catch {
      continue; // unreadable file: skip it
    }
    if (bytes.subarray(0, BINARY_SNIFF_BYTES).includes(0)) {
      continue;
    }
    const lines = decoder.decode(bytes).split(/\r?\n/);
    for (let at = 0; at < lines.length && hits.length < limit; at++) {
      matcher.lastIndex = 0;
      const found = matcher.exec(lines[at]);
      if (found) {
        hits.push({ path: file.path, line: at + 1, character: found.index + 1, text: lines[at] });
      }
    }
  }
  return hits;
}

/**
 * The editor's own text search, when this VS Code has it (proposed in 1.95).
 * Loaded lazily and probed, so a Node test that injects adapters never sees it.
 */
function nativeFindTextInFiles(): FindTextInFiles | undefined {
  let workspace: unknown;
  try {
    workspace = vscodeApi().workspace;
  } catch {
    return undefined;
  }
  const search = (workspace as {
    findTextInFiles?: (
      query: { pattern: string; isCaseSensitive?: boolean },
      options: Record<string, unknown>,
      callback: (result: TextSearchResultLike) => void,
      token?: unknown
    ) => Promise<unknown>;
  }).findTextInFiles;
  if (typeof search !== 'function') {
    return undefined;
  }
  return async (query, options) => {
    const hits: GrepHit[] = [];
    await search(
      { pattern: query.pattern, isCaseSensitive: query.caseSensitive },
      { include: options.include, maxResults: options.maxResults },
      (result) => {
        const range = rangeOf(result);
        hits.push({
          path: result.uri.fsPath,
          line: range.start.line + 1,
          character: range.start.character + 1,
          text: result.preview?.text ?? '',
        });
      }
    );
    return hits;
  };
}

/** Keeps a hit list within both a row and a character budget. */
function cap(text: string, hits: number, maxHits: number, maxChars: number): { content: string; truncated: boolean } {
  const truncated = hits > maxHits || text.length > maxChars;
  return { content: truncateMiddle(text, maxChars), truncated };
}

function compareHits(a: GrepHit, b: GrepHit): number {
  return a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line;
}

/** `glob`: file paths matching a pattern, one per line. */
export function createGlobTool(deps: SearchToolDeps = {}): Tool {
  const findFiles = deps.findFiles ?? defaultFindFiles;
  return defineTool({
    name: 'glob',
    description:
      'Finds files in the workspace whose path matches a glob pattern (for example "src/**/*.ts") ' +
      'and returns them one per line, relative to the workspace. Use it to discover files by name ' +
      'before reading them; dependencies, build output, and .git are excluded.',
    kind: 'read',
    schema: z.object({
      pattern: z.string().describe('Glob to match against file paths, such as "**/*.test.ts".'),
      maxResults: z
        .number()
        .int()
        .positive()
        .max(MAX_GLOB_RESULTS)
        .describe('Most paths to return.')
        .default(DEFAULT_GLOB_RESULTS),
    }),
    run: async (args, ctx) => {
      const max = args.maxResults > 0 ? args.maxResults : DEFAULT_GLOB_RESULTS;
      const hits = await findFiles(args.pattern, DEFAULT_SEARCH_EXCLUDE, max);
      const paths = hits.map((hit) => displayPath(hit.path, ctx.workspaceFolders));
      const content = paths.join('\n');
      return {
        content,
        details: {
          pattern: args.pattern,
          count: paths.length,
          truncated: hits.length >= max,
        },
      };
    },
  });
}

/** `grep`: lines matching a regular expression, as "path:line: text". */
export function createGrepTool(deps: SearchToolDeps = {}): Tool {
  const findFiles = deps.findFiles ?? defaultFindFiles;
  const readFile = deps.readFile ?? ((path: string) => fs.readFile(path));
  return defineTool({
    name: 'grep',
    description:
      'Searches the workspace for a regular expression and returns matching lines as ' +
      '"path:line: text", capped at 200 matches. Use it to find where a symbol is used or a ' +
      'string appears; narrow it with the glob argument when the workspace is large.',
    kind: 'read',
    schema: z.object({
      pattern: z
        .string()
        .describe('Regular expression matched against each line, e.g. "runTurn\\(" or "TODO: .*"'),
      glob: z
        .string()
        .describe('Only search files whose path matches this glob, e.g. "src/**/*.ts".')
        .optional(),
      maxResults: z
        .number()
        .int()
        .positive()
        .max(MAX_GREP_RESULTS)
        .describe('Most matches to return.')
        .default(DEFAULT_GREP_RESULTS),
      caseSensitive: z.boolean().describe('Match case exactly instead of ignoring it.').default(false),
    }),
    run: async (args, ctx) => {
      // Resolved per call, so building the tool never loads the editor module.
      const findTextInFiles: FindTextInFiles =
        deps.findTextInFiles ??
        nativeFindTextInFiles() ??
        ((query, options) => scanFiles(query, options, findFiles, readFile));
      const hits = await findTextInFiles(
        { pattern: args.pattern, caseSensitive: args.caseSensitive },
        {
          include: args.glob,
          maxResults: args.maxResults > 0 ? args.maxResults : DEFAULT_GREP_RESULTS,
        }
      );
      hits.sort(compareHits);
      const lines = hits.map(
        (hit) => `${displayPath(hit.path, ctx.workspaceFolders)}:${hit.line}: ${hit.text.trimEnd()}`
      );
      const { content, truncated } = cap(lines.join('\n'), hits.length, MAX_GREP_RESULTS, MAX_GREP_CHARS);
      return {
        content,
        details: {
          pattern: args.pattern,
          glob: args.glob,
          count: hits.length,
          truncated,
        },
      };
    },
  });
}

/** Both search tools, for a registry that wants them together. */
export function createSearchTools(deps: SearchToolDeps = {}): Tool[] {
  return [createGlobTool(deps), createGrepTool(deps)];
}
