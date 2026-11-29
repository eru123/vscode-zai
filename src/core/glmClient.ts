import { ChatStreamAccumulator } from './chatStream';
import { SseParser } from './sse';

export class GlmError extends Error {
  constructor(
    message: string,
    public readonly status?: number
  ) {
    super(message);
    this.name = 'GlmError';
  }
}

/** A tool the model may call, in the OpenAI protocol shape GLM accepts. */
export interface ChatToolDefinition {
  name: string;
  description: string;
  /** JSON Schema for the arguments object. */
  parameters: Record<string, unknown>;
}

/** One call the model asked for. `arguments` is the raw JSON string. */
export interface ChatToolCall {
  id: string;
  name: string;
  arguments: string;
}

export type ChatMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string }
  | {
      role: 'assistant';
      content: string;
      /** Thinking the model produced, sent back so a tool-call turn keeps its chain. */
      reasoning_content?: string;
      tool_calls?: ChatToolCall[];
    }
  | { role: 'tool'; tool_call_id: string; content: string };

export interface CompletionOptions {
  baseUrl: string;
  model: string;
  messages: ChatMessage[];
  maxTokens: number;
  temperature: number;
  disableThinking: boolean;
  timeoutMs: number;
}

export interface CompletionUsage {
  promptTokens?: number;
  completionTokens?: number;
}

/** The least a cancellation source needs; VS Code's CancellationToken satisfies it. */
export type CancelToken = {
  readonly isCancellationRequested: boolean;
  onCancellationRequested(cb: () => void): unknown;
};

interface ChatResponse {
  choices?: { message?: { content?: string | { text?: string }[] } }[];
  error?: { message?: string; code?: string };
  message?: string;
  request_id?: string;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

function describeStatus(status: number, detail: string): string {
  if (status === 401 || status === 403) {
    return `API key rejected (${status}). Check the key and that it belongs to the configured endpoint. ${detail}`;
  }
  if (status === 429) {
    return `Rate limited or the model is not part of your plan (429). ${detail}`;
  }
  return `GLM request failed with HTTP ${status}. ${detail}`;
}

function flattenContent(content: string | { text?: string }[] | undefined): string {
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    return content.map((part) => part.text ?? '').join('');
  }
  return '';
}

/** Headers every request to the chat endpoint carries. */
function headers(apiKey: string): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${apiKey}`,
  };
}

/**
 * Messages as the protocol wants them. Tool calls are held flat in memory
 * (name and arguments beside the id) but must go out nested, with the type
 * named; Z.AI answers a flat echo with "Tool type cannot be empty".
 */
export function toWireMessages(messages: readonly ChatMessage[]): Record<string, unknown>[] {
  return messages.map((message) => {
    if (message.role === 'assistant' && message.tool_calls && message.tool_calls.length > 0) {
      return {
        ...message,
        tool_calls: message.tool_calls.map((call) => ({
          id: call.id,
          type: 'function',
          function: { name: call.name, arguments: call.arguments },
        })),
      };
    }
    return { ...message };
  });
}

/** The error an HTTP failure turned into, read from the body when it is JSON. */
async function httpError(res: Response): Promise<GlmError> {
  const raw = await res.text();
  let parsed: ChatResponse | undefined;
  try {
    parsed = raw ? (JSON.parse(raw) as ChatResponse) : undefined;
  } catch {
    // non-JSON body, handled below through the status code
  }
  const detail =
    parsed?.error?.message ?? parsed?.message ?? raw.slice(0, 200) ?? res.statusText;
  return new GlmError(describeStatus(res.status, detail), res.status);
}

/** The error a transport failure or a cancellation turned into. */
function transportError(err: unknown, token: CancelToken, timeoutMs: number): unknown {
  if (err instanceof GlmError) {
    return err;
  }
  if (token.isCancellationRequested) {
    return err; // caller filters cancellations by the token, keep it simple
  }
  if (err instanceof Error && err.name === 'AbortError') {
    return new GlmError(`GLM request timed out after ${timeoutMs}ms`);
  }
  return new GlmError(`GLM request failed: ${err instanceof Error ? err.message : String(err)}`);
}

function disposeSubscription(sub: unknown): void {
  if (sub && typeof (sub as { dispose?: () => void }).dispose === 'function') {
    (sub as { dispose: () => void }).dispose();
  }
}

/**
 * One chat completion round trip against an OpenAI-protocol endpoint.
 * Cancels with the token, times out on its own, and never leaks the key into
 * error messages or logs.
 */
export async function requestCompletion(
  opts: CompletionOptions,
  apiKey: string,
  token: CancelToken
): Promise<{ text: string; usage: CompletionUsage }> {
  const controller = new AbortController();
  const cancelSub = token.onCancellationRequested(() => controller.abort());
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs);

  const body: Record<string, unknown> = {
    model: opts.model,
    messages: toWireMessages(opts.messages),
    max_tokens: opts.maxTokens,
    temperature: opts.temperature,
    stream: false,
  };
  if (opts.disableThinking) {
    body.thinking = { type: 'disabled' };
  }

  try {
    const res = await fetch(`${opts.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: headers(apiKey),
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    if (!res.ok) {
      throw await httpError(res);
    }
    const parsed = (await res.json()) as ChatResponse;
    const text = flattenContent(parsed?.choices?.[0]?.message?.content);
    return {
      text,
      usage: {
        promptTokens: parsed?.usage?.prompt_tokens,
        completionTokens: parsed?.usage?.completion_tokens,
      },
    };
  } catch (err) {
    throw transportError(err, token, opts.timeoutMs);
  } finally {
    clearTimeout(timer);
    disposeSubscription(cancelSub);
  }
}

