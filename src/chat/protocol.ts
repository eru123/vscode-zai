import { z } from 'zod';
import {
  attachmentRefSchema,
  indexStatusSchema,
  planItemSchema,
  quotaInfoSchema,
  toolCallRecordSchema,
  usageSchema,
} from './types';
import { chatModeSchema, messageSchema, sessionSchema, sessionSummarySchema } from './session';

/** Everything the webview needs to render: the open session, the list, the knobs. */
export const chatStateSchema = z.object({
  session: sessionSchema,
  sessions: z.array(sessionSummarySchema),
  mode: chatModeSchema,
  model: z.string(),
  models: z.array(z.string()),
  apiKeySet: z.boolean(),
  trusted: z.boolean(),
  quota: quotaInfoSchema.nullable().optional(),
  index: indexStatusSchema,
  /** Slash commands from .zai/prompts, without the leading slash. */
  customCommands: z.array(z.string()),
  busy: z.boolean(),
});
export type ChatState = z.infer<typeof chatStateSchema>;

/**
 * Messages the extension host sends to the chat webview. The host is the
 * source of truth: after a reload the webview asks for state and receives a
 * snapshot, then deltas from there.
 */
export const hostMessage = z.discriminatedUnion('type', [
  z.object({ type: z.literal('hello'), name: z.string() }),
  z.object({ type: z.literal('state'), state: chatStateSchema }),
  z.object({ type: z.literal('turnStart'), message: messageSchema }),
  z.object({ type: z.literal('assistantStart'), messageId: z.string(), stepIndex: z.number().int() }),
  z.object({ type: z.literal('textDelta'), messageId: z.string(), stepIndex: z.number().int(), delta: z.string() }),
  z.object({
    type: z.literal('reasoningDelta'),
    messageId: z.string(),
    stepIndex: z.number().int(),
    delta: z.string(),
  }),
  z.object({
    type: z.literal('toolStart'),
    messageId: z.string(),
    stepIndex: z.number().int(),
    call: toolCallRecordSchema,
  }),
  z.object({
    type: z.literal('toolEnd'),
    messageId: z.string(),
    stepIndex: z.number().int(),
    callId: z.string(),
    result: z.string(),
    isError: z.boolean(),
    details: z.record(z.string(), z.unknown()).optional(),
  }),
  z.object({ type: z.literal('usage'), messageId: z.string(), usage: usageSchema }),
  z.object({
    type: z.literal('turnEnd'),
    messageId: z.string().optional(),
    error: z.string().optional(),
    cancelled: z.boolean().optional(),
  }),
  z.object({ type: z.literal('question'), id: z.string(), question: z.string(), options: z.array(z.string()).optional() }),
  z.object({ type: z.literal('questionResolved'), id: z.string() }),
  z.object({ type: z.literal('confirmRequest'), id: z.string(), message: z.string() }),
  z.object({ type: z.literal('plan'), items: z.array(planItemSchema) }),
  z.object({ type: z.literal('notice'), message: z.string(), level: z.enum(['info', 'warning', 'error']) }),
  z.object({ type: z.literal('attachment'), attachment: attachmentRefSchema }),
  z.object({ type: z.literal('quota'), quota: quotaInfoSchema.nullable() }),
  z.object({ type: z.literal('indexStatus'), status: indexStatusSchema }),
]);
export type HostMessage = z.infer<typeof hostMessage>;

/** Messages the chat webview sends to the extension host. */
export const uiMessage = z.discriminatedUnion('type', [
  z.object({ type: z.literal('ready') }),
  z.object({ type: z.literal('send'), text: z.string(), attachments: z.array(attachmentRefSchema).default([]) }),
  z.object({ type: z.literal('stop') }),
  z.object({ type: z.literal('newSession') }),
  z.object({ type: z.literal('openSession'), id: z.string() }),
  z.object({ type: z.literal('deleteSession'), id: z.string() }),
  z.object({ type: z.literal('renameSession'), id: z.string(), title: z.string() }),
  z.object({ type: z.literal('setMode'), mode: chatModeSchema }),
  z.object({ type: z.literal('setModel'), model: z.string() }),
  z.object({ type: z.literal('pickFile') }),
  z.object({ type: z.literal('requestApiKey') }),
  z.object({ type: z.literal('answer'), id: z.string(), text: z.string() }),
  z.object({ type: z.literal('confirmReply'), id: z.string(), ok: z.boolean() }),
  z.object({ type: z.literal('openFile'), path: z.string(), line: z.number().int().optional() }),
  z.object({ type: z.literal('exportSession'), id: z.string() }),
  z.object({ type: z.literal('refreshQuota') }),
  z.object({ type: z.literal('rebuildIndex') }),
]);
export type UiMessage = z.infer<typeof uiMessage>;

export function parseHostMessage(value: unknown): HostMessage | undefined {
  const parsed = hostMessage.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

export function parseUiMessage(value: unknown): UiMessage | undefined {
  const parsed = uiMessage.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}
