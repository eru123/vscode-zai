import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  EditError,
  applyExactEdits,
  countLines,
  summarizeDiff,
  unifiedDiff,
} from '../src/edit/diff';

test('applyExactEdits replaces the one exact match', () => {
  const result = applyExactEdits('const a = 1;\nconst b = 2;\n', [
    { old_string: 'const a = 1;', new_string: 'const a = ONE;' },
  ]);
  assert.equal(result.text, 'const a = ONE;\nconst b = 2;\n');
  assert.equal(result.count, 1);
});

test('applyExactEdits applies edits sequentially, each to the previous result', () => {
  // The second old_string only exists once the first edit has run.
  const result = applyExactEdits('x\n', [
    { old_string: 'x', new_string: 'x\ny' },
    { old_string: 'y', new_string: 'z' },
  ]);
  assert.equal(result.text, 'x\nz\n');
  assert.equal(result.count, 2);
});

test('applyExactEdits keeps whitespace and indentation exact', () => {
  const text = 'function f() {\n    return 1;\n}\n';
  const result = applyExactEdits(text, [{ old_string: '    return 1;', new_string: '    return 2;' }]);
  assert.equal(result.text, 'function f() {\n    return 2;\n}\n');
  // The indentation must match exactly: five spaces are not four.
  assert.throws(
    () => applyExactEdits(text, [{ old_string: '     return 1;', new_string: 'x' }]),
    (err: unknown) => err instanceof EditError && err.code === 'not_found'
  );
});

test('applyExactEdits reports not_found with a snippet of old_string', () => {
  assert.throws(
    () => applyExactEdits('hello\n', [{ old_string: 'goodbye', new_string: 'x' }]),
    (err: unknown) => {
      assert.ok(err instanceof EditError);
      assert.equal(err.code, 'not_found');
      assert.match(err.message, /old_string not found/);
      assert.match(err.message, /"goodbye"/);
      return true;
    }
  );
});

test('applyExactEdits refuses an ambiguous match unless replace_all is set', () => {
  const text = 'a\nx\nb\nx\nc\n';
  assert.throws(
    () => applyExactEdits(text, [{ old_string: 'x', new_string: 'y' }]),
    (err: unknown) => {
      assert.ok(err instanceof EditError);
      assert.equal(err.code, 'ambiguous');
      assert.match(err.message, /matches 2 places/);
      return true;
    }
  );
  const all = applyExactEdits(text, [{ old_string: 'x', new_string: 'y', replace_all: true }]);
  assert.equal(all.text, 'a\ny\nb\ny\nc\n');
  assert.equal(all.count, 2);
});

test('applyExactEdits counts non-overlapping occurrences', () => {
  const result = applyExactEdits('aaa\n', [{ old_string: 'aa', new_string: 'b', replace_all: true }]);
  assert.equal(result.text, 'ba\n');
  assert.equal(result.count, 1);
});

test('an empty old_string is not_found', () => {
  assert.throws(
    () => applyExactEdits('hello\n', [{ old_string: '', new_string: 'x' }]),
    (err: unknown) => err instanceof EditError && err.code === 'not_found'
  );
});

test('countLines treats an empty text as zero lines', () => {
  assert.equal(countLines(''), 0);
  assert.equal(countLines('a'), 1);
  assert.equal(countLines('a\n'), 1);
  assert.equal(countLines('a\nb\n'), 2);
});

test('unifiedDiff renders the file headers, a hunk header, and context lines', () => {
  const oldText = Array.from({ length: 10 }, (_, i) => `line${i + 1}`).join('\n') + '\n';
  const newText = oldText.replace('line5', 'LINE5');
  const diff = unifiedDiff(oldText, newText, 'src/a.ts');
  assert.equal(
    diff,
    [
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -2,7 +2,7 @@',
      ' line2',
      ' line3',
      ' line4',
      '-line5',
      '+LINE5',
      ' line6',
      ' line7',
      ' line8',
    ].join('\n')
  );
});

test('unifiedDiff separates distant changes into two hunks', () => {
  const lines = Array.from({ length: 10 }, (_, i) => `line${i + 1}`);
  const oldText = `${lines.join('\n')}\n`;
  const newText = `${lines.map((line, i) => (i === 1 || i === 9 ? `changed ${i + 1}` : line)).join('\n')}\n`;
  const diff = unifiedDiff(oldText, newText, 'a.ts', 1);
  const hunks = diff.split('\n').filter((line) => line.startsWith('@@'));
  assert.deepEqual(hunks, ['@@ -1,3 +1,3 @@', '@@ -9,2 +9,2 @@']);
  assert.match(diff, /-line2\n\+changed 2/);
  assert.match(diff, /-line10\n\+changed 10/);
});

test('unifiedDiff shows a new file as a pure insertion at line 1', () => {
  const diff = unifiedDiff('', 'a\nb\n', 'new.ts');
  assert.equal(diff, ['--- a/new.ts', '+++ b/new.ts', '@@ -0,0 +1,2 @@', '+a', '+b'].join('\n'));
});

test('unifiedDiff shows a deletion with the right counts', () => {
  const diff = unifiedDiff('a\nb\nc\n', 'a\nc\n', 'a.ts');
  assert.equal(diff, ['--- a/a.ts', '+++ b/a.ts', '@@ -1,3 +1,2 @@', ' a', '-b', ' c'].join('\n'));
});

test('unifiedDiff marks a missing final newline', () => {
  const diff = unifiedDiff('a\nb\n', 'a\nb', 'a.ts');
  assert.equal(
    diff,
    ['--- a/a.ts', '+++ b/a.ts', '@@ -1,2 +1,2 @@', ' a', ' b', '\\ No newline at end of file'].join('\n')
  );
});

test('unifiedDiff of identical text is empty, and of an empty file too', () => {
  assert.equal(unifiedDiff('same\n', 'same\n', 'a.ts'), '');
  assert.equal(unifiedDiff('', '', 'a.ts'), '');
});

test('summarizeDiff counts added and removed lines, not headers', () => {
  const diff = unifiedDiff('x\n-- note\ny\n', 'x\ny\nz\n', 'a.ts');
  assert.deepEqual(summarizeDiff(diff), { added: 1, removed: 1 });
  assert.deepEqual(summarizeDiff(unifiedDiff('a\n', 'a\n', 'a.ts')), { added: 0, removed: 0 });
});
