import * as nodePath from 'node:path';
import type * as vscode from 'vscode';
import { z } from 'zod';
import { truncateMiddle } from '../agent/budget';
import {
  commandVerdict,
  isPathInside,
  type CommandDecision,
  type CommandPolicy,
} from '../agent/permissions';
import { defineTool, type Tool, type ToolContext, type ToolPolicy, type ToolResult } from '../agent/tools';
import { vscodeApi } from '../edit/review';

export const TERMINAL_NAME = 'ZAI';
export const DEFAULT_COMMAND_TIMEOUT_MS = 120_000;
export const MAX_COMMAND_TIMEOUT_MS = 1_800_000;
/** Longest output kept for the model; longer output keeps its head and tail. */
export const MAX_OUTPUT_CHARS = 60_000;
export const NO_CAPTURE_MESSAGE =
  'Started in the ZAI terminal. Shell integration is unavailable, so the output was not captured; ' +
  'ask the user to paste it if needed.';

export interface RunOptions {
  cwd: string | undefined;
  timeoutMs: number;
}

export interface RunResult {
  output: string;
  exitCode: number | undefined;
  /** The run was interrupted before it finished. */
  killed: boolean;
  /** False when the command only started in the terminal and nothing was read back. */
  captured?: boolean;
  timedOut?: boolean;
}

/** What run_task needs: the task list, a name for each, and a way to start one. */
export interface TaskRunner<Task = unknown> {
  fetch(): Promise<Task[]>;
  nameOf(task: Task): string;
  execute(task: Task): Promise<void>;
}

export interface TerminalDeps {
  /** How a command runs; the default uses the ZAI terminal's shell integration. */
  run?: (command: string, opts: RunOptions) => Promise<RunResult>;
  tasks?: TaskRunner;
}

export interface PlanContext {
  policy: Pick<ToolPolicy, 'commandDenylist' | 'commandAsklist' | 'allowOutsideWorkspace'>;
  workspaceFolders: readonly string[];
}

export type CommandPlan =
  | { ok: true; cwd: string | undefined; decision: CommandDecision }
  | { ok: false; reason: string; decision: CommandDecision };

/**
 * Whether a command may run, and where. The built-in denylist and the user's
 * denylist refuse outright; the cwd must sit inside a workspace folder unless
 * allowOutsideWorkspace is set. An 'ask' verdict passes through for the caller
 * to confirm.
 */
export function planCommand(command: string, cwd: string | undefined, ctx: PlanContext): CommandPlan {
  const policy: CommandPolicy = {
    denylist: ctx.policy.commandDenylist,
    asklist: ctx.policy.commandAsklist,
  };
  const decision = commandVerdict(command, policy);
  if (decision.verdict === 'deny') {
    return {
      ok: false,
      decision,
      reason: `Blocked: this command matches a denied pattern (${decision.pattern}).`,
    };
  }
  let resolved: string | undefined;
  if (cwd !== undefined && cwd.trim() !== '') {
    if (nodePath.isAbsolute(cwd)) {
      resolved = nodePath.normalize(cwd);
    } else {
      const base = ctx.workspaceFolders[0];
      if (!base) {
        return {
          ok: false,
          decision,
          reason: `Cannot resolve the relative cwd "${cwd}": no workspace folder is open.`,
        };
      }
      resolved = nodePath.resolve(base, cwd);
    }
    const target: string = resolved;
    const inside = ctx.workspaceFolders.some((folder) => isPathInside(folder, target));
    if (!ctx.policy.allowOutsideWorkspace && !inside) {
      return {
        ok: false,
        decision,
        reason: `"${target}" is outside the workspace folders. Set agent.allowOutsideWorkspace to run commands there.`,
      };
    }
  } else {
    // No cwd asked for: the first workspace folder, so the terminal never
    // inherits a directory the user changed it to.
    resolved = ctx.workspaceFolders[0];
  }
  return { ok: true, cwd: resolved, decision };
}

export interface RunSummary {
  command: string;
  output: string;
  exitCode: number | undefined;
  killed: boolean;
  timedOut: boolean;
  timeoutMs: number;
  captured: boolean;
}

/** `$ command`, its output, and how it ended. */
export function formatRunResult(summary: RunSummary): string {
  if (!summary.captured) {
    return NO_CAPTURE_MESSAGE;
  }
  const lines = [`$ ${summary.command}`];
  // Terminal output ends with a line break; the status line adds its own.
  const output = truncateMiddle(summary.output.trimEnd(), MAX_OUTPUT_CHARS);
  if (output.length > 0) {
    lines.push(output);
  }
  if (summary.timedOut) {
    lines.push(`[timed out after ${summary.timeoutMs}ms]`);
  } else if (summary.exitCode === undefined) {
    lines.push('[exit code: unknown]');
  } else {
    lines.push(`[exit code: ${summary.exitCode}]`);
  }
  return lines.join('\n');
}

/** Removes the terminal's colour and shell-integration escape sequences. */
export function stripAnsi(text: string): string {
  return text
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/g, '')
    .replace(/\x1b[@-Z\\-_]/g, '');
}

