import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toWireMessages, type ChatMessage } from '../src/core/glmClient';

test('assistant tool calls go out nested, with the type named', () => {
  const messages: ChatMessage[] = [
    { role: 'system', content: 's' },
    { role: 'user', content: 'u' },
    {
      role: 'assistant',
      content: '',
      reasoning_content: 'thinking',
      tool_calls: [{ id: 'call_1', name: 'read_file', arguments: '{"path":"a.ts"}' }],
    },
    { role: 'tool', tool_call_id: 'call_1', content: 'contents' },
  ];
  const wire = toWireMessages(messages);
  assert.deepEqual(wire[2], {
    role: 'assistant',
    content: '',
    reasoning_content: 'thinking',
    tool_calls: [
      { id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.ts"}' } },
    ],
  });
  assert.deepEqual(wire[3], messages[3]);
  assert.deepEqual(wire[0], messages[0]);
});

test('messages without tool calls are passed through unchanged', () => {
  const assistant: ChatMessage = { role: 'assistant', content: 'done', tool_calls: [] };
  assert.deepEqual(toWireMessages([assistant]), [assistant]);
});

test('the source messages are not mutated', () => {
  const message: ChatMessage = {
    role: 'assistant',
    content: '',
    tool_calls: [{ id: 'c', name: 'grep', arguments: '{}' }],
  };
  const copy = JSON.parse(JSON.stringify(message)) as ChatMessage;
  toWireMessages([message]);
  assert.deepEqual(message, copy);
});
