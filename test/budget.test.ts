import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_BUDGET,
  estimateMessagesTokens,
  estimateTokens,
  truncateMiddle,
} from '../src/agent/budget';

test('estimateTokens rounds up at four characters per token', () => {
  assert.equal(estimateTokens(''), 0);
  assert.equal(estimateTokens('abcd'), 1);
  assert.equal(estimateTokens('abcde'), 2);
});

test('estimateMessagesTokens counts content, reasoning and tool calls', () => {
  const tokens = estimateMessagesTokens([
    { role: 'system', content: 'a'.repeat(40) },
    { role: 'user', content: 'b'.repeat(40) },
    {
      role: 'assistant',
      content: '',
      reasoning_content: 'c'.repeat(40),
      tool_calls: [{ id: '1', name: 'read_file', arguments: 'd'.repeat(40) }],
    },
    { role: 'tool', tool_call_id: '1', content: 'e'.repeat(40) },
  ]);
  // Three messages of 40 characters plus 8 of framing: (48 / 4) = 12 tokens each.
  // The assistant message adds its reasoning, the tool name and the arguments:
  // (8 + 40 + 9 + 40) / 4 = 24.25, rounded up to 25.
  assert.equal(tokens, 12 + 12 + 25 + 12);
});

test('truncateMiddle leaves short text alone and keeps head and tail of long text', () => {
  assert.equal(truncateMiddle('short', 100), 'short');
  const text = 'a'.repeat(100) + 'b'.repeat(100) + 'c'.repeat(100);
  const out = truncateMiddle(text, 60);
  assert.ok(out.startsWith('a'.repeat(42)), '70% of the budget goes to the head');
  assert.ok(out.endsWith('c'.repeat(18)), 'the rest goes to the tail');
  assert.match(out, /\.\.\. \[240 characters truncated\] \.\.\./);
  assert.equal(truncateMiddle(text, 0), '\n... [300 characters truncated] ...\n');
});

test('the default budget is what the plan promised', () => {
  assert.equal(DEFAULT_BUDGET.maxSteps, 25);
  assert.equal(DEFAULT_BUDGET.contextTokens, 100_000);
  assert.equal(DEFAULT_BUDGET.maxToolResultChars, 20_000);
});
