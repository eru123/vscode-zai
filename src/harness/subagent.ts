import { randomUUID } from 'node:crypto';
import { runTurn } from '../agent/loop';
import { ToolRegistry } from '../agent/tools';
import type { SubagentDispatcher } from '../agent/tools';
import type { Budget } from '../agent/budget';
import type { Usage } from '../chat/types';
import type { CancelToken, ChatMessage } from '../core/glmClient';
import type {
  AgentCatalog,
  AgentDefinition,
  HarnessDeps,
  HarnessEvent,
  HarnessOutcome,
  HookDecision,
  HookRunner,
  SubagentHandle,
  SubagentReport,
} from './contract';

/** Tool rounds a child may take when its definition does not say. */
export const DEFAULT_CHILD_STEPS = 10;

/** The report of a child that ended without saying anything. */
export const NO_REPORT = 'The sub-agent produced no report.';

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** A token the child owns: it cancels with its parent, and on its own. */
class ChildToken implements CancelToken {
  private cancelled = false;
  private readonly listeners = new Set<() => void>();

  constructor(parent?: CancelToken) {
    parent?.onCancellationRequested(() => this.cancel());
  }

  get isCancellationRequested(): boolean {
    return this.cancelled;
  }

  onCancellationRequested(cb: () => void): { dispose(): void } {
    if (this.cancelled) {
      cb();
      return { dispose() {} };
    }
    this.listeners.add(cb);
    return { dispose: () => this.listeners.delete(cb) };
  }

  cancel(): void {
    if (this.cancelled) {
      return;
    }
    this.cancelled = true;
    for (const listener of [...this.listeners]) {
      listener();
    }
    this.listeners.clear();
  }
}

/** What the manager hands the child engine for one pass of a child. */
export interface SubagentRunArgs {
  agent: AgentDefinition;
  /** The task, or on a later pass the message that sends the child back to work. */
  prompt: string;
  /** The id the child's own events carry. */
  messageId: string;
  /** The child's earlier messages, before `prompt`; absent on its first pass. */
  history?: ChatMessage[];
  /** Where the child's events go; the manager already wraps them as progress. */
  onEvent(event: HarnessEvent): void;
  /** Cancels with the parent turn and with `cancelAll`. */
  token: CancelToken;
}

/**
 * Runs one pass of a child and reports how it went. The manager builds the
 * task and the token; the engine decides how the turn runs. The default,
 * `createRunChild`, runs the plain agent loop; the hook-aware runtime can be
 * swapped in with the same shape.
 */
export type SubagentRun = (args: SubagentRunArgs) => Promise<HarnessOutcome>;

export interface SubagentManagerDeps {
  catalog: AgentCatalog;
  runChild: SubagentRun;
  hooks: HookRunner;
  onEvent(event: HarnessEvent): void;
  log(message: string): void;
  sessionId: string;
  cwd: string;
  /** The parent turn's token; every child cancels with it. */
  token?: CancelToken;
}

/** What `dispatch` resolves with. `cancelled` and `error` go beyond the dispatcher contract, for the tool's result. */
export interface DispatchResult {
  agentId: string;
  name: string;
  /** The child's report, when `wait` was true. */
  report?: string;
  started: boolean;
  /** The child was cancelled before it finished (wait only). */
  cancelled?: boolean;
  /** Why the child failed, when it did (wait only). */
  error?: string;
}

interface Running {
  readonly agentId: string;
  readonly agent: AgentDefinition;
  readonly prompt: string;
  readonly token: ChildToken;
  readonly handle: SubagentHandle;
  /** Set when cancel was asked, so the report says so whatever the engine returns. */
  cancelRequested: boolean;
}

/**
 * The sub-agents of one chat: fresh-context children a turn hands work to
 * through `dispatch_agent`. A child that is not waited for keeps running after
 * the parent turn ends; the chat learns it finished through `onReport` and
 * resumes with the report.
 */
export class SubagentManager implements SubagentDispatcher {
  private readonly runningById = new Map<string, Running>();
  private readonly reportHandlers = new Set<(report: SubagentReport) => void>();

  constructor(private readonly deps: SubagentManagerDeps) {}

  listAgents(): { name: string; description: string }[] {
    return this.deps.catalog.list().map((agent) => ({ name: agent.name, description: agent.description }));
  }