/** ANSI-free output with the shell's echo of the command dropped, so it is not said twice. */
export function cleanOutput(raw: string, command: string): string {
  const lines = stripAnsi(raw).replace(/\r\n/g, '\n').split('\n');
  if (lines.length > 0 && lines[0].trim() === command.trim()) {
    lines.shift();
  }
  return lines.join('\n').trim();
}

export interface RunOutcome {
  output: string;
  exitCode: number | undefined;
  killed: boolean;
  captured: boolean;
  timedOut: boolean;
}

export type TaskPick<Task> = { ok: true; task: Task } | { ok: false; reason: string };

/** The task with exactly this name, else the one whose name contains it, else an explanation. */
export function pickTask<Task>(name: string, tasks: readonly Task[], nameOf: (task: Task) => string): TaskPick<Task> {
  const wanted = name.trim().toLowerCase();
  const exact = tasks.find((task) => nameOf(task).toLowerCase() === wanted);
  if (exact !== undefined) {
    return { ok: true, task: exact };
  }
  const partial = tasks.filter((task) => nameOf(task).toLowerCase().includes(wanted));
  if (partial.length === 1) {
    return { ok: true, task: partial[0] };
  }
  const available = tasks.map(nameOf);
  if (partial.length > 1) {
    const names = partial.map(nameOf).join('", "');
    return { ok: false, reason: `Several tasks match "${name}": "${names}". Use the exact name.` };
  }
  if (available.length === 0) {
    return { ok: false, reason: 'This workspace defines no tasks.' };
  }
  return {
    ok: false,
    reason: `No task named "${name}". Available: ${available.slice(0, 20).join(', ')}.`,
  };
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function errorResult(message: string, extra: Record<string, unknown> = {}): ToolResult {
  return { content: message, details: { error: message, ...extra } };
}

function requireTrusted(ctx: ToolContext): ToolResult | undefined {
  if (ctx.trusted) {
    return undefined;
  }
  return errorResult(
    'This workspace is restricted, so the agent cannot run commands. Trust the workspace to enable it.'
  );
}

// --- The default runner: the ZAI terminal and its shell integration ---

/** Above this the accumulated output drops its middle, so a chatty command cannot grow without bound. */
const OUTPUT_SOFT_CAP = 1_000_000;

function appendBounded(text: string, chunk: string): string {
  const next = text + chunk;
  if (next.length <= OUTPUT_SOFT_CAP) {
    return next;
  }
  return `${next.slice(0, 400_000)}\n... [output truncated] ...\n${next.slice(-400_000)}`;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Where a terminal is running: what shell integration reports, else where it was created. */
function terminalCwd(terminal: vscode.Terminal): string | undefined {
  const reported = terminal.shellIntegration?.cwd?.fsPath;
  if (reported) {
    return reported;
  }
  const created = terminal.creationOptions;
  if (!('cwd' in created)) {
    return undefined;
  }
  return typeof created.cwd === 'string' ? created.cwd : created.cwd?.fsPath;
}

/** The ZAI terminal for this cwd, reused when one already sits there. */
function zaiTerminal(cwd: string | undefined): vscode.Terminal {
  const api = vscodeApi();
  const existing = api.window.terminals.filter((terminal) => terminal.name === TERMINAL_NAME);
  if (existing.length > 0) {
    if (cwd === undefined) {
      return existing[0];
    }
    const match = existing.find((terminal) => {
      const there = terminalCwd(terminal);
      return there !== undefined && nodePath.resolve(there) === nodePath.resolve(cwd);
    });
    if (match) {
      return match;
    }
  }
  return api.window.createTerminal({ name: TERMINAL_NAME, cwd });
}

/** Shell integration is undefined right after a terminal is created; it arrives a moment later. */
function waitForIntegration(terminal: vscode.Terminal, ms: number): Promise<vscode.TerminalShellIntegration | undefined> {
  if (terminal.shellIntegration) {
    return Promise.resolve(terminal.shellIntegration);
  }
  const api = vscodeApi();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      subscription.dispose();
      resolve(terminal.shellIntegration);
    }, ms);
    const subscription = api.window.onDidChangeTerminalShellIntegration((event) => {
      if (event.terminal !== terminal) {
        return;
      }
      clearTimeout(timer);
      subscription.dispose();
      resolve(event.shellIntegration);
    });
  });
}

/** Reads the execution's stream until it ends or the timeout interrupts it. */
function collect(
  terminal: vscode.Terminal,
  execution: vscode.TerminalShellExecution,
  command: string,
  timeoutMs: number
): Promise<RunOutcome> {
  const api = vscodeApi();
  return new Promise((resolve) => {
    let raw = '';
    let settled = false;
    let timedOut = false;
    let abandoned = false;

    const finish = (exitCode: number | undefined): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      clearTimeout(hardStop);
      subscription.dispose();
      // The end event can come just before the last chunks; give the reader a moment.
      void Promise.race([reader, delay(250)]).then(() => {
        resolve({
          output: cleanOutput(raw, command),
          exitCode: timedOut ? undefined : exitCode,
          killed: timedOut,
          captured: true,
          timedOut,
        });
      });
    };

    const reader = (async () => {
      try {
        for await (const chunk of execution.read()) {
          if (abandoned) {
            break;
          }
          raw = appendBounded(raw, chunk);
        }
      } catch {
        // the stream closed early; what was read is what there is
      }
    })();

    const subscription = api.window.onDidEndTerminalShellExecution((event) => {
      if (event.execution === execution) {
        finish(event.exitCode);
      }
    });

    const timer = setTimeout(() => {
      timedOut = true;
      abandoned = true;
      terminal.sendText('\x03');
    }, timeoutMs);
    // A process that ignores Ctrl-C must not hold the tool hostage.
    const hardStop = setTimeout(() => finish(undefined), timeoutMs + 1_000);
  });
}

