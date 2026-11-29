import { promises as fs } from 'node:fs';
import * as nodePath from 'node:path';
import { z } from 'zod';
import { truncateMiddle } from '../agent/budget';
import { isPathInside, secretPatternOf } from '../agent/permissions';
import { defineTool } from '../agent/tools';
import type { Tool } from '../agent/tools';

/** Enough of a file to read it; a whole file at most, lines first. */
const MAX_LINES = 2000;
const MAX_CHARS = 60_000;
const MAX_ENTRIES = 500;
const BINARY_SNIFF_BYTES = 8192;
const SECRET_MESSAGE = 'This file looks like a secret; it is never read.';

export interface FileStat {
  isFile: boolean;
  isDirectory: boolean;
}

export type ReadFile = (path: string) => Promise<Uint8Array>;
/** Resolves to nothing when the path does not exist, so callers can probe. */
export type StatFile = (path: string) => Promise<FileStat | undefined>;

export interface ReadFileToolDeps {
  readFile?: ReadFile;
  stat?: StatFile;
}

export interface DirEntry {
  name: string;
  kind: 'dir' | 'file' | 'other';
}

export type ReadDir = (path: string) => Promise<DirEntry[]>;

export interface ListDirToolDeps {
  readdir?: ReadDir;
  stat?: StatFile;
}

const decoder = new TextDecoder();

async function defaultReadFile(path: string): Promise<Uint8Array> {
  return fs.readFile(path);
}

export const defaultStat: StatFile = async (path) => {
  try {
    const info = await fs.stat(path);
    return { isFile: info.isFile(), isDirectory: info.isDirectory() };
  } catch {
    return undefined;
  }
};

const defaultReaddir: ReadDir = async (path) => {
  const entries = await fs.readdir(path, { withFileTypes: true });
  return entries.map((entry) => ({
    name: entry.name,
    kind: entry.isDirectory() ? 'dir' : entry.isFile() ? 'file' : 'other',
  }));
};

/**
 * The absolute path the model meant: itself when absolute, otherwise the
 * first workspace folder that holds it.
 */