  /**
   * Starts a child. `wait` true resolves with its report; `wait` false resolves
   * at once and the report arrives later through `onReport`. An unknown name
   * throws, so the tool records an error.
   */
  async dispatch(request: { agent: string; prompt: string; wait: boolean }): Promise<DispatchResult> {
    const agent = this.deps.catalog.get(request.agent);
    if (!agent) {
      throw new Error(`No agent named "${request.agent}". Available: ${this.available()}`);
    }
    const agentId = randomUUID();
    const token = new ChildToken(this.deps.token);

    let resolveDone!: (report: SubagentReport) => void;
    let rejectDone!: (err: unknown) => void;
    const done = new Promise<SubagentReport>((resolve, reject) => {
      resolveDone = resolve;
      rejectDone = reject;
    });
    const running: Running = {
      agentId,
      agent,
      prompt: request.prompt,
      token,
      handle: {
        agentId,
        name: agent.name,
        prompt: request.prompt,
        done,
        cancel: () => this.cancelChild(running),
      },
      cancelRequested: false,
    };
    this.runningById.set(agentId, running);
    this.deps.onEvent({
      type: 'subagentStart',
      agentId,
      name: agent.name,
      prompt: request.prompt,
      wait: request.wait,
    });
    this.deps.log(`sub-agent ${agent.name} started (${request.wait ? 'waiting for its report' : 'in the background'})`);
    void this.run(running).then(resolveDone, rejectDone);

    if (request.wait) {
      const report = await done;
      return {
        agentId,
        name: agent.name,
        report: report.report,
        started: true,
        cancelled: report.cancelled,
        ...(report.error ? { error: report.error } : {}),
      };
    }
    return { agentId, name: agent.name, started: true };
  }

  /** The children still running. */
  running(): { agentId: string; name: string }[] {
    return [...this.runningById.values()].map((running) => ({ agentId: running.agentId, name: running.agent.name }));
  }

  /** A handle per running child, to await its `done` or cancel it by id. */
  handles(): SubagentHandle[] {
    return [...this.runningById.values()].map((running) => running.handle);
  }

  /** Cancels one child; false when none with that id is running. */
  cancel(agentId: string): boolean {
    const running = this.runningById.get(agentId);
    if (!running) {
      return false;
    }
    this.cancelChild(running);
    return true;
  }

  /** Cancels every child; each reports cancelled when its engine returns. */
  cancelAll(): void {
    for (const running of [...this.runningById.values()]) {
      this.cancelChild(running);
    }
  }

  /** Adds a listener for finished children; returns the function that removes it. */
  onReport(handler: (report: SubagentReport) => void): () => void {
    this.reportHandlers.add(handler);
    return () => {
      this.reportHandlers.delete(handler);
    };
  }

  private cancelChild(running: Running): void {
    running.cancelRequested = true;
    running.token.cancel();
  }

  private available(): string {
    const names = this.listAgents().map((agent) => agent.name);
    return names.length > 0 ? names.join(', ') : 'none';
  }

  /** The whole life of a child: its passes, the SubagentStop hooks, the report. */
  private async run(running: Running): Promise<SubagentReport> {
    let outcome: HarnessOutcome;
    try {
      outcome = await this.passes(running);
    } catch (err) {
      const detail = messageOf(err);
      this.deps.log(`sub-agent ${running.agent.name} failed: ${detail}`);
      outcome = { steps: [], text: '', toolCalls: [], usage: {}, cancelled: false, error: detail };
    }
    return this.finish(running, outcome);
  }

  /**
   * The task pass, then one more pass when a SubagentStop hook asks for it.
   * A cancelled child is not asked: it cannot continue.
   */
  private async passes(running: Running): Promise<HarnessOutcome> {
    const first = await this.pass(running, running.prompt);
    if (running.token.isCancellationRequested || first.cancelled) {
      return first;
    }
    const decision = await this.stopHook(running, first);
    if (!decision.continue) {
      return first;
    }
    const reason = decision.reason?.trim() || 'the hook asked for more work';
    this.deps.log(`sub-agent ${running.agent.name}: the SubagentStop hook asked it to continue`);
    const second = await this.pass(running, `[hook] continue: ${reason}`, historyOf(running.prompt, first));
    const outcome = mergeOutcomes(first, second);
    if (!running.token.isCancellationRequested && !outcome.cancelled) {
      // Run again so the hook sees the final state; a second continue is ignored.
      await this.stopHook(running, outcome);
    }
    return outcome;
  }

  private pass(running: Running, prompt: string, history?: readonly ChatMessage[]): Promise<HarnessOutcome> {
    return this.deps.runChild({
      agent: running.agent,
      prompt,
      messageId: running.agentId,
      ...(history && history.length > 0 ? { history: [...history] } : {}),
      onEvent: (event) => this.deps.onEvent(progressOf(running, event)),
      token: running.token,
    });
  }

