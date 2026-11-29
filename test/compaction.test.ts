import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ChatMessage } from '../src/core/glmClient';
import {
  compactionRequest,
  compactionSummaryMessage,
  DEFAULT_KEEP_RECENT_TURNS,
  messagesForTurn,
  shouldCompact,
  splitForCompaction,
} from '../src/chat/compaction';
import { toChatMessages, type Message, type Session } from '../src/chat/session';

function sessionWithTurns(turns: number): Session {
  const messages: Message[] = [];
  for (let i = 1; i <= turns; i++) {
    messages.push({
      id: `u${i}`,
      role: 'user',
      text: `turn ${i}`,
      attachments: [],
      createdAt: i,
    });
    messages.push({
      id: `a${i}`,
      role: 'assistant',
      steps: [{ text: `answer ${i}`, toolCalls: [] }],
      createdAt: i,
    });
  }
  return {
    id: 'session',
    title: 'Test',
    createdAt: 0,
    updatedAt: 0,
    mode: 'ask',
    model: 'glm-5.3',
    messages,
  };
}

test('shouldCompact trips when the estimate passes the budget', () => {
  const messages: ChatMessage[] = [
    { role: 'user', content: 'a'.repeat(400) },
    { role: 'assistant', content: 'b'.repeat(400) },
  ];
  // (408 / 4) + (408 / 4) = 204 tokens.
  assert.equal(shouldCompact(messages, 203), true);
  assert.equal(shouldCompact(messages, 204), false);
  assert.equal(shouldCompact(messages, 10_000), false);
});

test('splitForCompaction keeps the most recent N user turns and everything after', () => {
  const session = sessionWithTurns(6);
  const { older, recent } = splitForCompaction(session, 2);
  assert.equal(older.length, 8, 'four full turns go to the summary');
  assert.equal(older[0].id, 'u1');
  assert.equal(older[older.length - 1].id, 'a4');
  assert.equal(recent[0].id, 'u5', 'the recent slice starts at a user message');
  assert.equal(recent.length, 4);
  assert.equal(recent[recent.length - 1].id, 'a6');
});

test('splitForCompaction keeps everything when there are few turns', () => {
  const session = sessionWithTurns(3);
  const { older, recent } = splitForCompaction(session, DEFAULT_KEEP_RECENT_TURNS);
  assert.equal(older.length, 0);
  assert.equal(recent.length, session.messages.length);
});

test('compactionRequest asks for a dense summary of the transcript', () => {
  const session = sessionWithTurns(2);
  const [request] = compactionRequest(session.messages);
  assert.equal(request.role, 'user');
  assert.match(request.content, /400 words/);
  assert.match(request.content, /decisions made/);
  assert.match(request.content, /turn 1/);
  assert.match(request.content, /answer 2/);
  assert.match(request.content, /<transcript>/);
});

test('the summary message is user-role context with a marker', () => {
  const message = compactionSummaryMessage('We decided to use pnpm.');
  assert.equal(message.role, 'user');
  assert.match(message.content, /^\[Earlier conversation summary\]\nWe decided to use pnpm\.$/);
});

test('messagesForTurn puts the summary first, then the recent turns', () => {
  const session = sessionWithTurns(6);
  const messages = messagesForTurn(session, 'Earlier work happened.', 2);
  assert.equal(messages[0].role, 'user');
  assert.match(messages[0].content, /^\[Earlier conversation summary\]\nEarlier work happened\.$/);
  assert.equal(messages.length, 1 + toChatMessages({ ...session, messages: session.messages.slice(8) }).length);
  assert.equal(messages[1].content, 'turn 5');
  assert.ok(messages.some((message) => message.role === 'assistant' && message.content === 'answer 6'));
});

test('messagesForTurn without a summary is the whole session', () => {
  const session = sessionWithTurns(3);
  assert.deepEqual(messagesForTurn(session, undefined), toChatMessages(session));
});
