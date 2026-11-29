import type { ChatToolCall, CompletionUsage } from './glmClient';

export interface StreamOutcome {
  text?: string;
  reasoning?: string;
  usage?: CompletionUsage;
  /** Set when the payload carried an error object instead of a choice. */
  error?: { message: string; code?: string };
}

interface ToolCallDelta {
  index?: number;
  id?: string;
  function?: { name?: string; arguments?: string };
}

interface StreamPayload {
  error?: { message?: string; code?: string | number };
  choices?: {
    delta?: { content?: unknown; reasoning_content?: unknown; tool_calls?: ToolCallDelta[] };
    finish_reason?: string | null;
  }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

interface ToolCallDraft {
  id: string;
  name: string;
  arguments: string;
}

/** Text from a content field, which may be a string or a list of parts. */
function textOf(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  if (Array.isArray(value)) {
    return value
      .map((part) =>
        part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string'
          ? (part as { text: string }).text
          : ''
      )
      .join('');
  }
  return '';
}

/**
 * Folds GLM's streamed chat chunks into one answer: text, thinking, tool
 * calls assembled from fragments keyed by their index, usage and the finish
 * reason. The same accumulator works whether or not tools were offered.
 */
export class ChatStreamAccumulator {
  private readonly textParts: string[] = [];
  private readonly reasoningParts: string[] = [];
  private readonly drafts = new Map<number, ToolCallDraft>();
  private usageValue: CompletionUsage = {};
  private finish: string | undefined;

  /** Feed one decoded stream payload; what it added is returned for the UI. */
  push(payload: unknown): StreamOutcome {
    const value = (payload ?? {}) as StreamPayload;
    if (value.error) {
      return {
        error: {
          message: value.error.message ?? 'the model reported an error',
          code: value.error.code === undefined ? undefined : String(value.error.code),
        },
      };
    }
    const outcome: StreamOutcome = {};
    const choice = value.choices?.[0];
    const delta = choice?.delta;

    const content = textOf(delta?.content);
    if (content) {
      this.textParts.push(content);
      outcome.text = content;
    }
    const reasoning = textOf(delta?.reasoning_content);
    if (reasoning) {
      this.reasoningParts.push(reasoning);
      outcome.reasoning = reasoning;
    }
    if (Array.isArray(delta?.tool_calls)) {
      for (const call of delta.tool_calls) {
        if (!call) {
          continue;
        }
        const index = typeof call.index === 'number' ? call.index : 0;
        const draft = this.drafts.get(index) ?? { id: '', name: '', arguments: '' };
        if (call.id) {
          draft.id = call.id;
        }
        // The name arrives once; the arguments arrive as fragments to concatenate.
        if (call.function?.name) {
          draft.name += call.function.name;
        }
        if (call.function?.arguments) {
          draft.arguments += call.function.arguments;
        }
        this.drafts.set(index, draft);
      }
    }
    if (typeof choice?.finish_reason === 'string') {
      this.finish = choice.finish_reason;
    }
    if (value.usage) {
      if (typeof value.usage.prompt_tokens === 'number') {
        this.usageValue.promptTokens = value.usage.prompt_tokens;
      }
      if (typeof value.usage.completion_tokens === 'number') {
        this.usageValue.completionTokens = value.usage.completion_tokens;
      }
      outcome.usage = { ...this.usageValue };
    }
    return outcome;
  }

  get text(): string {
    return this.textParts.join('');
  }

  get reasoning(): string {
    return this.reasoningParts.join('');
  }

  get finishReason(): string | undefined {
    return this.finish;
  }

  get usage(): CompletionUsage {
    return { ...this.usageValue };
  }

  /** Tool calls in the order the model issued them; a call with no id gets a stable one. */
  get toolCalls(): ChatToolCall[] {
    return [...this.drafts.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([index, draft]) => ({
        id: draft.id || `call_${index}`,
        name: draft.name,
        arguments: draft.arguments,
      }));
  }
}