  private async stopHook(running: Running, outcome: HarnessOutcome): Promise<HookDecision> {
    const stopReason = outcome.error ?? 'finished';
    this.deps.onEvent({ type: 'hook', event: 'SubagentStop', status: 'running', detail: running.agent.name });
    try {
      const decision = await this.deps.hooks.run(
        'SubagentStop',
        {
          event: 'SubagentStop',
          sessionId: this.deps.sessionId,
          cwd: this.deps.cwd,
          agent: running.agent.name,
          stopReason,
        },
        running.token
      );
      this.deps.onEvent({ type: 'hook', event: 'SubagentStop', status: 'allowed', detail: decision.reason });
      return decision;
    } catch (err) {
      const detail = messageOf(err);
      this.deps.log(`SubagentStop hook failed for ${running.agent.name}: ${detail}`);
      this.deps.onEvent({ type: 'hook', event: 'SubagentStop', status: 'failed', detail });
      return { block: false };
    }
  }

  private finish(running: Running, outcome: HarnessOutcome): SubagentReport {
    const cancelled = running.cancelRequested || outcome.cancelled || running.token.isCancellationRequested;
    const report: SubagentReport = {
      agentId: running.agentId,
      name: running.agent.name,
      report: outcome.text.trim() || NO_REPORT,
      usage: outcome.usage,
      steps: outcome.steps,
      cancelled,
      ...(outcome.error ? { error: outcome.error } : {}),
    };
    this.runningById.delete(running.agentId);
    this.deps.log(
      `sub-agent ${running.agent.name} ${cancelled ? 'cancelled' : report.error ? 'failed' : 'finished'} (${report.steps.length} steps)`
    );
    this.deps.onEvent({
      type: 'subagentEnd',
      agentId: running.agentId,
      name: running.agent.name,
      report: report.report,
      cancelled,
      ...(report.error ? { error: report.error } : {}),
    });
    for (const handler of [...this.reportHandlers]) {
      try {
        handler(report);
      } catch (err) {
        this.deps.log(`sub-agent report handler failed: ${messageOf(err)}`);
      }
    }
    return report;
  }
}

/**
 * A child's turn events become its progress. Its own hook events (a runtime
 * that hooks the child emits them through the same sink) pass through, tagged
 * with the child's name so the chat can tell whose they are.
 */
function progressOf(running: Running, event: HarnessEvent): HarnessEvent {
  if (event.type === 'hook') {
    return { ...event, detail: [running.agent.name, event.detail].filter(Boolean).join(': ') };
  }
  if (event.type === 'subagentStart' || event.type === 'subagentProgress' || event.type === 'subagentEnd') {
    return event;
  }
  return { type: 'subagentProgress', agentId: running.agentId, name: running.agent.name, event };
}

/** The child's earlier conversation as the model sees it: the task, then each step and its tool results. */
function historyOf(prompt: string, outcome: HarnessOutcome): ChatMessage[] {
  const out: ChatMessage[] = [{ role: 'user', content: prompt }];
  for (const step of outcome.steps) {
    const calls = step.toolCalls.map((call) => ({ id: call.id, name: call.name, arguments: call.args }));
    if (!step.text && calls.length === 0) {
      continue;
    }
    const assistant: Extract<ChatMessage, { role: 'assistant' }> = { role: 'assistant', content: step.text };
    if (step.reasoning) {
      assistant.reasoning_content = step.reasoning;
    }
    if (calls.length > 0) {
      assistant.tool_calls = calls;
    }
    out.push(assistant);
    for (const call of step.toolCalls) {
      const content =
        call.status === 'running'
          ? '[cancelled before the tool finished]'
          : call.status === 'error'
            ? `Error: ${call.result ?? 'the tool failed'}`
            : (call.result ?? '');
      out.push({ role: 'tool', tool_call_id: call.id, content });
    }
  }
  return out;
}

function addUsage(a: Usage, b: Usage): Usage {
  const out: Usage = {};
  for (const key of ['promptTokens', 'completionTokens'] as const) {
    if (a[key] !== undefined || b[key] !== undefined) {
      out[key] = (a[key] ?? 0) + (b[key] ?? 0);
    }
  }
  return out;
}

