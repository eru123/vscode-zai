import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  IgnoreMatcher,
  IgnoreStack,
  createMatcher,
  parseGitignore,
} from '../src/index/gitignore';

function matcher(text: string): IgnoreMatcher {
  return createMatcher(parseGitignore(text));
}

test('parseGitignore skips comments and blank lines, honours escapes and flags', () => {
  const rules = parseGitignore(
    [
      '# comment',
      '',
      'foo',
      '\\#literal',
      '\\!literal',
      '!keep.log',
      '/anchored',
      'build/',
      'bar\\ ',
    ].join('\n')
  );
  assert.deepEqual(rules, [
    { pattern: 'foo', negated: false, anchored: false, dirOnly: false },
    { pattern: '#literal', negated: false, anchored: false, dirOnly: false },
    { pattern: '!literal', negated: false, anchored: false, dirOnly: false },
    { pattern: 'keep.log', negated: true, anchored: false, dirOnly: false },
    { pattern: 'anchored', negated: false, anchored: true, dirOnly: false },
    { pattern: 'build', negated: false, anchored: false, dirOnly: true },
    { pattern: 'bar ', negated: false, anchored: false, dirOnly: false },
  ]);
  assert.equal(matcher('\\!literal').ignores('!literal'), true);
});

test('trailing spaces are stripped unless escaped', () => {
  const rules = parseGitignore('foo   \nbar\\ ');
  assert.equal(rules[0].pattern, 'foo');
  assert.equal(rules[1].pattern, 'bar ');
  assert.equal(matcher('foo   \nbar\\ ').ignores('bar '), true);
});

test('the last matching rule wins for negation', () => {
  const ignore = matcher('*.log\n!keep.log');
  assert.equal(ignore.ignores('a.log'), true);
  assert.equal(ignore.ignores('src/a.log'), true);
  assert.equal(ignore.ignores('keep.log'), false);
  assert.equal(ignore.ignores('src/keep.log'), false);

  const reversed = matcher('!keep.log\n*.log');
  assert.equal(reversed.ignores('keep.log'), true);
});

test('a leading slash anchors a pattern to the ignore file directory', () => {
  const ignore = matcher('/foo\nbar');
  assert.equal(ignore.ignores('foo'), true);
  assert.equal(ignore.ignores('a/foo'), false);
  assert.equal(ignore.ignores('bar'), true);
  assert.equal(ignore.ignores('a/bar'), true);

  const middle = matcher('a/b');
  assert.equal(middle.ignores('a/b'), true);
  assert.equal(middle.ignores('x/a/b'), false);
  assert.equal(middle.ignores('a/b/c'), true);
});

test('directory-only rules ignore the directory and its descendants', () => {
  const ignore = matcher('build/');
  assert.equal(ignore.ignores('build', true), true);
  assert.equal(ignore.ignores('build', false), false);
  assert.equal(ignore.ignores('build/out.js'), true);
  assert.equal(ignore.ignores('a/build/x.ts'), true);
});

test('** forms: leading, trailing and middle', () => {
  const ignore = matcher('**/foo\nbar/**\na/**/b');
  assert.equal(ignore.ignores('foo'), true);
  assert.equal(ignore.ignores('x/foo'), true);
  assert.equal(ignore.ignores('x/y/foo'), true);
  assert.equal(ignore.ignores('bar/x'), true);
  assert.equal(ignore.ignores('bar/x/y'), true);
  assert.equal(ignore.ignores('bar'), false);
  assert.equal(ignore.ignores('a/b'), true);
  assert.equal(ignore.ignores('a/x/b'), true);
  assert.equal(ignore.ignores('a/x/y/b'), true);
  assert.equal(ignore.ignores('a/x'), false);
});

test('character classes, including negated ones', () => {
  const ignore = matcher('*.[tc]s\n[!abc].txt\nlog-[0-9].txt');
  assert.equal(ignore.ignores('main.ts'), true);
  assert.equal(ignore.ignores('main.cs'), true);
  assert.equal(ignore.ignores('main.rs'), false);
  assert.equal(ignore.ignores('d.txt'), true);
  assert.equal(ignore.ignores('a.txt'), false);
  assert.equal(ignore.ignores('log-7.txt'), true);
  assert.equal(ignore.ignores('log-x.txt'), false);
});

test('a deeper ignore file overrides a shallower one', () => {
  const stack = new IgnoreStack();
  stack.add(['*.log'], '.');
  stack.add(['!important.log'], 'pkg');
  assert.equal(stack.ignores('pkg/important.log'), false);
  assert.equal(stack.ignores('pkg/other.log'), true);
  assert.equal(stack.ignores('important.log'), true);
  assert.equal(stack.ignores('other.log'), true);
});

test('a .zaiignore layer stacks on top of .gitignore', () => {
  const stack = new IgnoreStack();
  stack.add(['dist', '*.log'], '.');
  stack.add(['!keep.log'], '.');
  assert.equal(stack.ignores('dist/x.js'), true);
  assert.equal(stack.ignores('a.log'), true);
  assert.equal(stack.ignores('keep.log'), false);
});

test('glob layers use files.exclude semantics', () => {
  const stack = new IgnoreStack();
  stack.add(['**/dist/**', '**/*.log'], '.', 'glob');
  assert.equal(stack.ignores('dist/a.js'), true);
  assert.equal(stack.ignores('src/dist/a.js'), true);
  assert.equal(stack.ignores('src/a.log'), true);
  assert.equal(stack.ignores('src/a.ts'), false);
});

test('IgnoreMatcher.ignores returns false for paths no rule mentions', () => {
  const ignore = matcher('*.log');
  assert.equal(ignore.ignores('src/a.ts'), false);
  assert.equal(ignore.ignores(''), false);
});
