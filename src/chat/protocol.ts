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

/**
 * One file a reply changed, as the chat shows it: no undo handle crosses the
 * wire, the whole reply is reverted through `undoTurn` instead.
 */
export const editSummarySchema = z.object({
  path: z.string(),
  added: z.number().int(),
  removed: z.number().int(),
  /** The file did not exist before the reply. */
  created: z.boolean(),
});
export type EditSummary = z.infer<typeof editSummarySchema>;

/** What the background observer offers: a bug, an improvement, a missing test, a likely next step, or a new problem. */
export const offerSchema = z.object({
  id: z.string(),
  kind: z.enum(['bug', 'improvement', 'test', 'next_step', 'diagnostic']),
  title: z.string(),
  detail: z.string(),
  suggestion: z.string().optional(),
  path: z.string().optional(),
  line: z.number().int().optional(),
  confidence: z.number(),
  createdAt: z.number(),
});
export type Offer = z.infer<typeof offerSchema>;

/** The turn events a sub-agent's transcript is made of, nested under its own message. */
export const subagentEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('assistantStart'), messageId: z.string(), stepIndex: z.number().int() }),
  z.object({ type: z.literal('textDelta'), messageId: z.string(), stepIndex: z.number().int(), delta: z.string() }),
  z.object({ type: z.literal('reasoningDelta'), messageId: z.string(), stepIndex: z.number().int(), delta: z.string() }),
  z.object({ type: z.literal('toolStart'), messageId: z.string(), stepIndex: z.number().int(), call: toolCallRecordSchema }),
  z.object({
    type: z.literal('toolEnd'),
    messageId: z.string(),
    stepIndex: z.number().int(),
    callId: z.string(),
    result: z.string(),
    isError: z.boolean(),
    details: z.record(z.string(), z.unknown()).optional(),
  }),
]);
export type SubagentEvent = z.infer<typeof subagentEventSchema>;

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
  /** The background observer's switch and the offers waiting for a decision. */
  watch: z.boolean().optional(),
  watching: z.number().int().optional(),
  offers: z.array(offerSchema).optional(),
  /** For the composer and the empty state: problems in the active file, and its selection. */
  activeFileDiagnostics: z.number().int().optional(),
  selection: z.object({ path: z.string(), label: z.string() }).nullable().optional(),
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
  /** Files a reply changed so far; sent after each tool that wrote something, so the card grows as the reply does. */
  z.object({ type: z.literal('changes'), messageId: z.string(), edits: z.array(editSummarySchema) }),
  /** The reply's changes were reverted (or nothing was left to revert); the card goes away. */
  z.object({ type: z.literal('changesUndone'), messageId: z.string() }),
  z.object({
    type: z.literal('turnEnd'),
    messageId: z.string().optional(),
    error: z.string().optional(),
    cancelled: z.boolean().optional(),
  }),
  z.object({ type: z.literal('question'), id: z.string(), question: z.string(), options: z.array(z.string()).optional() }),
  z.object({ type: z.literal('questionResolved'), id: z.string() }),
  z.object({ type: z.literal('confirmRequest'), id: z.string(), message: z.string() }),
  z.object({ type: z.literal('confirmResolved'), id: z.string() }),
  z.object({ type: z.literal('plan'), items: z.array(planItemSchema) }),
  z.object({ type: z.literal('notice'), message: z.string(), level: z.enum(['info', 'warning', 'error']) }),
  z.object({ type: z.literal('attachment'), attachment: attachmentRefSchema }),
  z.object({ type: z.literal('quota'), quota: quotaInfoSchema.nullable() }),
  z.object({ type: z.literal('indexStatus'), status: indexStatusSchema }),
  /** A hook ran at one of the harness's hook points. */
  z.object({
    type: z.literal('hookEvent'),
    event: z.string(),
    status: z.enum(['running', 'allowed', 'blocked', 'failed']),
    detail: z.string().optional(),
  }),
  /** A sub-agent started; wait says whether the reply waited for it or moved on. */
  z.object({
    type: z.literal('subagentStart'),
    agentId: z.string(),
    name: z.string(),
    prompt: z.string(),
    wait: z.boolean(),
  }),
  /** One event from a sub-agent's own transcript. */
  z.object({
    type: z.literal('subagentProgress'),
    agentId: z.string(),
    name: z.string(),
    event: subagentEventSchema,
  }),
  z.object({
    type: z.literal('subagentEnd'),
    agentId: z.string(),
    name: z.string(),
    report: z.string(),
    cancelled: z.boolean(),
    error: z.string().optional(),
  }),
  /** The background observer has something to offer. */
  z.object({ type: z.literal('offer'), offer: offerSchema }),
  z.object({ type: z.literal('offerRemoved'), id: z.string() }),
  z.object({ type: z.literal('offersReset'), offers: z.array(offerSchema) }),
  z.object({ type: z.literal('watchStatus'), enabled: z.boolean(), watching: z.number().int() }),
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
  /** Reverts every file one reply changed, as a single editor undo. */
  z.object({ type: z.literal('undoTurn'), messageId: z.string() }),
  z.object({ type: z.literal('openFile'), path: z.string(), line: z.number().int().optional() }),
  z.object({ type: z.literal('exportSession'), id: z.string() }),
  z.object({ type: z.literal('refreshQuota') }),
  z.object({ type: z.literal('rebuildIndex') }),
  /** Acts on an offer from the background observer. */
  z.object({
    type: z.literal('offerAct'),
    id: z.string().optional(),
    action: z.enum(['apply', 'dismiss', 'dismissAll']),
  }),
  z.object({ type: z.literal('setWatch'), enabled: z.boolean() }),
  /** Opens the extension's settings page. */
  z.object({ type: z.literal('openSettings') }),
  /** Shows a proposed file against the real one in the diff editor. */
  z.object({ type: z.literal('openDiff'), path: z.string(), content: z.string() }),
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
