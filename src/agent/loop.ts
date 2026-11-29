import { GlmError, streamChat } from '../core/glmClient';
import type {
  CancelToken,
  ChatMessage,
  ChatToolCall,
  CompletionUsage,
  StreamChatOptions,
  StreamChatResult,
} from '../core/glmClient';
import type { AssistantStep } from '../chat/session';
import type { ToolCallRecord, Usage } from '../chat/types';
import type { CancellationToken } from 'vscode';
import { truncateMiddle } from './budget';
import { parseToolArgs } from './tools';
import type { AppliedEdit, EditJournal, ToolContext, ToolKind } from './tools';
import type { AppliedEditSummary, TurnDeps, TurnEvent, TurnOutcome } from './turn';

/** What the chat shows of a tool result; the model may see more. */
const UI_RESULT_CHARS = 2000;

/** The model's arguments were not usable JSON or did not fit the tool. */
const INVALID_ARGS = 'Invalid arguments';

class Cancelled extends Error {
  constructor() {
    super('cancelled');
    this.name = 'Cancelled';
  }
}

/** Every file one tool call changed, reverted together: the way the tool applied them. */
interface EditGroup {
  edits: AppliedEditSummary[];
  undo(): Promise<void>;
}

/**
 * The edits of one turn, grouped by the undo they share. A tool that applies
 * several files in one call records one edit per file with the same group undo;
 * the journal keeps them together so `undoAll` reverts that call exactly once,
 * in the order the calls happened.
 */
class TurnJournal implements EditJournal {
  /** Groups in the order their first edit was recorded. */
  private readonly groups: EditGroup[] = [];
  private readonly groupByUndo = new Map<AppliedEdit['undo'], EditGroup>();
  /** Every edit in recording order, so a tool run can report the ones it added. */
  private readonly recorded: AppliedEditSummary[] = [];

  get count(): number {
    return this.recorded.length;
  }

  record(edit: AppliedEdit): void {
    const { path, added, removed, created } = edit;
    const summary: AppliedEditSummary = { path, added, removed, created };
    this.recorded.push(summary);
    const group = this.groupByUndo.get(edit.undo);
    if (group) {
      group.edits.push(summary);
      return;
    }
    const fresh: EditGroup = { edits: [summary], undo: edit.undo };
    this.groups.push(fresh);
    this.groupByUndo.set(edit.undo, fresh);
  }

  /** The edits recorded since `mark`, in order. */
  since(mark: number): AppliedEditSummary[] {
    return this.recorded.slice(mark);
  }

  /** Reverts the calls newest first, each group undo once, so overlapping edits unwind. */
  async undoAll(): Promise<void> {
    for (const group of [...this.groups].reverse()) {
      await group.undo();
    }
  }
}

/** What a mode lets the model touch. Ask and restricted workspaces are read-only. */
function allowedKinds(deps: TurnDeps): ToolKind[] {
  if (!deps.trusted) {
    return ['read'];
  }
  if (deps.settings.mode === 'ask') {
    return ['read'];
  }
  return ['read', 'write', 'execute'];
}

