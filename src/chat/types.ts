import { z } from 'zod';

export const positionSchema = z.object({ line: z.number().int(), character: z.number().int() });
export type Position = z.infer<typeof positionSchema>;

/** Something the user pinned to a message: a file, the selection, diagnostics, or the git diff. */
export const attachmentRefSchema = z.object({
  kind: z.enum(['file', 'selection', 'diagnostics', 'git']),
  label: z.string(),
  path: z.string().optional(),
  range: z.object({ start: positionSchema, end: positionSchema }).optional(),
  /** The content as it was when attached, so later turns see the same thing. */
  content: z.string().optional(),
  /** For images: the data URL to show as a thumbnail once `content` holds the description. */
  preview: z.string().optional(),
});
export type AttachmentRef = z.infer<typeof attachmentRefSchema>;

export const usageSchema = z.object({
  promptTokens: z.number().optional(),
  completionTokens: z.number().optional(),
});
export type Usage = z.infer<typeof usageSchema>;

/** One tool call as the chat shows it: what was asked, what came back. */
export const toolCallRecordSchema = z.object({
  id: z.string(),
  name: z.string(),
  /** The arguments exactly as the model wrote them. */
  args: z.string(),
  status: z.enum(['running', 'done', 'error']),
  result: z.string().optional(),
  /** A small structured summary for the UI: paths, counts, a diff. */
  details: z.record(z.string(), z.unknown()).optional(),
});
export type ToolCallRecord = z.infer<typeof toolCallRecordSchema>;

export const planItemSchema = z.object({
  text: z.string(),
  status: z.enum(['pending', 'in_progress', 'done']),
});
export type PlanItem = z.infer<typeof planItemSchema>;

export const quotaWindowSchema = z.object({
  span: z.enum(['fiveHour', 'weekly']),
  unit: z.enum(['credits', 'tokens']),
  percentage: z.number().optional(),
  used: z.number().optional(),
  limit: z.number().optional(),
  resetsAt: z.string().optional(),
});

/** The Coding Plan's remaining quota, read the way Z.AI's console reads it. */
export const quotaInfoSchema = z.object({
  level: z.string().optional(),
  scope: z.enum(['personal', 'team']),
  team: z.string().optional(),
  windows: z.array(quotaWindowSchema),
  checkedAt: z.string(),
  error: z.string().optional(),
});
export type QuotaInfo = z.infer<typeof quotaInfoSchema>;

export const indexStatusSchema = z.object({
  state: z.enum(['off', 'idle', 'indexing', 'ready', 'error']),
  files: z.number().int().optional(),
  chunks: z.number().int().optional(),
  semantic: z.boolean(),
  message: z.string().optional(),
  /** During a crawl: files visited so far and every file found, for a progress bar. */
  indexed: z.number().int().optional(),
  total: z.number().int().optional(),
});
export type IndexStatus = z.infer<typeof indexStatusSchema>;
