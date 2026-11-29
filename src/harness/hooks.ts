import { spawn as nodeSpawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import * as nodePath from 'node:path';
import type { CancelToken } from '../core/glmClient';
import type { HookDecision, HookEvent, HookInput, HookRunner } from './contract';
import { matchesHookMatcher, type HookConfig, type HookEntry } from './hookConfig';

/** A command hook as configured; re-exported so runner users need one import. */
export type { HookCommand } from './hookConfig';

/** How a command hook ended, mirroring the harness's `hook` event statuses. */
export type HookRunStatus = 'running' | 'allowed' | 'blocked' | 'failed';

/** Seconds a hook gets unless its config says otherwise. */
export const DEFAULT_HOOK_TIMEOUT_SECONDS = 30;
/** Grace period between SIGTERM and SIGKILL. */
const KILL_GRACE_MS = 5_000;
/** stdout and stderr are each capped here so a noisy hook cannot flood memory. */
const MAX_OUTPUT_BYTES = 64 * 1024;
/** Plain stdout kept as context is capped here. */
const MAX_CONTEXT_CHARS = 8 * 1024;
/** Events whose plain (non-JSON) stdout becomes context for the model. */
const CONTEXT_EVENTS = new Set<HookEvent>(['UserPromptSubmit', 'PostToolUse', 'Stop']);

export interface CommandHookRunnerDeps {
  /** Merged project + settings config, in precedence order. */
  configs: HookConfig[];
  workspaceFolders: readonly string[];
  sessionId: string;
  /** Extra environment for the hook; merged over `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Overrides process spawning, for tests. Defaults to `child_process.spawn`. */
  spawn?: typeof import('node:child_process').spawn;
  /**
   * Accepted so the runner can be built with the config loader's reader;
   * command hooks do not read files themselves.
   */
  readFile?: (path: string) => Promise<string>;
  /** Progress of each command, for the harness's `hook` events. */
  onStatus?: (event: HookEvent, status: HookRunStatus, detail?: string) => void;
}

interface CommandOutcome {
  blocked: boolean;
  reason?: string;
  context?: string;
  continue?: boolean;
  updatedInput?: Record<string, unknown>;
}

interface ProcessResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  cancelled: boolean;
  timeoutMs: number;
  spawnError?: Error;
}

const NEVER_CANCELLED: CancelToken = {
  isCancellationRequested: false,
  onCancellationRequested: () => ({ dispose: () => {} }),
};

/**
 * Runs command hooks at the ZCode/Claude Code points and turns their exit
 * code and output into a decision for the agent turn.
 *
 * SECURITY: commands come from the project's `.zai/hooks.json` (the same trust
 * level as running the repo's scripts) and from user settings; `~/.agents` is
 * never searched. Every command is bounded: a timeout (default 30 s, then
 * SIGTERM and SIGKILL after 5 s), output caps, and cancellation of the turn
 * kills it. Hooks fail open: a broken or failed hook never blocks the agent.
 */
export class CommandHookRunner implements HookRunner {
  private readonly configs: HookConfig[];
  private readonly workspaceFolders: readonly string[];
  private readonly sessionId: string;
  private readonly env: NodeJS.ProcessEnv | undefined;
  private readonly spawnCommand: typeof import('node:child_process').spawn;
  private readonly onStatus: ((event: HookEvent, status: HookRunStatus, detail?: string) => void) | undefined;

  constructor(deps: CommandHookRunnerDeps) {
    this.configs = deps.configs ?? [];
    this.workspaceFolders = deps.workspaceFolders ?? [];
    this.sessionId = deps.sessionId;
    this.env = deps.env;
    this.spawnCommand = deps.spawn ?? nodeSpawn;
    this.onStatus = deps.onStatus;
    // deps.readFile is deliberately unused by command hooks; see its doc.
  }

  async run(event: HookEvent, input: HookInput, token: CancelToken): Promise<HookDecision> {
    if (token.isCancellationRequested) {
      return { block: false };
    }
    const entries = this.entriesFor(event, input.toolName);
    if (entries.length === 0) {
      return { block: false };
    }
    try {
      return await this.execute(event, entries, input, token);
    } catch {
      // A hook must never take the turn down with it.
      return { block: false };
    }
  }

  /**
   * Fire-and-forget hook points (Notification, SessionStart): same execution,
   * decisions ignored. Still bounded by timeouts and cancellation-free.
   */
  async notify(event: 'Notification' | 'SessionStart', input: Omit<HookInput, 'event'>): Promise<void> {
    await this.run(event, { ...input, event }, NEVER_CANCELLED);
  }