/** Everything a tool may touch, built once per turn. */
function buildContext(deps: TurnDeps, journal: EditJournal): ToolContext {
  return {
    workspaceFolders: deps.workspaceFolders,
    trusted: deps.trusted,
    policy: deps.policy,
    // TurnDeps takes the minimal token shape; tools see the VS Code one.
    token: deps.token as unknown as CancellationToken,
    log: (message) => deps.log(message),
    ui: deps.ui,
    index: deps.index,
    subagents: deps.subagents,
    skills: deps.skills,
    sessions: deps.sessions,
    glm: { baseUrl: deps.settings.baseUrl, apiKey: deps.apiKey },
    journal,
  };
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** A promise that rejects when the token cancels, plus the subscription to drop. */
function cancellation(token: CancelToken): { promise: Promise<never>; dispose(): void } {
  let dispose = (): void => undefined;
  const promise = new Promise<never>((_resolve, reject) => {
    const sub = token.onCancellationRequested(() => reject(new Cancelled()));
    dispose = () => {
      if (sub && typeof (sub as { dispose?: () => void }).dispose === 'function') {
        (sub as { dispose: () => void }).dispose();
      }
    };
  });
  return { promise, dispose };
}

/**
 * Awaits `work`, but gives up as soon as the token cancels so one slow tool
 * cannot hold the turn hostage. A tool that ignores its token keeps running;
 * its result is simply never read.
 */
async function untilCancelled<T>(
  work: Promise<T>,
  token: CancelToken
): Promise<{ value: T; cancelled: false } | { cancelled: true }> {
  if (token.isCancellationRequested) {
    void work.catch(() => {}); // abandoned work; its failure is not ours to report
    return { cancelled: true };
  }
  const cancel = cancellation(token);
  try {
    const value = await Promise.race([work, cancel.promise]);
    return { value, cancelled: false };
  } catch (err) {
    if (err instanceof Cancelled || token.isCancellationRequested) {
      return { cancelled: true };
    }
    throw err;
  } finally {
    cancel.dispose();
  }
}

function mergeUsage(total: Usage, step: CompletionUsage): void {
  if (typeof step.promptTokens === 'number') {
    total.promptTokens = (total.promptTokens ?? 0) + step.promptTokens;
  }
  if (typeof step.completionTokens === 'number') {
    total.completionTokens = (total.completionTokens ?? 0) + step.completionTokens;
  }
}

/** The last step that said anything; tool-only steps often have no text. */
function finalText(steps: readonly AssistantStep[]): string {
  for (let i = steps.length - 1; i >= 0; i--) {
    if (steps[i].text) {
      return steps[i].text;
    }
  }
  return '';
}

function stepOf(result: StreamChatResult, records: readonly ToolCallRecord[]): AssistantStep {
  return {
    text: result.text,
    reasoning: result.reasoning || undefined,
    toolCalls: records.map((record) => ({ ...record })),
    finishReason: result.finishReason,
  };
}

/**
 * Streams the model, runs the tools it asks for, feeds the results back, and
 * repeats until the model answers without tools, the step budget runs out, or
 * the token cancels. One step is one model call plus the tools it requested.
 */
export async function runTurn(
  messages: readonly ChatMessage[],
  deps: TurnDeps
): Promise<TurnOutcome> {
  const registry = deps.registry.allow(allowedKinds(deps));
  const definitions = registry.definitions();
  const journal = new TurnJournal();
  const context = buildContext(deps, journal);
  const history: ChatMessage[] = [...messages];
  const steps: AssistantStep[] = [];
  const toolCalls: ToolCallRecord[] = [];
  const usage: Usage = {};

  const emit = (event: TurnEvent): void => deps.onEvent(event);

  const outcome = (cancelled: boolean, error?: string): TurnOutcome => ({
    steps,
    text: finalText(steps),
    toolCalls,
    usage: { ...usage },
    cancelled,
    error,
    // Only a turn that changed something gets an undo; the chat hides the button otherwise.
    ...(journal.count > 0 ? { undoEdits: () => journal.undoAll() } : {}),
  });

  const finish = (
    stepIndex: number,
    record: ToolCallRecord,
    status: 'done' | 'error',
    content: string,
    details?: Record<string, unknown>
  ): void => {
    record.status = status;
    record.result = content;
    record.details = details;
    emit({
      type: 'toolEnd',
      messageId: deps.messageId,
      stepIndex,
      callId: record.id,
      result: truncateMiddle(content, UI_RESULT_CHARS),
      isError: status === 'error',
      details,
    });
  };

  /**
   * Tells the chat which files the tool call just changed. Runs after the tool
   * settled, whether it answered or threw: an edit that landed is undoable
   * even when the tool then failed.
   */
  const reportEdits = (mark: number): void => {
    if (journal.count === mark) {
      return;
    }
    emit({ type: 'edits', messageId: deps.messageId, edits: journal.since(mark) });
  };

  const runCall = async (stepIndex: number, record: ToolCallRecord, call: ChatToolCall): Promise<void> => {
    const tool = registry.get(call.name);
    if (!tool) {
      finish(stepIndex, record, 'error', `Unknown tool "${call.name}".`);
      return;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(call.arguments);
    } catch (err) {
      finish(stepIndex, record, 'error', `${INVALID_ARGS}: ${messageOf(err)}`);
      return;
    }
    const parsed = parseToolArgs(tool.schema, raw);
    if (!parsed.ok) {
      finish(stepIndex, record, 'error', `${INVALID_ARGS}: ${parsed.error}`);
      return;
    }
    const mark = journal.count;
    try {
      // Started inside the promise so a tool that throws before its first await
      // still lands in this catch instead of escaping the loop.
      const ran = await untilCancelled(
        Promise.resolve().then(() => tool.run(parsed.data, context)),
        deps.token
      );
      if (ran.cancelled) {
        return;
      }
      const content = truncateMiddle(ran.value.content ?? '', deps.budget.maxToolResultChars);
      finish(stepIndex, record, 'done', content, ran.value.details);
    } catch (err) {
      if (deps.token.isCancellationRequested) {
        return;
      }
      deps.log(`tool ${call.name} failed: ${messageOf(err)}`);
      // A tool that throws with details (a failed edit, a refused command) keeps them for the chat.
      const details = (err as { details?: Record<string, unknown> }).details;
      finish(stepIndex, record, 'error', messageOf(err), details);
    } finally {
      reportEdits(mark);
    }
  };

  for (let stepIndex = 0; stepIndex < deps.budget.maxSteps; stepIndex++) {
    if (deps.token.isCancellationRequested) {
      return outcome(true);
    }

    const options: StreamChatOptions = {
      baseUrl: deps.settings.baseUrl,
      model: deps.settings.model,
      messages: history,
      tools: definitions.length > 0 ? definitions : undefined,
      thinking: deps.settings.thinking,
      maxTokens: deps.settings.maxTokens,
      temperature: deps.settings.temperature,
      timeoutMs: deps.settings.timeoutMs,
    };

    emit({ type: 'assistantStart', messageId: deps.messageId, stepIndex });

    // Kept for a turn that stops mid-stream: the chat has shown the text, so
    // the record should keep it too.
    let streamedText = '';
    let streamedReasoning = '';
    const stream = deps.stream ?? streamChat;
    let result: StreamChatResult;
    const keepPartial = (): void => {
      if (streamedText || streamedReasoning) {
        steps.push({
          text: streamedText,
          reasoning: streamedReasoning || undefined,
          toolCalls: [],
        });
      }
    };
    try {
      const streamed = await untilCancelled(
        stream(options, deps.apiKey, deps.token, {
          onText: (delta) => {
            streamedText += delta;
            emit({ type: 'textDelta', messageId: deps.messageId, stepIndex, delta });
          },
          onReasoning: (delta) => {
            streamedReasoning += delta;
            emit({ type: 'reasoningDelta', messageId: deps.messageId, stepIndex, delta });
          },
          onUsage: (stepUsage) => {
            const running = { ...usage };
            mergeUsage(running, stepUsage);
            emit({ type: 'usage', messageId: deps.messageId, usage: running });
          },
        }),
        deps.token
      );
      if (streamed.cancelled) {
        keepPartial();
        return outcome(true);
      }
      result = streamed.value;
    } catch (err) {
      if (deps.token.isCancellationRequested) {
        keepPartial();
        return outcome(true);
      }
      const message = err instanceof GlmError ? err.message : `GLM request failed: ${messageOf(err)}`;
      deps.log(`turn: model call failed: ${message}`);
      keepPartial();
      emit({ type: 'error', message });
      return outcome(false, message);
    }
    mergeUsage(usage, result.usage);

    if (result.toolCalls.length === 0) {
      steps.push({
        text: result.text,
        reasoning: result.reasoning || undefined,
        toolCalls: [],
        finishReason: result.finishReason,
      });
      emit({
        type: 'assistantEnd',
        messageId: deps.messageId,
        stepIndex,
        finishReason: result.finishReason,
      });
      return outcome(false);
    }

    const records: ToolCallRecord[] = result.toolCalls.map((call) => ({
      id: call.id,
      name: call.name,
      args: call.arguments,
      status: 'running',
    }));
    for (const record of records) {
      emit({ type: 'toolStart', messageId: deps.messageId, stepIndex, call: record });
    }
    toolCalls.push(...records);

    const parallel = result.toolCalls.every((call) => registry.get(call.name)?.kind === 'read');
    if (parallel) {
      await Promise.all(records.map((record, at) => runCall(stepIndex, record, result.toolCalls[at])));
    } else {
      for (let at = 0; at < records.length; at++) {
        if (deps.token.isCancellationRequested) {
          break;
        }
        await runCall(stepIndex, records[at], result.toolCalls[at]);
      }
    }

    if (deps.token.isCancellationRequested) {
      for (const record of records) {
        if (record.status === 'running') {
          record.status = 'error';
          record.result = '[cancelled]';
        }
      }
      steps.push(stepOf(result, records));
      return outcome(true);
    }

    const assistant: Extract<ChatMessage, { role: 'assistant' }> = {
      role: 'assistant',
      content: result.text,
    };
    if (result.reasoning) {
      assistant.reasoning_content = result.reasoning;
    }
    assistant.tool_calls = result.toolCalls.map((call) => ({
      id: call.id,
      name: call.name,
      arguments: call.arguments,
    }));
    history.push(assistant);
    for (const record of records) {
      history.push({
        role: 'tool',
        tool_call_id: record.id,
        content: record.status === 'error' ? `Error: ${record.result ?? 'the tool failed'}` : record.result ?? '',
      });
    }
    steps.push(stepOf(result, records));
  }

  // The budget ran out while the model was still asking for tools.
  if (steps.length > 0 && steps[steps.length - 1].toolCalls.length > 0) {
    const message = `Stopped after ${deps.budget.maxSteps} tool rounds.`;
    emit({ type: 'notice', message, level: 'warning' });
    return outcome(false, message);
  }
  return outcome(false);
}
