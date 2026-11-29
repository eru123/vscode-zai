import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { z } from 'zod';
import type { ChatMessage } from '../core/glmClient';
import type { ChangeSet } from './diff';

/** What an offer is about. `diagnostic` offers come from the editor, not the model. */
export type OfferKind = 'bug' | 'improvement' | 'test' | 'next_step' | 'diagnostic';

/** One piece of help the observer offers, shown as a card in the chat. */
export interface Offer {
  id: string;
  kind: OfferKind;
  title: string;
  detail: string;
  suggestion?: string;
  path?: string;
  line?: number;
  /** 0..1; the gate drops offers below the configured minimum. */
  confidence: number;
  createdAt: number;
}

/** Everything the review model needs about one file. */
export interface ReviewInput {
  path: string;
  languageId: string;
  diff: ChangeSet;
  /** The diagnostics the editor reports for this file, already as text. */
  diagnostics: string[];
  /** Titles of current and recently offered help, so the model does not repeat itself. */
  recentTitles: string[];
}

/** A finding from a whole-working-tree sweep, before it becomes an offer. */
export interface SweepFinding {
  kind: OfferKind;
  title: string;
  detail: string;
  suggestion?: string;
  path?: string;
  line?: number;
  confidence: number;
}

const KINDS = ['bug', 'improvement', 'test', 'next_step'] as const;

const findingSchema = z.object({
  kind: z.enum(KINDS),
  title: z.string().refine((value) => value.trim().length > 0, 'title is required'),
  detail: z.string().refine((value) => value.trim().length > 0, 'detail is required'),
  suggestion: z.string().optional(),
  path: z.string().optional(),
  line: z.number().int().optional(),
  confidence: z.number(),
});

const REVIEW_SYSTEM_PROMPT = `You are ZAI's background reviewer. You watch a developer's edits and only speak up when you can save them time.

You get one file's change (a unified diff) and the diagnostics the editor reports for it. Reply with JSON only: no prose, no markdown fences, nothing before or after the object.

{"offer": true, "kind": "bug" | "improvement" | "test" | "next_step", "title": "<= 60 chars", "detail": "1-3 sentences, concrete, citing the code", "suggestion": "<optional code or exact fix>", "path": "<optional file path>", "line": <optional line number>, "confidence": 0.0}

When there is nothing worth the developer's attention, reply exactly {"offer": false}.

What each kind means:
- "bug": a concrete defect visible in the diff. Null dereference, missing await on a promise, inverted condition, off-by-one, unhandled rejection, resource leak, race, wrong type or shape, secret or injection risk, broken test.
- "improvement": only when the gain is clear and small. Never style, naming or formatting.
- "test": a new function or branch has no test nearby and the diff shows how to test it.
- "next_step": only when strongly implied. A function added but no caller or export wired, a setting added but never read, a rename with a reference left behind.

Rules:
- Never invent code that is not in the diff.
- Do not repeat an offer whose title is in the recent list.
- When the diff is empty, judge only from the diagnostics.
- "confidence" is how sure you are that this is worth the developer's time, from 0 to 1.`;

const SWEEP_SYSTEM_PROMPT = `You are ZAI's background reviewer. You watch a developer's working tree and only speak up when you can save them time.

You get the working-tree diff and a summary of the editor's diagnostics. Reply with JSON only: no prose, no markdown fences, nothing before or after the object.

{"findings": [{"kind": "bug" | "improvement" | "test" | "next_step", "title": "<= 60 chars", "detail": "1-3 sentences, concrete, citing the code", "suggestion": "<optional code or exact fix>", "path": "<optional file path>", "line": <optional line number>, "confidence": 0.0}]}

Return at most 8 findings, bugs first. When there is nothing worth the developer's attention, reply exactly {"findings": []}.

What each kind means:
- "bug": a concrete defect visible in the diff. Null dereference, missing await on a promise, inverted condition, off-by-one, unhandled rejection, resource leak, race, wrong type or shape, secret or injection risk, broken test.
- "improvement": only when the gain is clear and small. Never style, naming or formatting.
- "test": a new function or branch has no test nearby and the diff shows how to test it.
- "next_step": only when strongly implied. A function added but no caller or export wired, a setting added but never read, a rename with a reference left behind.

Rules:
- Never invent code that is not in the diff.
- Do not repeat an offer whose title is in the recent list.
- "confidence" is how sure you are that this is worth the developer's time, from 0 to 1.`;

function recentSection(recentTitles: string[]): string {
  if (recentTitles.length === 0) {
    return 'Recent offers: none.';
  }
  return `Recent offers (do not repeat these):\n${recentTitles
    .map((title) => `- ${title}`)
    .join('\n')}`;
}

