import { z } from 'zod';
import { defineTool, type Tool, type ToolResult } from '../agent/tools';
import { vscodeApi } from '../edit/review';
import type { GitApi, Repository } from '../scm/gitScm';

/** What the commit tool needs from the host; tests inject fakes. */
export interface GitDeps {
  getGitApi(): Promise<GitApi | undefined>;
  pickRepository(git: GitApi): Repository | undefined;
  /** Stages every change of the repository the command acts on. */
  stageAll(): Promise<void>;
  /** Commits with the message already in the repository's input box; false means nothing was committed. */
  commit(message: string): Promise<unknown>;
}

function defaultGitDeps(): GitDeps {
  // gitScm imports vscode at its top level, so it loads here, on first use only.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const scm = require('../scm/gitScm') as typeof import('../scm/gitScm');
  return {
    getGitApi: () => scm.getGitApi(),
    pickRepository: (git) => scm.pickRepository(git),
    stageAll: async () => {
      await vscodeApi().commands.executeCommand('git.stageAll');
    },
    commit: async () => {
      // The built-in commit command takes its message from the SCM input box.
      return vscodeApi().commands.executeCommand('git.commit');
    },
  };
}

/** The first line of a commit message. */
export function commitSubject(message: string): string {
  return (message.split('\n')[0] ?? '').trim();
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function errorResult(message: string, extra: Record<string, unknown> = {}): ToolResult {
  return { content: message, details: { error: message, ...extra } };
}

export function createGitTools(overrides: Partial<GitDeps> = {}): Tool[] {
  let defaults: GitDeps | undefined;
  const deps = (): GitDeps => {
    defaults ??= defaultGitDeps();
    return {
      getGitApi: overrides.getGitApi ?? defaults.getGitApi,
      pickRepository: overrides.pickRepository ?? defaults.pickRepository,
      stageAll: overrides.stageAll ?? defaults.stageAll,
      commit: overrides.commit ?? defaults.commit,
    };
  };

  const commit = defineTool({
    name: 'git_commit',
    description:
      'Commits the staged changes of the current git repository with the given message. With stage "all", ' +
      'every change is staged first. Write the message as a conventional commit: a short subject line, ' +
      'optionally a blank line and a body.',
    kind: 'write',
    schema: z.object({
      message: z
        .string()
        .min(1)
        .describe('The commit message: a subject line, optionally followed by a blank line and a body.'),
      stage: z
        .enum(['none', 'all'])
        .optional()
        .describe('"all" stages every change before committing; "none", the default, commits only what is staged.'),
    }),
    run: async (args, ctx): Promise<ToolResult> => {
      if (!ctx.trusted) {
        return errorResult(
          'This workspace is restricted, so the agent cannot commit. Trust the workspace to enable it.'
        );
      }
      const d = deps();
      const git = await d.getGitApi();
      if (!git) {
        return errorResult('The git extension is not available.');
      }
      const repo = d.pickRepository(git);
      if (!repo) {
        return errorResult('No git repository is open in this workspace.');
      }
      const root = repo.rootUri.fsPath;
      try {
        if (args.stage === 'all') {
          await d.stageAll();
        }
        repo.inputBox.value = args.message;
        const committed = await d.commit(args.message);
        if (committed === false) {
          return errorResult(
            `VS Code did not create the commit in ${root}: nothing to commit, or the repository was busy.`
          );
        }
        return {
          content: `Committed: ${commitSubject(args.message)}`,
          details: { repo: root, message: args.message, staged: args.stage ?? 'none' },
        };
      } catch (err) {
        return errorResult(`Commit failed in ${root}: ${messageOf(err)}`);
      }
    },
  });

  return [commit];
}
