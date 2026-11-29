import * as nodePath from 'node:path';
import { z } from 'zod';
import { truncateMiddle } from '../agent/budget';
import { secretPatternOf, writePathVerdict } from '../agent/permissions';
import { defineTool, type Tool, type ToolContext, type ToolResult } from '../agent/tools';
import { EditError, applyExactEdits, countLines, type ExactEdit } from '../edit/diff';
import {
  applyFileEdits,
  detailsFor,
  vscodeApi,
  vscodeApplyDeps,
  type ApplyAdapter,
  type ApplyResult,
  type FileEdit,
} from '../edit/review';

/** What the write tools need from the host; every piece has a VS Code default. */
export interface WriteDeps {
  /** The absolute path for the model's path: relative to the first workspace folder unless absolute. */
  resolvePath(path: string, ctx: ToolContext): string;
  adapter: ApplyAdapter;
  applyEdits(edits: readonly FileEdit[]): Promise<ApplyResult>;
}

/** Longest diff put in a tool result; the UI shows the start and the end. */
const DIFF_CAP = 12_000;

// ignoreBOM keeps a byte-order mark in the text, so a rewrite puts it back.
const decoder = new TextDecoder('utf-8', { ignoreBOM: true });

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** An error result: `details.error` is set on every result the model should treat as a failure. */
function errorResult(message: string, extra: Record<string, unknown> = {}): ToolResult {
  return { content: message, details: { error: message, ...extra } };
}

function defaultResolvePath(path: string, ctx: ToolContext): string {
  if (nodePath.isAbsolute(path)) {
    return nodePath.normalize(path);
  }
  const base = ctx.workspaceFolders[0] ?? vscodeApi().workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!base) {
    throw new Error('No folder is open, so a relative path has no base; pass an absolute path.');
  }
  return nodePath.resolve(base, path);
}

type Preflight = { ok: true; target: string } | { ok: false; result: ToolResult };

/**
 * Hands the files a call changed to the turn's journal, each with the call's
 * group undo: the loop reverts that call once, however many files it touched.
 */
function recordApplied(ctx: ToolContext, result: ApplyResult): void {
  if (!ctx.journal) {
    return;
  }
  for (const { path, added, removed, created } of result.applied) {
    ctx.journal.record({ path, added, removed, created, undo: result.undo });
  }
}

/** Trust, workspace bounds, and secrets: every write passes through here. */
function preflight(rawPath: string, ctx: ToolContext, resolvePath: WriteDeps['resolvePath']): Preflight {
  if (!ctx.trusted) {
    return {
      ok: false,
      result: errorResult(
        'This workspace is restricted, so the agent cannot change files. Trust the workspace to enable edits.'
      ),
    };
  }
  let target: string;
  try {
    target = resolvePath(rawPath, ctx);
  } catch (err) {
    return { ok: false, result: errorResult(`Cannot resolve the path "${rawPath}": ${messageOf(err)}`) };
  }
  const verdict = writePathVerdict(target, ctx.workspaceFolders, ctx.policy.allowOutsideWorkspace);
  if (!verdict.allowed) {
    return { ok: false, result: errorResult(`Cannot write "${target}": ${verdict.reason}`) };
  }
  const secret = secretPatternOf(target, ctx.policy.secretPatterns);
  if (secret) {
    return {
      ok: false,
      result: errorResult(
        `Refused: "${target}" matches the secret pattern "${secret}", so the agent never writes it.`
      ),
    };
  }
  return { ok: true, target };
}

export function createWriteTools(deps: Partial<WriteDeps> = {}): Tool[] {
  const resolvePath = deps.resolvePath ?? defaultResolvePath;
  const adapter = (): ApplyAdapter => deps.adapter ?? vscodeApplyDeps().adapter;
  const apply = (edits: readonly FileEdit[]): Promise<ApplyResult> => {
    if (deps.applyEdits) {
      return deps.applyEdits(edits);
    }
    return applyFileEdits(edits, deps.adapter ? { adapter: deps.adapter } : vscodeApplyDeps());
  };

  const write = defineTool({
    name: 'write_file',
    description:
      'Writes a whole file, creating it and any missing parent directories. Use for new files and ' +
      'complete rewrites; for a change to an existing file prefer edit_file. Relative paths are ' +
      'relative to the workspace root.',
    kind: 'write',
    schema: z.object({
      path: z.string().describe('File path, relative to the workspace root or absolute.'),
      content: z.string().describe('The complete new content of the file.'),
    }),
    run: async (args, ctx): Promise<ToolResult> => {
      const check = preflight(args.path, ctx, resolvePath);
      if (!check.ok) {
        return check.result;
      }
      const target = check.target;
      try {
        const result = await apply([{ path: target, content: args.content }]);
        recordApplied(ctx, result);
        const [edit] = result.applied;
        const lines = countLines(args.content);
        const content = edit.created
          ? `Created ${target} (${lines} lines)`
          : `Wrote ${target} (${lines} lines, +${edit.added} -${edit.removed})`;
        return { content, details: detailsFor(result.applied) };
      } catch (err) {
        return errorResult(`Could not write ${target}: ${messageOf(err)}`);
      }
    },
  });

  const edit = defineTool({
    name: 'edit_file',
    description:
      'Replaces exact text in an existing file. Each edit swaps old_string for new_string; ' +
      'old_string must match exactly, indentation included, and appear exactly once unless ' +
      'replace_all is set. Edits apply in order, each to the result of the one before. On an ' +
      'error the message says what to fix; adjust old_string and try again.',
    kind: 'write',
    schema: z.object({
      path: z.string().describe('File path, relative to the workspace root or absolute.'),
      edits: z
        .array(
          z.object({
            old_string: z
              .string()
              .describe('The exact text to replace, with enough surrounding lines to be unique.'),
            new_string: z.string().describe('The replacement text.'),
            replace_all: z
              .boolean()
              .optional()
              .describe('Replace every occurrence instead of requiring a unique match.'),
          })
        )
        .min(1)
        .describe('The replacements to make, in order.'),
    }),
    run: async (args, ctx): Promise<ToolResult> => {
      const check = preflight(args.path, ctx, resolvePath);
      if (!check.ok) {
        return check.result;
      }
      const target = check.target;
      try {
        const bytes = await adapter().readFile(target);
        if (bytes === undefined) {
          return errorResult(`File not found: ${target}. Use write_file to create it.`);
        }
        let next: string;
        let count: number;
        try {
          ({ text: next, count } = applyExactEdits(decoder.decode(bytes), args.edits as ExactEdit[]));
        } catch (err) {
          if (err instanceof EditError) {
            return errorResult(`Edit failed in ${target}: ${err.message}`, { code: err.code });
          }
          throw err;
        }
        const result = await apply([{ path: target, content: next }]);
        recordApplied(ctx, result);
        const [applied] = result.applied;
        const details: Record<string, unknown> = {
          ...detailsFor(result.applied),
          diff: truncateMiddle(applied.diff, DIFF_CAP),
        };
        return {
          content: `Edited ${target}: ${count} replacement(s) (+${applied.added} -${applied.removed})`,
          details,
        };
      } catch (err) {
        return errorResult(`Could not edit ${target}: ${messageOf(err)}`);
      }
    },
  });

  return [write, edit];
}