/** The system and user messages for reviewing one file's change. */
export function buildReviewMessages(input: ReviewInput): ChatMessage[] {
  const diffSection =
    input.diff.diff.trim().length > 0
      ? `Unified diff:\n${input.diff.diff}`
      : 'No textual diff; new diagnostics below.';
  const diagnostics =
    input.diagnostics.length > 0
      ? `Diagnostics for this file:\n${input.diagnostics.map((line) => `- ${line}`).join('\n')}`
      : 'No diagnostics for this file.';
  const user = [
    `File: ${input.path}`,
    `Language: ${input.languageId}`,
    '',
    diffSection,
    '',
    diagnostics,
    '',
    recentSection(input.recentTitles),
  ].join('\n');
  return [
    { role: 'system', content: REVIEW_SYSTEM_PROMPT },
    { role: 'user', content: user },
  ];
}

/** The system and user messages for a whole-working-tree sweep. */
export function buildSweepMessages(
  diff: string,
  diagnosticsSummary: string,
  recentTitles: string[]
): ChatMessage[] {
  const user = [
    'Working-tree diff:',
    diff,
    '',
    'Diagnostics:',
    diagnosticsSummary,
    '',
    recentSection(recentTitles),
  ].join('\n');
  return [
    { role: 'system', content: SWEEP_SYSTEM_PROMPT },
    { role: 'user', content: user },
  ];
}

/** The first balanced `{...}` in a model answer that parses as a JSON object. */
function firstJsonObject(text: string): Record<string, unknown> | undefined {
  let from = 0;
  while (from < text.length) {
    const start = text.indexOf('{', from);
    if (start < 0) {
      return undefined;
    }
    const end = balancedEnd(text, start);
    if (end < 0) {
      return undefined;
    }
    try {
      const parsed = JSON.parse(text.slice(start, end + 1)) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // prose with braces: keep looking for the real object
    }
    from = start + 1;
  }
  return undefined;
}

/** Index of the `}` that closes the `{` at `start`, honouring strings and escapes. */
function balancedEnd(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, Math.min(1, value));
}

function toOffer(data: z.infer<typeof findingSchema>, now: number): Offer {
  const offer: Offer = {
    id: randomUUID(),
    kind: data.kind,
    title: data.title.trim(),
    detail: data.detail.trim(),
    confidence: clamp01(data.confidence),
    createdAt: now,
  };
  if (data.suggestion !== undefined && data.suggestion.trim().length > 0) {
    offer.suggestion = data.suggestion;
  }
  if (data.path !== undefined && data.path.trim().length > 0) {
    offer.path = data.path.trim();
  }
  if (data.line !== undefined) {
    offer.line = data.line;
  }
  return offer;
}

/**
 * Reads the review model's answer. Accepts the JSON object even when the model
 * wrapped it in fences or prose; returns undefined for `offer: false`, junk,
 * or a payload that breaks the contract.
 */
export function parseOfferResponse(text: string, now: number): Offer | undefined {
  const raw = firstJsonObject(text ?? '');
  if (!raw || raw.offer !== true) {
    return undefined;
  }
  const parsed = findingSchema.safeParse(raw);
  if (!parsed.success) {
    return undefined;
  }
  return toOffer(parsed.data, now);
}

/**
 * Reads a sweep answer: every valid finding becomes an offer, bugs are moved to
 * the front, and at most 8 are kept. Invalid findings are skipped silently.
 */
export function parseSweepResponse(text: string, now: number): Offer[] {
  const raw = firstJsonObject(text ?? '');
  if (!raw || !Array.isArray(raw.findings)) {
    return [];
  }
  const offers: Offer[] = [];
  for (const item of raw.findings) {
    const parsed = findingSchema.safeParse(item);
    if (parsed.success) {
      offers.push(toOffer(parsed.data, now));
    }
  }
  const bugs = offers.filter((offer) => offer.kind === 'bug');
  const rest = offers.filter((offer) => offer.kind !== 'bug');
  return [...bugs, ...rest].slice(0, 8);
}

/**
 * An offer built from diagnostics the editor just reported, without a model
 * call. Undefined when nothing is new.
 */
export function diagnosticOffer(
  path: string,
  languageId: string,
  fresh: { line: number; message: string; source?: string }[],
  now: number
): Offer | undefined {
  if (fresh.length === 0) {
    return undefined;
  }
  const first = fresh[0];
  return {
    id: randomUUID(),
    kind: 'diagnostic',
    title: `New problem in ${basename(path)}:${first.line}`,
    detail: first.source ? `${first.message} (${first.source})` : first.message,
    path,
    line: first.line,
    confidence: 0.95,
    createdAt: now,
  };
}
