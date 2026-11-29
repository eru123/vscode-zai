import { z } from 'zod';
import { truncateMiddle } from '../agent/budget';
import { defineTool, type SessionSearch, type Tool, type ToolResult } from '../agent/tools';
import type { Message, Session } from '../chat/session';

/** One past session that matched, with the part of it that matched best. */
export interface SessionHit {
  id: string;
  title: string;
  excerpt: string;
}

export interface SearchSessionsOptions {
  /** The session the model is in now; it is never returned. */
  excludeId?: string;
  /** Budget for the quoted message text in an excerpt. Default 400. */
  maxExcerptChars?: number;
}

export const DEFAULT_MAX_EXCERPT_CHARS = 400;
export const DEFAULT_RECALL_LIMIT = 3;

/** A term in a user message counts for this much; an assistant term counts 1. */
const USER_WEIGHT = 2;
const ASSISTANT_WEIGHT = 1;

function errorResult(message: string, extra: Record<string, unknown> = {}): ToolResult {
  return { content: message, details: { error: message, ...extra } };
}

/** The query as lower-case terms; anything that splits on whitespace is a term. */
function termsOf(query: string): string[] {
  return query
    .toLowerCase()
    .split(/\s+/)
    .map((term) => term.trim())
    .filter((term) => term.length > 0);
}

/** How often `term` occurs in `text`, by substring match on both sides lower-cased. */
function occurrences(text: string, term: string): number {
  let count = 0;
  let at = text.indexOf(term);
  while (at !== -1) {
    count += 1;
    at = text.indexOf(term, at + term.length);
  }
  return count;
}

/** The texts one message contributes, each with the weight its role carries. */
function messageTexts(message: Message): { text: string; weight: number }[] {
  if (message.role === 'user') {
    return message.text ? [{ text: message.text, weight: USER_WEIGHT }] : [];
  }
  return message.steps
    .map((step) => step.text)
    .filter((text) => text.length > 0)
    .map((text) => ({ text, weight: ASSISTANT_WEIGHT }));
}

function excerptOf(session: Session, text: string, maxExcerptChars: number): string {
  const attribution = `(${session.title}, ${session.messages.length} messages)`;
  const budget = Math.max(0, maxExcerptChars);
  return `${truncateMiddle(text.trim(), budget)}\n\n${attribution}`;
}

/**
 * Keyword search over past sessions. Each term occurrence in a message counts,
 * twice over in a user message; a session's score is the sum over its
 * messages. The top `limit` sessions come back by score, newest first on a
 * tie, each with its best-scoring message clipped for the excerpt.
 */
export function searchSessions(
  sessions: readonly Session[],
  query: string,
  limit: number,
  opts: SearchSessionsOptions = {}
): SessionHit[] {
  const terms = termsOf(query);
  if (terms.length === 0 || limit <= 0) {
    return [];
  }
  const maxExcerptChars = opts.maxExcerptChars ?? DEFAULT_MAX_EXCERPT_CHARS;
  const scored: { session: Session; score: number; best: string }[] = [];

  for (const session of sessions) {
    if (opts.excludeId !== undefined && session.id === opts.excludeId) {
      continue;
    }
    let score = 0;
    let best = '';
    let bestScore = 0;
    for (const message of session.messages) {
      for (const { text, weight } of messageTexts(message)) {
        const lowered = text.toLowerCase();
        const messageScore = terms.reduce((sum, term) => sum + occurrences(lowered, term), 0) * weight;
        score += messageScore;
        if (messageScore > bestScore) {
          bestScore = messageScore;
          best = text;
        }
      }
    }
    if (score > 0) {
      scored.push({ session, score, best });
    }
  }

  scored.sort((a, b) => b.score - a.score || b.session.updatedAt - a.session.updatedAt);
  return scored.slice(0, limit).map(({ session, best }) => ({
    id: session.id,
    title: session.title,
    excerpt: excerptOf(session, best, maxExcerptChars),
  }));
}

/**
 * A SessionSearch over sessions the host reloads on every call, so turns that
 * landed since the last recall are visible. `excludeId` is read per call, so
 * the current session can change between calls.
 */
export function createSessionSearch(
  load: () => Promise<Session[]>,
  opts: { excludeId?: () => string | undefined; maxExcerptChars?: number } = {}
): SessionSearch {
  return {
    search: async (query, limit) =>
      searchSessions(await load(), query, limit, {
        excludeId: opts.excludeId?.(),
        maxExcerptChars: opts.maxExcerptChars,
      }),
  };
}

/**
 * `recall_sessions`: looks through the user's other chats in this workspace
 * for earlier conclusions and decisions, and returns them as clipped excerpts.
 */
export function createRecallTool(): Tool {
  return defineTool({
    name: 'recall_sessions',
    kind: 'read',
    description:
      'Search your other chat sessions in this workspace for earlier conclusions, ' +
      'decisions or context. Returns clipped excerpts.',
    schema: z.object({
      query: z.string().describe('Keywords to look for in past conversations'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(10)
        .optional()
        .describe(`Most sessions to return; default ${DEFAULT_RECALL_LIMIT}`),
    }),
    run: async (args, ctx) => {
      if (!ctx.sessions) {
        return errorResult('Session recall is not available.');
      }
      const hits = await ctx.sessions.search(args.query, args.limit ?? DEFAULT_RECALL_LIMIT);
      if (hits.length === 0) {
        return { content: `No past sessions matched "${args.query}".`, details: { hits: [] } };
      }
      return {
        content: hits.map((hit) => `## ${hit.title}\n${hit.excerpt}`).join('\n\n'),
        details: { hits: hits.map(({ id, title }) => ({ id, title })) },
      };
    },
  });
}
