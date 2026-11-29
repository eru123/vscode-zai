import { parseToolArgs, ToolRegistry, type Tool, type ToolResult } from '../agent/tools';
import { runTurn } from '../agent/loop';
import type { TurnDeps } from '../agent/turn';
import type { AssistantStep } from '../chat/session';
import type { ChatMessage, CancelToken } from '../core/glmClient';
import {
  STOP_CONTINUATION_LIMIT,
  type HarnessDeps,
  type HarnessOutcome,
  type HarnessRuntime,
  type HookDecision,
  type HookEvent,
  type HookInput,
} from './contract';

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The steps of a finished pass, as the model must see them in the next pass. */
export function stepsToChatMessages(steps: readonly AssistantStep[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const step of steps) {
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
        call.status === 'error'
          ? `Error: ${call.result ?? 'the tool failed'}`
          : (call.result ?? '');
      out.push({ role: 'tool', tool_call_id: call.id, content });
    }
  }
  return out;
}

/** Runs a hook with the bookkeeping every hook point shares: an event, and a failure never stops the turn. */
async function runHook(
  deps: HarnessDeps,
  event: HookEvent,
  input: Omit<HookInput, 'event' | 'sessionId' | 'cwd'>
): Promise<HookDecision> {
  const full: HookInput = { ...input, event, sessionId: deps.sessionId, cwd: deps.cwd };
  deps.onEvent({ type: 'hook', event, status: 'running' });
  try {
    const decision = await deps.hooks.run(event, full, deps.token);
    const status = decision.block ? 'blocked' : 'allowed';
    deps.onEvent({
      type: 'hook',
      event,
      status,
      detail: decision.block ? decision.reason : decision.continue ? 'continue' : undefined,
    });
    return decision;
  } catch (err) {
    deps.log(`hook ${event} failed: ${messageOf(err)}`);
    deps.onEvent({ type: 'hook', event, status: 'failed', detail: messageOf(err) });
    return { block: false };
  }
}

/** A tool with the hooks wrapped around it: PreToolUse can refuse or rewrite the input, PostToolUse can refuse the result or add to it. */
function hookedTool(tool: Tool, deps: HarnessDeps): Tool {
  const inner = tool as Tool;
  return {
    ...inner,
    run: async (args, ctx) => {
      const pre = await runHook(deps, 'PreToolUse', { toolName: inner.name, toolInput: args });
      if (pre.block) {
        throw new Error(`Blocked by a hook: ${pre.reason ?? 'no reason given'}`);
      }
      let actual: unknown = args;
      if (pre.updatedInput) {
        // A rewritten input still has to satisfy the tool's own schema.
        const parsed = parseToolArgs(inner.schema, pre.updatedInput);
        if (parsed.ok) {
          actual = parsed.data;
        }
      }
      let result: ToolResult;
      let thrown: unknown;
      try {
        result = await inner.run(actual as never, ctx);
      } catch (err) {
        thrown = err;
        result = { content: messageOf(err), details: { error: messageOf(err) } };
      }
      const post = await runHook(deps, 'PostToolUse', {
        toolName: inner.name,
        toolInput: actual,
        toolResult: result.content,
        toolError: thrown !== undefined,
      });
      if (post.block) {
        throw new Error(`Blocked by a hook: ${post.reason ?? 'no reason given'}`);
      }
      if (post.context) {
        result = { ...result, content: `${result.content}\n\n[hook] ${post.context}` };
      }
      if (thrown !== undefined) {
        throw thrown;
      }
      return result;
    },
  };
}

function hookedRegistry(registry: ToolRegistry, deps: HarnessDeps): ToolRegistry {
  const hooked = new ToolRegistry();
  for (const tool of registry.list()) {
    hooked.register(hookedTool(tool, deps));
  }
  return hooked;
}

function lastUserText(messages: readonly ChatMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role === 'user') {
      return message.content;
    }
  }
  return '';
}

