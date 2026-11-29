import * as nodePath from 'node:path';
import { z } from 'zod';
import { truncateMiddle } from '../agent/budget';
import { defineTool } from '../agent/tools';
import type { Tool } from '../agent/tools';
import type { GitApi, Repository } from '../scm/gitScm';

const MAX_DIFF_CHARS = 60_000;
const MAX_STATUS_ENTRIES = 200;

type GitScm = typeof import('../scm/gitScm');

export interface GitToolDeps {
  getGitApi?: () => Promise<GitApi | undefined>;
  pickRepository?: (git: GitApi) => Repository | undefined;
}

/** One file path plus the letter the git CLI would print for it. */
export interface ChangeEntry {
  path: string;
  status: number;
}

function vscodeGitScm(): GitScm {
  // Loaded lazily so the module (and its vscode import) is never seen by a test.
  return require('../scm/gitScm') as GitScm;
}

const defaultGetGitApi = (): Promise<GitApi | undefined> => vscodeGitScm().getGitApi();
const defaultPickRepository = (git: GitApi): Repository | undefined =>
  vscodeGitScm().pickRepository(git);

/** The letter git prints for the statuses the extension exposes, by its Status enum. */
const STATUS_LETTERS: Record<number, string> = {
  0: 'M', // INDEX_MODIFIED
  1: 'A', // INDEX_ADDED
  2: 'D', // INDEX_DELETED
  3: 'R', // INDEX_RENAMED
  4: 'C', // INDEX_COPIED
  5: 'T', // INDEX_TYPECHANGE
  7: 'D', // DELETED
  8: 'M', // MODIFIED
  9: 'A', // ADDED
  10: 'R', // RENAMED
  12: '?', // UNTRACKED
  14: 'A', // INTENT_TO_ADD
  17: 'U', // ADDED_BY_US and the rest of the conflicts
  18: 'U',
  19: 'U',
  20: 'U',
  21: 'U',
};

/** A change list the extension types loosely, read defensively. */
function changesOf(list: readonly unknown[]): ChangeEntry[] {
  const out: ChangeEntry[] = [];
  for (const change of list) {
    const record = change as { uri?: { fsPath?: string }; status?: number };
    const path = record.uri?.fsPath;
    if (typeof path === 'string') {
      out.push({ path, status: typeof record.status === 'number' ? record.status : 8 });
    }
  }
  return out;
}

function relativeTo(root: string, path: string): string {
  const prefix = root.endsWith('/') ? root : `${root}/`;
  const normalized = path.split('\\').join('/');
  if (normalized.startsWith(prefix)) {
    return normalized.slice(prefix.length);
  }
  return normalized.split('/').pop() ?? normalized;
}

function section(title: string, entries: readonly ChangeEntry[], root: string): string {
  if (entries.length === 0) {
    return '';
  }
  const lines = entries
    .slice(0, MAX_STATUS_ENTRIES)
    .map((entry) => `  ${STATUS_LETTERS[entry.status] ?? 'M'} ${relativeTo(root, entry.path)}`);
  const more = entries.length > MAX_STATUS_ENTRIES ? `\n  ... ${entries.length - MAX_STATUS_ENTRIES} more` : '';
  return `${title} (${entries.length}):\n${lines.join('\n')}${more}\n`;
}

async function repository(deps: GitToolDeps): Promise<{ repo: Repository; git: GitApi } | undefined> {
  const git = await (deps.getGitApi ?? defaultGetGitApi)();
  if (!git || git.repositories.length === 0) {
    return undefined;
  }
  const repo = (deps.pickRepository ?? defaultPickRepository)(git);
  return repo ? { repo, git } : undefined;
}

/**
 * Keeps only the hunks of a unified diff that belong to one file, so the
 * model can ask for "just my change".
 */
