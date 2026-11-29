import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SseParser } from '../src/core/sse';

test('a complete event is parsed from one chunk', () => {
  const events = new SseParser().push('data: {"a":1}\n\n');
  assert.deepEqual(events, [{ event: undefined, id: undefined, data: '{"a":1}' }]);
});

test('an event split across chunks waits for its blank line', () => {
  const parser = new SseParser();
  assert.deepEqual(parser.push('data: {"a"'), []);
  assert.deepEqual(parser.push(':1}\n'), []);
  const events = parser.push('\n');
  assert.equal(events.length, 1);
  assert.equal(events[0].data, '{"a":1}');
});

test('several events, CRLF endings, comments and multi-line data in one chunk', () => {
  const chunk = [
    ': keep-alive',
    'event: message',
    'id: 7',
    'data: line one',
    'data: line two',
    '',
    'data: [DONE]',
    '',
    '',
  ].join('\r\n');
  const events = new SseParser().push(chunk);
  assert.equal(events.length, 2);
  assert.deepEqual(events[0], { event: 'message', id: '7', data: 'line one\nline two' });
  assert.equal(events[1].data, '[DONE]');
});

test('one space after the colon is dropped, a second one is kept', () => {
  const [event] = new SseParser().push('data:  padded\n\n');
  assert.equal(event.data, ' padded');
});

test('flush hands back a trailing event that never got its blank line', () => {
  const parser = new SseParser();
  assert.deepEqual(parser.push('data: tail'), []);
  assert.equal(parser.flush()?.data, 'tail');
  assert.equal(parser.flush(), undefined);
});

test('a CRLF split across chunks completes the event without a phantom one', () => {
  const parser = new SseParser();
  assert.deepEqual(parser.push('data: a\r'), []);
  const events = parser.push('\n\r\n');
  assert.equal(events.length, 1);
  assert.equal(events[0].data, 'a');
  assert.deepEqual(parser.push('data: b\n\n'), [{ event: undefined, id: undefined, data: 'b' }]);
});
