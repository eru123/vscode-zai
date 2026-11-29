import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Bm25Index, tokenize } from '../src/index/bm25';

test('tokenize splits camelCase, snake_case, kebab-case, paths and ::', () => {
  assert.deepEqual(tokenize('parseGitignore'), ['parse', 'gitignore']);
  assert.deepEqual(tokenize('hello_world'), ['hello', 'world']);
  assert.deepEqual(tokenize('some-kebab-case'), ['some', 'kebab', 'case']);
  assert.deepEqual(tokenize('src/index/engine.ts'), ['src', 'index', 'engine', 'ts']);
  assert.deepEqual(tokenize('alpha.beta.gamma'), ['alpha', 'beta', 'gamma']);
  assert.deepEqual(tokenize('Foo::bar'), ['foo', 'bar']);
  assert.deepEqual(tokenize('XMLHttpRequest'), ['xml', 'http', 'request']);
});

test('tokenize lower-cases, keeps numbers and drops stopwords and single characters', () => {
  assert.deepEqual(tokenize('The AND with from this that into'), []);
  assert.deepEqual(tokenize('a b x'), []);
  assert.deepEqual(tokenize('Version2 Release2024'), ['version', 'release', '2024']);
  assert.deepEqual(tokenize('MIXEDCase'), ['mixed', 'case']);
});

test('ranking puts the document with more matching terms first', () => {
  const index = new Bm25Index();
  index.add('doc1', ['parse', 'gitignore', 'rules']);
  index.add('doc2', ['parse', 'gitignore', 'other']);
  index.add('doc3', ['unrelated', 'words']);
  const hits = index.search(['parse', 'gitignore', 'rules'], 10);
  assert.deepEqual(hits.map((hit) => hit.id), ['doc1', 'doc2']);
  assert.ok(hits[0].score > hits[1].score);
});

test('remove drops a document and its term statistics', () => {
  const index = new Bm25Index();
  index.add('doc1', ['parse', 'gitignore', 'rules']);
  index.add('doc2', ['parse', 'gitignore', 'other']);
  assert.equal(index.search(['rules'], 10).length, 1);
  index.remove('doc1');
  assert.equal(index.size, 1);
  assert.deepEqual(index.search(['rules'], 10), []);
  assert.equal(index.search(['other'], 10)[0].id, 'doc2');
  // Removing an unknown id is a no-op.
  index.remove('missing');
  assert.equal(index.size, 1);
});

test('unknown query terms return no hits', () => {
  const index = new Bm25Index();
  index.add('doc1', ['alpha', 'beta']);
  assert.deepEqual(index.search(['zzz'], 10), []);
  assert.deepEqual(index.search([], 10), []);
});

test('scores tie-break deterministically by id', () => {
  const index = new Bm25Index();
  index.add('b', ['same', 'tokens']);
  index.add('a', ['same', 'tokens']);
  assert.deepEqual(index.search(['same'], 5).map((hit) => hit.id), ['a', 'b']);
});

test('add replaces an existing document instead of duplicating it', () => {
  const index = new Bm25Index();
  index.add('doc', ['old']);
  index.add('doc', ['new']);
  assert.equal(index.size, 1);
  assert.deepEqual(index.search(['old'], 5), []);
  assert.equal(index.search(['new'], 5).length, 1);
});