  private entriesFor(event: HookEvent, toolName: string | undefined): HookEntry[] {
    const entries: HookEntry[] = [];
    for (const config of this.configs) {
      const list = config[event];
      if (!list) {
        continue;
      }
      for (const entry of list) {
        if (!entry?.hooks?.length) {
          continue;
        }
        if (matchesHookMatcher(entry.matcher, toolName)) {
          entries.push(entry);
        }
      }
    }
    return entries;
  }

  private async execute(
    event: HookEvent,
    entries: readonly HookEntry[],
    input: HookInput,
    token: CancelToken
  ): Promise<HookDecision> {
    const contexts: string[] = [];
    let continued = false;
    let updatedInput: Record<string, unknown> | undefined;

    for (const entry of entries) {
      for (const hook of entry.hooks) {
        if (token.isCancellationRequested) {
          return { block: false };
        }
        const outcome = await this.runCommand(event, hook, input, token);
        if (token.isCancellationRequested) {
          return { block: false };
        }
        // First block wins; the remaining commands do not run.
        if (outcome.blocked) {
          return { block: true, reason: outcome.reason };
        }
        if (outcome.context) {
          contexts.push(outcome.context);
        }
        if (outcome.continue) {
          continued = true;
        }
        if (outcome.updatedInput) {
          updatedInput = outcome.updatedInput;
        }
      }
    }

    const decision: HookDecision = { block: false };
    if (contexts.length > 0) {
      decision.context = contexts.join('\n\n');
    }
    if (continued) {
      decision.continue = true;
    }
    if (updatedInput) {
      decision.updatedInput = updatedInput;
    }
    return decision;
  }