export interface StreamChatOptions {
  baseUrl: string;
  model: string;
  messages: ChatMessage[];
  tools?: ChatToolDefinition[];
  /** Ask the model to think before it answers. */
  thinking?: boolean;
  maxTokens: number;
  temperature: number;
  timeoutMs: number;
}

export interface StreamChatHandlers {
  onText?: (delta: string) => void;
  onReasoning?: (delta: string) => void;
  /** Called once, after the stream ends, with every call the model made. */
  onToolCalls?: (calls: ChatToolCall[]) => void;
  onUsage?: (usage: CompletionUsage) => void;
}

export interface StreamChatResult {
  text: string;
  reasoning: string;
  toolCalls: ChatToolCall[];
  usage: CompletionUsage;
  finishReason?: string;
}

/**
 * A streamed chat completion: text and thinking arrive as deltas, tool
 * calls are assembled from fragments, and the whole answer is returned at
 * the end. Cancels and times out like requestCompletion.
 */
export async function streamChat(
  opts: StreamChatOptions,
  apiKey: string,
  token: CancelToken,
  handlers: StreamChatHandlers = {}
): Promise<StreamChatResult> {
  const controller = new AbortController();
  const cancelSub = token.onCancellationRequested(() => controller.abort());
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs);

  const body: Record<string, unknown> = {
    model: opts.model,
    messages: toWireMessages(opts.messages),
    max_tokens: opts.maxTokens,
    temperature: opts.temperature,
    stream: true,
    thinking: { type: opts.thinking ? 'enabled' : 'disabled' },
  };
  if (opts.tools && opts.tools.length > 0) {
    body.tools = opts.tools.map((tool) => ({ type: 'function', function: tool }));
    body.tool_choice = 'auto';
    // Tool-call arguments stream as fragments instead of arriving in one piece.
    body.tool_stream = true;
  }

  try {
    const res = await fetch(`${opts.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: headers(apiKey),
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!res.ok) {
      throw await httpError(res);
    }
    if (!res.body) {
      throw new GlmError('GLM returned an empty stream.');
    }

    const acc = new ChatStreamAccumulator();
    const parser = new SseParser();
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let done = false;
    while (!done) {
      const { value, done: ended } = await reader.read();
      if (ended) {
        break;
      }
      for (const event of parser.push(decoder.decode(value, { stream: true }))) {
        if (event.data === '[DONE]') {
          done = true;
          break;
        }
        let payload: unknown;
        try {
          payload = JSON.parse(event.data);
        } catch {
          continue; // a keep-alive or a line that is not JSON
        }
        const outcome = acc.push(payload);
        if (outcome.error) {
          throw new GlmError(`GLM stream error: ${outcome.error.message}`);
        }
        if (outcome.text) {
          handlers.onText?.(outcome.text);
        }
        if (outcome.reasoning) {
          handlers.onReasoning?.(outcome.reasoning);
        }
        if (outcome.usage) {
          handlers.onUsage?.(outcome.usage);
        }
      }
    }
    // Release the connection when [DONE] arrived before the socket closed.
    await reader.cancel().catch(() => undefined);

    const toolCalls = acc.toolCalls;
    if (toolCalls.length > 0) {
      handlers.onToolCalls?.(toolCalls);
    }
    return {
      text: acc.text,
      reasoning: acc.reasoning,
      toolCalls,
      usage: acc.usage,
      finishReason: acc.finishReason,
    };
  } catch (err) {
    throw transportError(err, token, opts.timeoutMs);
  } finally {
    clearTimeout(timer);
    disposeSubscription(cancelSub);
  }
}
