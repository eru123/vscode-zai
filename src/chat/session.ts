import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { ChatMessage } from '../core/glmClient';
import { attachmentRefSchema, toolCallRecordSchema, usageSchema } from './types';

export const chatModeSchema = z.enum(['ask', 'agent']);
export type ChatMode = z.infer<typeof chatModeSchema>;

/**
 * One model call within an assistant turn. A turn that used tools has a
 * step per round: the first ends in tool calls, the next starts from their
 * results, and so on until the model answers.
 */
export const assistantStepSchema = z.object({
  text: z.string(),
  reasoning: z.string().optional(),
  toolCalls: z.array(toolCallRecordSchema),
  finishReason: z.string().optional(),
});
export type AssistantStep = z.infer<typeof assistantStepSchema>;

export const userMessageSchema = z.object({
  id: z.string(),
  role: z.literal('user'),
  /** Who wrote it: the user, a sub-agent reporting back, or the harness itself. */
  origin: z.enum(['user', 'subagent', 'system']).optional(),
  text: z.string(),
  attachments: z.array(attachmentRefSchema),
  createdAt: z.number(),
});
export type UserMessage = z.infer<typeof userMessageSchema>;

export const assistantMessageSchema = z.object({
  id: z.string(),
  role: z.literal('assistant'),
  steps: z.array(assistantStepSchema),
  usage: usageSchema.optional(),
  error: z.string().optional(),
  cancelled: z.boolean().optional(),
  /** The model and mode that produced the reply, for its meta line. */
  model: z.string().optional(),
  mode: chatModeSchema.optional(),
  createdAt: z.number(),
});
export type AssistantMessage = z.infer<typeof assistantMessageSchema>;

export const messageSchema = z.discriminatedUnion('role', [userMessageSchema, assistantMessageSchema]);
export type Message = z.infer<typeof messageSchema>;

export const sessionSchema = z.object({
  id: z.string(),
  title: z.string(),
  createdAt: z.number(),
  updatedAt: z.number(),
  mode: chatModeSchema,
  model: z.string(),
  messages: z.array(messageSchema),
});
export type Session = z.infer<typeof sessionSchema>;

export const sessionSummarySchema = z.object({
  id: z.string(),
  title: z.string(),
  updatedAt: z.number(),
  mode: chatModeSchema,
});
export type SessionSummary = z.infer<typeof sessionSummarySchema>;

export function newSession(mode: ChatMode, model: string): Session {
  const now = Date.now();
  return { id: randomUUID(), title: 'New chat', createdAt: now, updatedAt: now, mode, model, messages: [] };
}

export function summarize(session: Session): SessionSummary {
  return { id: session.id, title: session.title, updatedAt: session.updatedAt, mode: session.mode };
}

export function summarizeAll(sessions: readonly Session[]): SessionSummary[] {
  return sessions.map(summarize).sort((a, b) => b.updatedAt - a.updatedAt);
}

function fence(label: string, content: string | undefined): string {
  if (!content) {
    return `\n\n# ${label}`;
  }
  return `\n\n# ${label}\n\`\`\`\n${content}\n\`\`\``;
}

/** The user's text with its attachments laid out for the model. */
export function renderUserMessage(message: UserMessage): string {
  let out = message.text;
  for (const attachment of message.attachments) {
    out += fence(attachment.label, attachment.content);
  }
  return out;
}

/**
 * The session as the model sees it: one assistant message per step, each
 * followed by the tool results it asked for. The system prompt is the
 * caller's to prepend.
 */
export function toChatMessages(session: Session): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const message of session.messages) {
    if (message.role === 'user') {
      out.push({ role: 'user', content: renderUserMessage(message) });
      continue;
    }
    for (const step of message.steps) {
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
  }
  return out;
}
