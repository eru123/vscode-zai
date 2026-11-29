import type { ChatMessage } from '../core/glmClient';

/** Rough token estimate: about four characters per token for code and prose. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

function messageChars(message: ChatMessage): number {
  // A few characters of role and framing overhead per message.
  let size = message.content.length + 8;
  if (message.role === 'assistant') {
    if (message.reasoning_content) {
      size += message.reasoning_content.length;
    }
    for (const call of message.tool_calls ?? []) {
      size += call.name.length + call.arguments.length;
    }
  }
  return size;
}

/** The tokens a conversation would cost before the model answers. */
export function estimateMessagesTokens(messages: readonly ChatMessage[]): number {
  let tokens = 0;
  for (const message of messages) {
    tokens += estimateTokens('') + Math.ceil(messageChars(message) / 4);
  }
  return tokens;
}

export interface Budget {
  /** Tool rounds one turn may take before the loop stops. */
  maxSteps: number;
  /** Conversation size that triggers compaction. */
  contextTokens: number;
  /** Longest tool result handed to the model. */
  maxToolResultChars: number;
}

export const DEFAULT_BUDGET: Budget = {
  maxSteps: 25,
  contextTokens: 100_000,
  maxToolResultChars: 20_000,
};

/**
 * Keeps the head and the tail of a long tool result and drops the middle,
 * where the noise of a big listing usually sits.
 */
export function truncateMiddle(text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text;
  }
  const head = Math.ceil(maxChars * 0.7);
  const tail = maxChars - head;
  const omitted = text.length - maxChars;
  return `${text.slice(0, head)}\n... [${omitted} characters truncated] ...\n${text.slice(text.length - tail)}`;
}
