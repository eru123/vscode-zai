import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickRelevantHunks, snapshotChange, splitUnifiedDiff, statsOf } from '../src/observe/diff';

test('snapshotChange counts added and removed lines', () => {
  const change = snapshotChange('a\nb\nc\n', 'a\nB\nc\nd\n', 'src/x.ts');
  assert.equal(change.path, 'src/x.ts');
  assert.equal(change.added, 2);
  assert.equal(change.removed, 1);
  assert.equal(change.truncated, false);
  assert.match(change.diff, /^--- a\/src\/x\.ts$/m);
  assert.match(change.diff, /^\+\+\+ b\/src\/x\.ts$/m);
  assert.match(change.diff, /^-b$/m);
  assert.match(change.diff, /^\+B$/m);
  assert.match(change.diff, /^\+d$/m);
});

test('snapshotChange treats a missing previous text as an empty file', () => {
  const change = snapshotChange(undefined, 'one\ntwo\n', 'new.ts');
  assert.equal(change.added, 2);
  assert.equal(change.removed, 0);
  assert.match(change.diff, /^@@ -0,0 \+1,2 @@$/m);
});

test('snapshotChange reports no change for identical text', () => {
  const change = snapshotChange('same\n', 'same\n', 'x.ts');
  assert.equal(change.diff, '');
  assert.equal(change.added, 0);
  assert.equal(change.removed, 0);
  assert.equal(change.truncated, false);
});

test('snapshotChange truncates a long diff and flags it', () => {
  const big = Array.from({ length: 500 }, (_, i) => `line ${i} ${'x'.repeat(40)}`).join('\n');
  const change = snapshotChange('', big, 'big.txt', 300);
  assert.equal(change.truncated, true);
  assert.ok(change.diff.length < big.length);
  assert.match(change.diff, /characters truncated/);
  // The head and the tail survive.
  assert.match(change.diff, /line 0 /);
  assert.match(change.diff, /line 499 /);
});

test('splitUnifiedDiff splits a multi-file git diff by the b/path', () => {
  const full = [
    'diff --git a/src/a.ts b/src/a.ts',
    'index 1..2 100644',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -1 +1 @@',
    '-old',
    '+new',
    'diff --git a/src/b.ts b/src/b.ts',
    '--- a/src/b.ts',
    '+++ b/src/b.ts',
    '@@ -1 +1 @@',
    '+added',
  ].join('\n');
  const sections = splitUnifiedDiff(full);
  assert.equal(sections.length, 2);
  assert.equal(sections[0].path, 'src/a.ts');
  assert.match(sections[0].text, /^diff --git a\/src\/a\.ts b\/src\/a\.ts$/m);
  assert.match(sections[0].text, /^\+new$/m);
  assert.doesNotMatch(sections[0].text, /src\/b\.ts/);
  assert.equal(sections[1].path, 'src/b.ts');
  assert.match(sections[1].text, /^\+added$/m);
  assert.doesNotMatch(sections[1].text, /src\/a\.ts/);
});

test('splitUnifiedDiff handles quoted paths and returns nothing without git headers', () => {
  const quoted = splitUnifiedDiff('diff --git "a/my file.ts" "b/my file.ts"\n+x');
  assert.equal(quoted.length, 1);
  assert.equal(quoted[0].path, 'my file.ts');
  assert.deepEqual(splitUnifiedDiff('--- a/x\n+++ b/x\n+x'), []);
});

test('pickRelevantHunks keeps the header and the first N hunks', () => {
  const diff = [
    'diff --git a/x.ts b/x.ts',
    '--- a/x.ts',
    '+++ b/x.ts',
    '@@ -1 +1 @@',
    '+one',
    '@@ -2 +2 @@',
    '+two',
    '@@ -3 +3 @@',
    '+three',
    '@@ -4 +4 @@',
    '+four',
  ].join('\n');
  const picked = pickRelevantHunks(diff, 2);
  assert.match(picked, /^--- a\/x\.ts$/m);
  assert.match(picked, /^\+\+\+ b\/x\.ts$/m);
  assert.match(picked, /^\+one$/m);
  assert.match(picked, /^\+two$/m);
  assert.doesNotMatch(picked, /\+three/);
  assert.equal(picked.split('\n').filter((line) => line.startsWith('@@')).length, 2);
});

test('pickRelevantHunks leaves a short diff unchanged', () => {
  const diff = '--- a/x\n+++ b/x\n@@ -1 +1 @@\n+one';
  assert.equal(pickRelevantHunks(diff, 6), diff);
});

test('statsOf counts changes and skips file headers', () => {
  const diff = [
    'diff --git a/x b/x',
    'index 1..2 100644',
    '--- a/x',
    '+++ b/x',
    '@@ -1,2 +1,2 @@',
    '-old',
    '+new',
    ' same',
  ].join('\n');
  assert.deepEqual(statsOf(diff), { added: 1, removed: 1 });
  assert.deepEqual(statsOf(''), { added: 0, removed: 0 });
});