/** Appends hook context to the last user message, leaving the others alone. */
function withContext(messages: readonly ChatMessage[], context: string): ChatMessage[] {
  const out = [...messages];
  for (let i = out.length - 1; i >= 0; i--) {
    const message = out[i];
    if (message.role === 'user') {
      out[i] = { ...message, content: `${message.content}\n\n[context]\n${context}` };
      break;
    }
  }
  return out;
}

function sumUsage(outcome: HarnessOutcome, addition: HarnessOutcome): void {
  outcome.usage.promptTokens = (outcome.usage.promptTokens ?? 0) + (addition.usage.promptTokens ?? 0);
  outcome.usage.completionTokens =
    (outcome.usage.completionTokens ?? 0) + (addition.usage.completionTokens ?? 0);
}

/**
 * The loop with the harness around it: UserPromptSubmit before the model
 * sees the prompt, hooks around every tool call, and a Stop hook that may
 * send the agent back to work. SessionStart and PreCompact belong to the
 * service, which knows when a session opens and when it compacts.
 */
export class LoopHarnessRuntime implements HarnessRuntime {
  async run(messages: readonly ChatMessage[], deps: HarnessDeps): Promise<HarnessOutcome> {
    const promptHook = await runHook(deps, 'UserPromptSubmit', { prompt: lastUserText(messages) });
    if (promptHook.block) {
      const error = `Blocked by a hook: ${promptHook.reason ?? 'no reason given'}`;
      deps.onEvent({ type: 'error', message: error });
      return { steps: [], text: '', toolCalls: [], usage: {}, cancelled: false, error };
    }
    const history = promptHook.context ? withContext(messages, promptHook.context) : [...messages];

    const turnDeps = (overrides: Partial<TurnDeps> = {}): TurnDeps => ({
      settings: {
        baseUrl: deps.settings.baseUrl,
        model: deps.settings.model,
        thinking: deps.settings.thinking,
        temperature: deps.settings.temperature,
        maxTokens: deps.settings.maxTokens,
        timeoutMs: deps.settings.timeoutMs,
        mode: deps.settings.mode,
      },
      messageId: deps.messageId,
      registry: hookedRegistry(deps.registry, deps),
      policy: deps.policy,
      budget: deps.budget,
      apiKey: deps.apiKey,
      token: deps.token,
      workspaceFolders: deps.workspaceFolders,
      trusted: deps.trusted,
      index: deps.index,
      subagents: deps.subagents,
      skills: deps.skills,
      sessions: deps.sessions,
      ui: deps.ui,
      log: (message) => deps.log(message),
      onEvent: (event) => deps.onEvent(event),
      stream: deps.stream,
      ...overrides,
    });

    const outcome: HarnessOutcome = { steps: [], text: '', toolCalls: [], usage: {}, cancelled: false };
    const undos: (() => Promise<void>)[] = [];
    let pass = await runTurn(history, turnDeps());
    let continuations = 0;

    for (;;) {
      outcome.steps.push(...pass.steps);
      outcome.toolCalls.push(...pass.toolCalls);
      sumUsage(outcome, pass);
      outcome.text = pass.text;
      outcome.cancelled = pass.cancelled;
      outcome.error = pass.error;
      if (pass.undoEdits) {
        undos.push(pass.undoEdits);
      }
      if (pass.cancelled || pass.error) {
        break;
      }
      const stop = await runHook(deps, 'Stop', { stopReason: 'the model finished' });
      if (!stop.continue || continuations >= STOP_CONTINUATION_LIMIT) {
        break;
      }
      continuations += 1;
      const note: ChatMessage = {
        role: 'user',
        content: `[hook] The Stop hook asked you to continue: ${stop.reason ?? 'the work is not finished'}`,
      };
      pass = await runTurn([...history, ...stepsToChatMessages(outcome.steps), note], turnDeps());
    }

    if (promptHook.context) {
      outcome.addedContext = promptHook.context;
    }
    if (undos.length > 0) {
      // Later passes unwind first, so overlapping edits restore in order.
      outcome.undoEdits = async () => {
        for (const undo of [...undos].reverse()) {
          await undo();
        }
      };
    }
    return outcome;
  }
}

export type { CancelToken };