/** Two passes of one child as one outcome; the second pass decides the final state. */
function mergeOutcomes(first: HarnessOutcome, second: HarnessOutcome): HarnessOutcome {
  const undoEdits =
    first.undoEdits && second.undoEdits
      ? async () => {
          await second.undoEdits?.();
          await first.undoEdits?.();
        }
      : (second.undoEdits ?? first.undoEdits);
  return {
    steps: [...first.steps, ...second.steps],
    text: second.text.trim() ? second.text : first.text,
    toolCalls: [...first.toolCalls, ...second.toolCalls],
    usage: addUsage(first.usage, second.usage),
    cancelled: first.cancelled || second.cancelled,
    ...(second.error ? { error: second.error } : {}),
    ...(undoEdits ? { undoEdits } : {}),
  };
}

/** The messages a child starts from: its agent's prompt, its earlier turns, then the task. */
export function subagentMessages(
  agent: AgentDefinition,
  prompt: string,
  history: readonly ChatMessage[] = []
): ChatMessage[] {
  const framing = `You are the "${agent.name}" sub-agent. Work only on what the parent asked. Finish with a concise report: what you did, what you found, file:line references, anything you could not verify.`;
  const systemPrompt = agent.systemPrompt.trim();
  return [
    { role: 'system', content: systemPrompt ? `${systemPrompt}\n\n${framing}` : framing },
    ...history,
    { role: 'user', content: prompt },
  ];
}

/**
 * A registry with only the tools the agent may use, taken from the parent's.
 * `*` is every tool the parent has. `dispatch_agent` is never included: a
 * sub-agent does not spawn its own sub-agents.
 */
export function childRegistry(
  parent: ToolRegistry,
  tools: '*' | readonly string[],
  onMissing?: (name: string) => void
): ToolRegistry {
  const registry = new ToolRegistry();
  const names = tools === '*' ? parent.list().map((tool) => tool.name) : tools;
  const seen = new Set<string>();
  for (const name of names) {
    if (seen.has(name) || name === 'dispatch_agent') {
      continue;
    }
    seen.add(name);
    const tool = parent.get(name);
    if (tool) {
      registry.register(tool);
    } else {
      onMissing?.(name);
    }
  }
  return registry;
}

/** Everything a child turn needs, from the parent's deps and the agent's definition. */
export function childDeps(parent: HarnessDeps, agent: AgentDefinition, args: SubagentRunArgs): HarnessDeps {
  const budget: Budget = {
    maxSteps: agent.maxSteps ?? DEFAULT_CHILD_STEPS,
    contextTokens: parent.budget.contextTokens,
    maxToolResultChars: parent.budget.maxToolResultChars,
  };
  return {
    ...parent,
    messageId: args.messageId,
    settings: {
      ...parent.settings,
      model: agent.model ?? parent.settings.model,
      thinking: agent.thinking ?? parent.settings.thinking,
    },
    registry: childRegistry(parent.registry, agent.tools, (name) =>
      parent.log(`sub-agent ${agent.name}: tool "${name}" is not registered, so it was left out`)
    ),
    budget,
    token: args.token,
    onEvent: args.onEvent,
    log: (message) => parent.log(`[sub-agent ${agent.name}] ${message}`),
  };
}

/**
 * The default child engine: the plain agent loop over the agent's tools,
 * budget and model, with its outcome in the harness shape. The hook-aware
 * runtime replaces this with a `SubagentRun` of its own.
 */
export async function runChildTurn(args: SubagentRunArgs, parent: HarnessDeps): Promise<HarnessOutcome> {
  const outcome = await runTurn(subagentMessages(args.agent, args.prompt, args.history), childDeps(parent, args.agent, args));
  return {
    steps: outcome.steps,
    text: outcome.text,
    toolCalls: outcome.toolCalls,
    usage: outcome.usage,
    cancelled: outcome.cancelled,
    ...(outcome.error ? { error: outcome.error } : {}),
    ...(outcome.undoEdits ? { undoEdits: outcome.undoEdits } : {}),
  };
}

/** Binds the default child engine to one parent turn's deps. */
export function createRunChild(parent: HarnessDeps): SubagentRun {
  return (args) => runChildTurn(args, parent);
}

/**
 * A manager for one parent turn over the default engine, wired to the turn's
 * events, hooks and token. To use the hook-aware runtime instead, construct
 * `SubagentManager` with a `runChild` that calls it.
 */
export function createSubagentManager(parent: HarnessDeps, catalog: AgentCatalog): SubagentManager {
  return new SubagentManager({
    catalog,
    runChild: createRunChild(parent),
    hooks: parent.hooks,
    onEvent: (event) => parent.onEvent(event),
    log: (message) => parent.log(message),
    sessionId: parent.sessionId,
    cwd: parent.cwd,
    token: parent.token,
  });
}
