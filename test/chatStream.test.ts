import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ChatStreamAccumulator } from '../src/core/chatStream';

function chunk(delta: object, finish: string | null = null) {
  return { choices: [{ delta, finish_reason: finish }] };
}

test('text deltas accumulate and each one is reported as it arrives', () => {
  const acc = new ChatStreamAccumulator();
  assert.equal(acc.push(chunk({ content: 'Hello' })).text, 'Hello');
  assert.equal(acc.push(chunk({ content: ', world' })).text, ', world');
  assert.equal(acc.text, 'Hello, world');
  assert.equal(acc.toolCalls.length, 0);
});

test('reasoning is kept apart from the answer', () => {
  const acc = new ChatStreamAccumulator();
  acc.push(chunk({ reasoning_content: 'Let me think' }));
  acc.push(chunk({ content: 'Answer' }));
  assert.equal(acc.reasoning, 'Let me think');
  assert.equal(acc.text, 'Answer');
});

test('content that arrives as parts is flattened', () => {
  const acc = new ChatStreamAccumulator();
  acc.push(chunk({ content: [{ text: 'a' }, { text: 'b' }] }));
  assert.equal(acc.text, 'ab');
});

test('two interleaved tool calls are assembled by index', () => {
  const acc = new ChatStreamAccumulator();
  acc.push(
    chunk({
      tool_calls: [{ index: 0, id: 'call_a', function: { name: 'read_file', arguments: '{"pa' } }],
    })
  );
  acc.push(
    chunk({
      tool_calls: [{ index: 1, id: 'call_b', function: { name: 'grep', arguments: '{"q":"x"' } }],
    })
  );
  acc.push(chunk({ tool_calls: [{ index: 0, function: { arguments: 'th":"a.ts"}' } }] }));
  acc.push(chunk({ tool_calls: [{ index: 1, function: { arguments: '}' } }] }));
  acc.push(chunk({}, 'tool_calls'));
  assert.deepEqual(acc.toolCalls, [
    { id: 'call_a', name: 'read_file', arguments: '{"path":"a.ts"}' },
    { id: 'call_b', name: 'grep', arguments: '{"q":"x"}' },
  ]);
  assert.equal(acc.finishReason, 'tool_calls');
});

test('a tool call that arrives without an id or index still gets both', () => {
  const acc = new ChatStreamAccumulator();
  acc.push(chunk({ tool_calls: [{ function: { name: 'ls', arguments: '{}' } }] }));
  assert.deepEqual(acc.toolCalls, [{ id: 'call_0', name: 'ls', arguments: '{}' }]);
});

test('usage is reported when it arrives and kept', () => {
  const acc = new ChatStreamAccumulator();
  const outcome = acc.push({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 2 } });
  assert.deepEqual(outcome.usage, { promptTokens: 10, completionTokens: 2 });
  acc.push({ choices: [], usage: { completion_tokens: 5 } });
  assert.deepEqual(acc.usage, { promptTokens: 10, completionTokens: 5 });
});

test('an error payload is surfaced as such', () => {
  const acc = new ChatStreamAccumulator();
  const outcome = acc.push({ error: { message: 'rate limited', code: 1302 } });
  assert.deepEqual(outcome.error, { message: 'rate limited', code: '1302' });
  assert.equal(acc.text, '');
});

test('a payload that is not an object is tolerated', () => {
  const acc = new ChatStreamAccumulator();
  assert.doesNotThrow(() => acc.push(null));
  assert.doesNotThrow(() => acc.push('nonsense'));
  assert.equal(acc.text, '');
});
