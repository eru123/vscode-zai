import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatHelp, KNOWN_COMMANDS, parseModeArg, parseModelArg, parseSlash } from '../src/chat/slash';

test('parseSlash reads a command and its arguments', () => {
  assert.deepEqual(parseSlash('/new'), { name: 'new', args: '' });
  assert.deepEqual(parseSlash('/mode agent'), { name: 'mode', args: 'agent' });
  assert.deepEqual(parseSlash('/review focus on the parser\nand tests'), {
    name: 'review',
    args: 'focus on the parser\nand tests',
  });
  assert.deepEqual(parseSlash('/custom-note spaced args'), { name: 'custom-note', args: 'spaced args' });
});

test('parseSlash only matches text that starts with a slash command', () => {
  assert.equal(parseSlash('hello /new'), undefined);
  assert.equal(parseSlash('/'), undefined);
  assert.equal(parseSlash('/ mode'), undefined);
  assert.equal(parseSlash(''), undefined);
  assert.equal(parseSlash('mode agent'), undefined);
});

test('the known command list is the one the service handles', () => {
  assert.deepEqual([...KNOWN_COMMANDS], ['new', 'clear', 'help', 'compact', 'index', 'review', 'export', 'model', 'mode']);
});

test('formatHelp lists built-ins and the workspace custom commands', () => {
  const help = formatHelp(['review-notes']);
  assert.match(help, /\/new/);
  assert.match(help, /\/compact/);
  assert.match(help, /\/review \[focus\]/);
  assert.match(help, /\/mode ask\|agent/);
  assert.match(help, /Custom commands from \.zai\/prompts:/);
  assert.match(help, /`\/review-notes`/);
  assert.doesNotMatch(formatHelp([]), /Custom commands/);
});

test('parseModelArg trims and rejects an empty argument', () => {
  assert.equal(parseModelArg('  glm-5.3  '), 'glm-5.3');
  assert.equal(parseModelArg(''), undefined);
  assert.equal(parseModelArg('   '), undefined);
});

test('parseModeArg accepts ask and agent in any case', () => {
  assert.equal(parseModeArg('ask'), 'ask');
  assert.equal(parseModeArg('AGENT'), 'agent');
  assert.equal(parseModeArg('Agent'), 'agent');
  assert.equal(parseModeArg('bogus'), undefined);
  assert.equal(parseModeArg(''), undefined);
});
