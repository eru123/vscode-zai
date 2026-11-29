import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describeRange, parseFileRefs } from '../src/chat/refs';

test('a bare path becomes a file ref and the # token is replaced by its label', () => {
  const parsed = parseFileRefs('look at #src/app.ts please');
  assert.deepEqual(parsed.refs, [
    {
      raw: '#src/app.ts',
      ref: { kind: 'file', label: 'src/app.ts', path: 'src/app.ts' },
    },
  ]);
  assert.equal(parsed.text, 'look at src/app.ts please');
});

test('absolute, relative, and bare-file-name paths all parse as written', () => {
  const parsed = parseFileRefs('#/abs/path/file.ts #./relative/file.ts #file.ts');
  assert.deepEqual(
    parsed.refs.map((entry) => entry.ref.path),
    ['/abs/path/file.ts', './relative/file.ts', 'file.ts']
  );
  assert.equal(parsed.text, '/abs/path/file.ts ./relative/file.ts file.ts');
});

test(':line becomes a single-line range, converted from 1-based to 0-based positions', () => {
  const parsed = parseFileRefs('see #src/app.ts:12 here');
  assert.deepEqual(parsed.refs[0].ref, {
    kind: 'file',
    label: 'src/app.ts:L12',
    path: 'src/app.ts',
    range: {
      start: { line: 11, character: 0 },
      end: { line: 11, character: 0 },
    },
  });
  assert.equal(parsed.text, 'see src/app.ts:L12 here');
});

test(':start-end becomes a range whose end is the line after the last one, 0-based', () => {
  const parsed = parseFileRefs('#src/app.ts:12-40');
  assert.deepEqual(parsed.refs[0].ref.range, {
    start: { line: 11, character: 0 },
    end: { line: 39, character: 0 },
  });
  assert.equal(parsed.refs[0].ref.label, 'src/app.ts:L12-40');
  assert.equal(parsed.text, 'src/app.ts:L12-40');
});

test('a path with spaces must be quoted, and comes back unquoted with its range', () => {
  const parsed = parseFileRefs('open #"path with spaces/file.ts":3-9 now');
  assert.deepEqual(parsed.refs[0].ref, {
    kind: 'file',
    label: 'path with spaces/file.ts:L3-9',
    path: 'path with spaces/file.ts',
    range: {
      start: { line: 2, character: 0 },
      end: { line: 8, character: 0 },
    },
  });
  assert.equal(parsed.refs[0].raw, '#"path with spaces/file.ts":3-9');
  assert.equal(parsed.text, 'open path with spaces/file.ts:L3-9 now');
});

test('a quoted path without a line range is still a ref', () => {
  const parsed = parseFileRefs('#"my notes/file.md"');
  assert.deepEqual(parsed.refs[0].ref, {
    kind: 'file',
    label: 'my notes/file.md',
    path: 'my notes/file.md',
  });
  assert.equal(parsed.text, 'my notes/file.md');
});

test('#word, #hashtag, #selection, a lone #, and markdown headings are left untouched', () => {
  for (const text of [
    'this is #hashtag stuff',
    'see #selection above',
    'a lone # here',
    '#hashtag',
    '# and #word',
    '## Title',
    '## src/app.ts is a heading, not a ref',
    'no refs at all',
  ]) {
    const parsed = parseFileRefs(text);
    assert.deepEqual(parsed.refs, [], text);
    assert.equal(parsed.text, text, text);
  }
});

test('refs never carry content; the host resolves them', () => {
  const parsed = parseFileRefs('#src/app.ts:12-40');
  assert.equal('content' in parsed.refs[0].ref, false);
});

test('every ref in a text is found in order, and each token is replaced in place', () => {
  const parsed = parseFileRefs('compare #src/app.ts:12-40 with #./x.ts and #"a b/c.ts":7');
  assert.deepEqual(
    parsed.refs.map((entry) => entry.raw),
    ['#src/app.ts:12-40', '#./x.ts', '#"a b/c.ts":7']
  );
  assert.equal(parsed.text, 'compare src/app.ts:L12-40 with ./x.ts and a b/c.ts:L7');
});

test('a reversed range is read as the same span, and an unusable line suffix is left as typed', () => {
  const reversed = parseFileRefs('#src/app.ts:40-12');
  assert.deepEqual(reversed.refs[0].ref.range, {
    start: { line: 11, character: 0 },
    end: { line: 39, character: 0 },
  });
  assert.equal(reversed.text, 'src/app.ts:L12-40');

  for (const text of ['#src/app.ts:0', '#src/app.ts:abc', '#"a b/c.ts":x']) {
    const parsed = parseFileRefs(text);
    assert.deepEqual(parsed.refs, [], text);
    assert.equal(parsed.text, text, text);
  }
});

test('a Windows drive path keeps its colon; other colons must start a valid line range', () => {
  const drive = parseFileRefs('#C:/work/file.ts:3');
  assert.equal(drive.refs[0].ref.path, 'C:/work/file.ts');
  assert.deepEqual(drive.refs[0].ref.range, {
    start: { line: 2, character: 0 },
    end: { line: 2, character: 0 },
  });

  const plainDrive = parseFileRefs('#C:/work/file.ts');
  assert.equal(plainDrive.refs[0].ref.path, 'C:/work/file.ts');
  assert.equal(plainDrive.refs[0].ref.range, undefined);

  for (const text of ['#src/app.ts:', '#file.ts:7.', '#path/to/file:x']) {
    const parsed = parseFileRefs(text);
    assert.deepEqual(parsed.refs, [], text);
    assert.equal(parsed.text, text, text);
  }
});

test('describeRange prints L12 for one line and L12-40 for a span', () => {
  assert.equal(describeRange({ start: { line: 0 }, end: { line: 0 } }), 'L1');
  assert.equal(describeRange({ start: { line: 11 }, end: { line: 11 } }), 'L12');
  assert.equal(describeRange({ start: { line: 11 }, end: { line: 39 } }), 'L12-40');
});