  private async runCommand(
    event: HookEvent,
    hook: HookEntry['hooks'][number],
    input: HookInput,
    token: CancelToken
  ): Promise<CommandOutcome> {
    const cwd = resolveCommandCwd(hook.cwd, this.workspaceFolders, input.cwd);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...this.env,
      ZAI_HOOK_EVENT: event,
      ZAI_SESSION_ID: input.sessionId || this.sessionId,
      ZAI_HOOK_TOOL: input.toolName ?? '',
    };
    const timeoutMs = Math.round((hook.timeout ?? DEFAULT_HOOK_TIMEOUT_SECONDS) * 1000);
    this.onStatus?.(event, 'running');
    const result = await this.collect({
      command: hook.command,
      cwd,
      env,
      stdin: JSON.stringify(input),
      timeoutMs,
      token,
    });
    return this.toOutcome(event, result);
  }

  private collect(opts: {
    command: string;
    cwd: string;
    env: NodeJS.ProcessEnv;
    stdin: string;
    timeoutMs: number;
    token: CancelToken;
  }): Promise<ProcessResult> {
    const { command, cwd, env, stdin, timeoutMs, token } = opts;
    return new Promise<ProcessResult>((resolve) => {
      // A `detached` child leads its own process group on POSIX, so killing
      // the group reaches the command itself, not just the shell around it
      // (`sh -c` forks; signaling the shell leaves the hook running). On
      // Windows only the shell is signaled; grandchildren may outlive it.
      const posix = process.platform !== 'win32';
      let child: ChildProcess;
      try {
        child = this.spawnCommand(command, {
          shell: true,
          cwd,
          env,
          stdio: ['pipe', 'pipe', 'pipe'],
          ...(posix ? { detached: true } : {}),
        });
      } catch (err) {
        resolve({
          code: null,
          signal: null,
          stdout: '',
          stderr: '',
          timedOut: false,
          cancelled: false,
          timeoutMs,
          spawnError: err instanceof Error ? err : new Error(String(err)),
        });
        return;
      }

      const stdout = outputCollector();
      const stderr = outputCollector();
      let code: number | null = null;
      let signal: NodeJS.Signals | null = null;
      let spawnError: Error | undefined;
      let timedOut = false;
      let cancelled = false;
      let settled = false;
      let timeoutTimer: NodeJS.Timeout | undefined;
      let killTimer: NodeJS.Timeout | undefined;
      let cancelSub: unknown;

      const settle = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
        }
        disposeSubscription(cancelSub);
        resolve({ code, signal, stdout: stdout.text(), stderr: stderr.text(), timedOut, cancelled, timeoutMs, spawnError });
      };

      child.stdout?.on('data', (chunk: Buffer) => stdout.push(chunk));
      child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk));

      // The hook may exit without reading stdin; a broken pipe is not a failure.
      child.stdin?.on('error', () => {});
      try {
        child.stdin?.end(stdin);
      } catch {
        // stdin already gone; the hook will fail on its own.
      }

      child.once('error', (err: Error) => {
        spawnError = err;
        if (killTimer) {
          clearTimeout(killTimer);
        }
        settle();
      });

      child.once('close', (exitCode: number | null, exitSignal: NodeJS.Signals | null) => {
        code = exitCode;
        signal = exitSignal;
        if (killTimer) {
          clearTimeout(killTimer);
        }
        settle();
      });

      const sendSignal = (sig: NodeJS.Signals): void => {
        if (posix && child.pid !== undefined) {
          try {
            process.kill(-child.pid, sig);
            return;
          } catch {
            // the group is already gone; fall through to the child pid
          }
        }
        try {
          child.kill(sig);
        } catch {
          // already gone
        }
      };

      const kill = (): void => {
        sendSignal('SIGTERM');
        killTimer = setTimeout(() => {
          sendSignal('SIGKILL');
        }, KILL_GRACE_MS);
        killTimer.unref?.();
      };

      timeoutTimer = setTimeout(() => {
        timedOut = true;
        kill();
      }, timeoutMs);
      timeoutTimer.unref?.();

      cancelSub = token.onCancellationRequested(() => {
        cancelled = true;
        kill();
        // Resolve at once: the turn is over, do not wait for the process to die.
        settle();
      });
    });
  }

  private toOutcome(event: HookEvent, result: ProcessResult): CommandOutcome {
    if (result.cancelled) {
      return { blocked: false };
    }
    if (result.spawnError) {
      this.onStatus?.(event, 'failed', `spawn failed: ${result.spawnError.message}`);
      return { blocked: false };
    }
    if (result.timedOut) {
      this.onStatus?.(event, 'failed', `timed out after ${Math.round(result.timeoutMs / 1000)}s`);
      return { blocked: false };
    }
    if (result.code === 2) {
      const reason = result.stderr.trim() || result.stdout.trim() || undefined;
      this.onStatus?.(event, 'blocked', reason ?? 'exit code 2');
      return { blocked: true, reason };
    }
    if (result.code !== 0) {
      this.onStatus?.(event, 'failed', result.signal ? `killed by ${result.signal}` : `exit code ${result.code}`);
      return { blocked: false };
    }

    const trimmed = result.stdout.trim();
    if (trimmed.startsWith('{')) {
      const parsed = tryParseJson(trimmed);
      if (isRecord(parsed)) {
        if (parsed.decision === 'block') {
          const reason = result.stderr.trim() || (typeof parsed.reason === 'string' ? parsed.reason.trim() : '');
          this.onStatus?.(event, 'blocked', reason || 'blocked by hook');
          return { blocked: true, reason: reason || undefined };
        }
        if (parsed.decision === 'approve') {
          this.onStatus?.(event, 'allowed');
          return { blocked: false };
        }
        if (parsed.continue === true) {
          this.onStatus?.(event, 'allowed');
          return { blocked: false, continue: true };
        }
        this.onStatus?.(event, 'allowed');
        return { blocked: false, updatedInput: event === 'PreToolUse' ? updatedInputFrom(parsed) : undefined };
      }
    }

    const context = trimmed && CONTEXT_EVENTS.has(event) ? clamp(trimmed, MAX_CONTEXT_CHARS) : undefined;
    this.onStatus?.(event, 'allowed');
    return { blocked: false, context };
  }
}

function resolveCommandCwd(cwd: string | undefined, workspaceFolders: readonly string[], fallback: string | undefined): string {
  const base = workspaceFolders[0] ?? fallback ?? process.cwd();
  if (!cwd) {
    return base;
  }
  return nodePath.isAbsolute(cwd) ? cwd : nodePath.resolve(base, cwd);
}

function outputCollector(): { push(chunk: Buffer): void; text(): string } {
  const chunks: Buffer[] = [];
  let bytes = 0;
  return {
    push(chunk: Buffer): void {
      if (bytes >= MAX_OUTPUT_BYTES) {
        return;
      }
      const room = MAX_OUTPUT_BYTES - bytes;
      const part = chunk.length > room ? chunk.subarray(0, room) : chunk;
      chunks.push(part);
      bytes += part.length;
    },
    text(): string {
      return Buffer.concat(chunks).toString('utf8');
    },
  };
}

function disposeSubscription(sub: unknown): void {
  if (sub && typeof (sub as { dispose?: () => void }).dispose === 'function') {
    (sub as { dispose: () => void }).dispose();
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function tryParseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function updatedInputFrom(parsed: Record<string, unknown>): Record<string, unknown> | undefined {
  const specific = parsed.hookSpecificOutput;
  if (isRecord(specific) && isRecord(specific.updatedInput)) {
    return specific.updatedInput;
  }
  if (isRecord(parsed.updatedInput)) {
    return parsed.updatedInput;
  }
  return undefined;
}

function clamp(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) : text;
}