export async function resolveWorkspacePath(
  path: string,
  workspaceFolders: readonly string[],
  stat: StatFile
): Promise<string | undefined> {
  if (nodePath.isAbsolute(path)) {
    const normalized = nodePath.normalize(path);
    return (await stat(normalized)) ? normalized : undefined;
  }
  for (const folder of workspaceFolders) {
    const candidate = nodePath.join(folder, path);
    if (await stat(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

/** A path the model can use again: relative to the workspace when it is inside one. */
export function displayPath(path: string, workspaceFolders: readonly string[]): string {
  for (const folder of workspaceFolders) {
    if (isPathInside(folder, path)) {
      const relative = nodePath.relative(folder, path);
      // The folder itself has no relative path; its name is the friendliest thing to show.
      return relative === '' ? nodePath.basename(path) || path : relative.split(nodePath.sep).join('/');
    }
  }
  return path.split(nodePath.sep).join('/');
}

/** A NUL byte in the first 8 KB is the oldest binary test there is. */
function looksBinary(bytes: Uint8Array): boolean {
  return bytes.subarray(0, BINARY_SNIFF_BYTES).includes(0);
}

function splitLines(text: string): string[] {
  const lines = text.split(/\r?\n/);
  if (lines.length > 1 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
}

/** `read_file`: a slice of one text file, with line numbers, for the model to quote. */
export function createReadFileTool(deps: ReadFileToolDeps = {}): Tool {
  const readFile = deps.readFile ?? defaultReadFile;
  const stat = deps.stat ?? defaultStat;
  return defineTool({
    name: 'read_file',
    description:
      'Reads a text file from the workspace and returns its lines prefixed with their line numbers ' +
      '("N: text"). Use it before editing a file, to quote exact code, or to check a config value. ' +
      'Pass startLine/endLine to read a slice of a long file; the whole file is capped at 2000 lines. ' +
      'Binary files and files that look like secrets (.env, keys, credentials) are refused.',
    kind: 'read',
    schema: z.object({
      path: z
        .string()
        .describe('File to read. Relative paths are resolved against each workspace folder in order.'),
      startLine: z.number().int().positive().describe('First line to return, 1-based.').optional(),
      endLine: z.number().int().positive().describe('Last line to return, 1-based and inclusive.').optional(),
    }),
    run: async (args, ctx) => {
      if (secretPatternOf(args.path, ctx.policy.secretPatterns)) {
        throw new Error(SECRET_MESSAGE);
      }
      const resolved = await resolveWorkspacePath(args.path, ctx.workspaceFolders, stat);
      if (!resolved) {
        throw new Error(`File not found: ${args.path}`);
      }
      if (secretPatternOf(resolved, ctx.policy.secretPatterns)) {
        throw new Error(SECRET_MESSAGE);
      }
      const bytes = await readFile(resolved);
      if (looksBinary(bytes)) {
        throw new Error(`"${displayPath(resolved, ctx.workspaceFolders)}" is a binary file; only text files can be read.`);
      }
      const lines = splitLines(decoder.decode(bytes));
      const total = lines.length;
      if (args.startLine && args.startLine > total) {
        throw new Error(`Line ${args.startLine} is past the end of the file (${total} lines).`);
      }
      const first = args.startLine ?? 1;
      // The line cap is ours, not the caller's: only then is the read "truncated".
      const requestedEnd = args.endLine ?? Number.MAX_SAFE_INTEGER;
      const last = Math.min(requestedEnd, first + MAX_LINES - 1, total);
      const cut = last < Math.min(requestedEnd, total);
      const shown: string[] = [];
      for (let line = first; line <= last; line++) {
        shown.push(`${line}: ${lines[line - 1]}`);
      }
      let content = shown.join('\n');
      if (cut) {
        const hidden = total - last;
        content += `\n... [${hidden} more line${hidden === 1 ? '' : 's'} not shown] ...`;
      }
      const truncated = cut || content.length > MAX_CHARS;
      content = truncateMiddle(content, MAX_CHARS);
      return {
        content,
        details: {
          path: displayPath(resolved, ctx.workspaceFolders),
          lines: [first, last],
          truncated,
        },
      };
    },
  });
}

/** `list_dir`: one level of a directory tree, directories first, for orientation. */
export function createListDirTool(deps: ListDirToolDeps = {}): Tool {
  const readdir = deps.readdir ?? defaultReaddir;
  const stat = deps.stat ?? defaultStat;

  const walk = async (
    dir: string,
    depth: number,
    root: string,
    out: { path: string; kind: string }[]
  ): Promise<void> => {
    if (out.length >= MAX_ENTRIES) {
      return;
    }
    let entries: DirEntry[];
    try {
      entries = await readdir(dir);
    } catch {
      return; // an unreadable directory is skipped, not fatal
    }
    entries.sort((a, b) => {
      if (a.kind !== b.kind) {
        return a.kind === 'dir' ? -1 : b.kind === 'dir' ? 1 : 0;
      }
      return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
    });
    for (const entry of entries) {
      if (out.length >= MAX_ENTRIES) {
        return;
      }
      // The git database is noise: never listed, never descended into.
      if (entry.name === '.git') {
        continue;
      }
      const absolute = nodePath.join(dir, entry.name);
      const relative = nodePath.relative(root, absolute).split(nodePath.sep).join('/');
      out.push({ path: relative, kind: entry.kind === 'dir' ? 'dir' : entry.kind === 'file' ? 'file' : 'other' });
      if (entry.kind === 'dir' && depth > 1) {
        await walk(absolute, depth - 1, root, out);
      }
    }
  };

  return defineTool({
    name: 'list_dir',
    description:
      'Lists the entries of a directory in the workspace, directories first, one per line as ' +
      '"<type> <path>". Use it to see what a project holds before reading or searching. ' +
      'Depth greater than one also lists subdirectories. The contents of .git are never listed.',
    kind: 'read',
    schema: z.object({
      path: z
        .string()
        .describe('Directory to list. Relative paths are resolved against each workspace folder; empty means the first workspace folder.')
        .optional(),
      depth: z.number().int().min(1).max(10).describe('How many levels to descend. 1 lists only direct children.').default(1),
    }),
    run: async (args, ctx) => {
      let root: string | undefined;
      if (args.path) {
        root = await resolveWorkspacePath(args.path, ctx.workspaceFolders, stat);
      } else {
        root = ctx.workspaceFolders[0];
      }
      if (!root) {
        throw new Error(
          args.path ? `Directory not found: ${args.path}` : 'No workspace folder is open.'
        );
      }
      const entries: { path: string; kind: string }[] = [];
      await walk(root, args.depth, root, entries);
      const content = entries.map((entry) => `${entry.kind.padEnd(4)} ${entry.path}`).join('\n');
      return {
        content,
        details: {
          path: displayPath(root, ctx.workspaceFolders),
          entries: entries.length,
          truncated: entries.length >= MAX_ENTRIES,
        },
      };
    },
  });
}

/** Both file-system readers, for a registry that wants them together. */
export function createReadFsTools(deps: ReadFileToolDeps & ListDirToolDeps = {}): Tool[] {
  return [createReadFileTool(deps), createListDirTool(deps)];
}