function filterDiff(diff: string, path: string): string {
  const rel = path.split('\\').join('/');
  const sections: string[] = [];
  let current: string[] = [];
  let started = false;
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) {
      if (started && current.join('\n').includes(rel)) {
        sections.push(current.join('\n'));
      }
      current = [line];
      started = true;
    } else if (started) {
      current.push(line);
    }
  }
  if (started && current.join('\n').includes(rel)) {
    sections.push(current.join('\n'));
  }
  return sections.join('\n');
}

/** `git_status`: what changed, in one compact listing. */
export function createGitStatusTool(deps: GitToolDeps = {}): Tool {
  return defineTool({
    name: 'git_status',
    description:
      'Returns the working tree state of the active repository: staged, changed, and untracked ' +
      'files with git status letters, relative to the repository root. Use it before proposing a ' +
      'commit or before changing files the person already touched.',
    kind: 'read',
    schema: z.object({}),
    run: async (_args, _ctx) => {
      const found = await repository(deps);
      if (!found) {
        throw new Error('No git repository is open in this workspace.');
      }
      const root = found.repo.rootUri.fsPath;
      const staged = changesOf(found.repo.state.indexChanges);
      const changed = changesOf(found.repo.state.workingTreeChanges);
      const untracked = found.repo.state.untrackedChanges.map((change) => ({
        path: change.uri.fsPath,
        status: 12,
      }));
      const name = root.split(/[\\/]/).pop() ?? root;
      const header = `${name}: ${staged.length} staged, ${changed.length} changed, ${untracked.length} untracked`;
      const body = [
        section('Staged', staged, root),
        section('Changed', changed, root),
        section('Untracked', untracked, root),
      ]
        .filter(Boolean)
        .join('');
      return {
        content: body.length > 0 ? `${header}\n${body}` : `${header}\nnothing to commit, working tree clean`,
        details: {
          repository: name,
          staged: staged.length,
          changed: changed.length,
          untracked: untracked.length,
        },
      };
    },
  });
}

/** `git_diff`: the unified diff of the working tree or the index, optionally one file. */
export function createGitDiffTool(deps: GitToolDeps = {}): Tool {
  return defineTool({
    name: 'git_diff',
    description:
      'Returns a unified diff of the active repository: staged changes when "staged" is true, ' +
      'working tree changes otherwise. Pass a path to see only that file. Untracked files are not ' +
      'part of a diff; see git_status for them.',
    kind: 'read',
    schema: z.object({
      path: z
        .string()
        .describe('Only this file, relative to the repository root (or absolute).')
        .optional(),
      staged: z
        .boolean()
        .describe('Diff the index (staged changes) instead of the working tree.')
        .default(false),
    }),
    run: async (args, _ctx) => {
      const found = await repository(deps);
      if (!found) {
        throw new Error('No git repository is open in this workspace.');
      }
      const root = found.repo.rootUri.fsPath;
      const raw = await found.repo.diff(args.staged);
      // A path the model wrote relative to the repo stays as it is; an absolute
      // one is made relative so it matches the diff's own headers.
      const target = args.path
        ? nodePath.isAbsolute(args.path)
          ? relativeTo(root, args.path)
          : args.path
        : undefined;
      const selected = target ? filterDiff(raw, target) : raw;
      const trimmed = selected.trim();
      if (!trimmed) {
        return {
          content: args.path
            ? `No ${args.staged ? 'staged ' : ''}diff for ${args.path}.`
            : `No ${args.staged ? 'staged ' : ''}changes in ${root.split(/[\\/]/).pop() ?? root}.`,
          details: { repository: root.split(/[\\/]/).pop() ?? root, staged: args.staged, path: args.path },
        };
      }
      return {
        content: truncateMiddle(trimmed, MAX_DIFF_CHARS),
        details: {
          repository: root.split(/[\\/]/).pop() ?? root,
          staged: args.staged,
          path: args.path,
          truncated: trimmed.length > MAX_DIFF_CHARS,
        },
      };
    },
  });
}

/** Both git tools, for a registry that wants them together. */
export function createGitTools(deps: GitToolDeps = {}): Tool[] {
  return [createGitStatusTool(deps), createGitDiffTool(deps)];
}