async function defaultRun(command: string, opts: RunOptions): Promise<RunOutcome> {
  const terminal = zaiTerminal(opts.cwd);
  const integration = await waitForIntegration(terminal, 3_000);
  terminal.show(true);
  if (!integration) {
    terminal.sendText(command);
    return { output: '', exitCode: undefined, killed: false, captured: false, timedOut: false };
  }
  try {
    const execution = integration.executeCommand(command);
    return await collect(terminal, execution, command, opts.timeoutMs);
  } catch {
    return { output: '', exitCode: undefined, killed: false, captured: false, timedOut: false };
  }
}

const defaultTasks: TaskRunner<vscode.Task> = {
  fetch: async () => vscodeApi().tasks.fetchTasks(),
  nameOf: (task) => task.name,
  execute: async (task) => {
    await vscodeApi().tasks.executeTask(task);
  },
};

export function createTerminalTools(deps: TerminalDeps = {}): Tool[] {
  const run = deps.run ?? defaultRun;
  const tasks: TaskRunner = deps.tasks ?? defaultTasks;

  const runCommand = defineTool({
    name: 'run_command',
    description:
      'Runs a shell command in the ZAI terminal and returns its output and exit code. The command is ' +
      'interrupted after timeoutMs (default two minutes). Runs in the workspace root unless cwd says ' +
      'otherwise. Read the output before deciding what to do next.',
    kind: 'execute',
    schema: z.object({
      command: z.string().describe('The shell command to run.'),
      cwd: z
        .string()
        .optional()
        .describe('Working directory, relative to the workspace root or absolute. Defaults to the workspace root.'),
      timeoutMs: z
        .number()
        .int()
        .positive()
        .max(MAX_COMMAND_TIMEOUT_MS)
        .optional()
        .describe(`Milliseconds to let the command run before interrupting it; default ${DEFAULT_COMMAND_TIMEOUT_MS}.`),
    }),
    run: async (args, ctx): Promise<ToolResult> => {
      const untrusted = requireTrusted(ctx);
      if (untrusted) {
        return untrusted;
      }
      const timeoutMs = Math.min(args.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS, MAX_COMMAND_TIMEOUT_MS);
      const plan = planCommand(args.command, args.cwd, { policy: ctx.policy, workspaceFolders: ctx.workspaceFolders });
      if (!plan.ok) {
        return errorResult(plan.reason, plan.decision.pattern ? { pattern: plan.decision.pattern } : {});
      }
      if (plan.decision.verdict === 'ask') {
        const approved = await ctx.ui.confirm(`Run: ${args.command}`);
        if (!approved) {
          return { content: 'Skipped: the user declined.', details: { skipped: true, command: args.command } };
        }
      }
      const result = await run(args.command, { cwd: plan.cwd, timeoutMs });
      const summary: RunSummary = {
        command: args.command,
        output: result.output,
        exitCode: result.exitCode,
        killed: result.killed,
        timedOut: result.timedOut ?? result.killed,
        timeoutMs,
        captured: result.captured ?? true,
      };
      return {
        content: formatRunResult(summary),
        details: {
          command: args.command,
          cwd: plan.cwd,
          exitCode: summary.exitCode,
          captured: summary.captured,
          timedOut: summary.timedOut,
        },
      };
    },
  });

  const runTask = defineTool({
    name: 'run_task',
    description:
      'Starts a VS Code task from the workspace tasks.json by name, for the build, test, and watch ' +
      'scripts the project defines. The output shows in the terminal panel and is not captured here.',
    kind: 'execute',
    schema: z.object({
      taskName: z
        .string()
        .describe('The task name as it appears in tasks.json; a unique partial match is accepted.'),
    }),
    run: async (args, ctx): Promise<ToolResult> => {
      const untrusted = requireTrusted(ctx);
      if (untrusted) {
        return untrusted;
      }
      try {
        const all = await tasks.fetch();
        const pick = pickTask(args.taskName, all, tasks.nameOf);
        if (!pick.ok) {
          return errorResult(pick.reason);
        }
        await tasks.execute(pick.task);
        return { content: `Started task "${tasks.nameOf(pick.task)}"`, details: { task: tasks.nameOf(pick.task) } };
      } catch (err) {
        return errorResult(`Could not start task "${args.taskName}": ${messageOf(err)}`);
      }
    },
  });

  return [runCommand, runTask];
}
