import type { ChatMessage } from '../core/glmClient';
import { estimateMessagesTokens } from '../agent/budget';
import { toChatMessages, type Message, type Session } from './session';

export const DEFAULT_KEEP_RECENT_TURNS = 4;
const MAX_SUMMARY_WORDS = 400;

/** Whether the conversation has outgrown the context budget. */
export function shouldCompact(messages: readonly ChatMessage[], budgetTokens: number): boolean {
  return estimateMessagesTokens(messages) > budgetTokens;
}

/**
 * Splits a session at a turn boundary: the most recent `keepRecentTurns`
 * user turns stay in `recent`, everything before them goes to `older`.
 */
export function splitForCompaction(
  session: Session,
  keepRecentTurns = DEFAULT_KEEP_RECENT_TURNS
): { older: Message[]; recent: Message[] } {
  const messages = session.messages;
  const userIndices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    if (messages[i].role === 'user') {
      userIndices.push(i);
    }
  }
  if (userIndices.length <= keepRecentTurns) {
    return { older: [], recent: [...messages] };
  }
  const cut = userIndices[userIndices.length - keepRecentTurns];
  return { older: messages.slice(0, cut), recent: messages.slice(cut) };
}

/**
 * The request sent to the fast model: a dense summary of the earlier
 * conversation, to stand in for it on later turns.
 */
export function compactionRequest(older: readonly Message[]): ChatMessage[] {
  const transcript = toChatMessages({ ...sessionShell, messages: [...older] })
    .map((message) => `${message.role.toUpperCase()}:\n${message.content}`)
    .join('\n\n');
  const content = [
    'Summarize the earlier part of this coding conversation for the assistant that will continue it.',
    `Write a dense summary of at most ${MAX_SUMMARY_WORDS} words covering: decisions made, facts established, files touched, and open threads.`,
    'Do not answer the requests in the transcript. Reply with the summary only.',
    '',
    '<transcript>',
    transcript,
    '</transcript>',
  ].join('\n');
  return [{ role: 'user', content }];
}

const sessionShell: Session = {
  id: '',
  title: '',
  createdAt: 0,
  updatedAt: 0,
  mode: 'ask',
  model: '',
  messages: [],
};

/** The summary as the model sees it: context, in the user's voice. */
export function compactionSummaryMessage(summary: string): ChatMessage {
  return { role: 'user', content: `[Earlier conversation summary]\n${summary}` };
}

/**
 * The conversation for one turn: an optional summary of what was compacted
 * away, then the recent messages.
 */
export function messagesForTurn(
  session: Session,
  summary: string | undefined,
  keepRecentTurns = DEFAULT_KEEP_RECENT_TURNS
): ChatMessage[] {
  if (!summary) {
    return toChatMessages(session);
  }
  const { recent } = splitForCompaction(session, keepRecentTurns);
  return [compactionSummaryMessage(summary), ...toChatMessages({ ...session, messages: recent })];
}
