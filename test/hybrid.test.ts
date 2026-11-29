import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { CodebaseSearchHit } from '../src/agent/tools';
import {
  RRF_K,
  cosine,
  dot,
  fuseHits,
  hitChunkId,
  norm,
  reciprocalRankFuse,
  topK,
  unit,
} from '../src/index/hybrid';

const R = (id: string, score = 1) => ({ id, score });

test('RRF ranks items found by both lists first, by the paper formula', () => {
  const fused = reciprocalRankFuse(
    [
      { list: [R('a'), R('b'), R('c')] },
      { list: [R('c'), R('a'), R('d')] },
    ],
    10
  );
  assert.deepEqual(
    fused.map((item) => item.id),
    ['a', 'c', 'b', 'd']
  );
  assert.ok(Math.abs(fused[0].score - (1 / (RRF_K + 1) + 1 / (RRF_K + 2))) < 1e-12);
  assert.ok(Math.abs(fused[1].score - (1 / (RRF_K + 3) + 1 / (RRF_K + 1))) < 1e-12);
  assert.ok(Math.abs(fused[2].score - 1 / (RRF_K + 2)) < 1e-12);
  assert.ok(Math.abs(fused[3].score - 1 / (RRF_K + 3)) < 1e-12);
});

test('RRF weights scale a list contribution and zero removes it', () => {
  const fused = reciprocalRankFuse(
    [
      { list: [R('a'), R('b')] },
      { list: [R('b'), R('a')], weight: 0 },
    ],
    10
  );
  assert.deepEqual(
    fused.map((item) => item.id),
    ['a', 'b']
  );
  assert.equal(fused[0].score, 1 / (RRF_K + 1));

  const half = reciprocalRankFuse(
    [
      { list: [R('a')] },
      { list: [R('b'), R('a')], weight: 0.5 },
    ],
    10
  );
  assert.equal(half[0].id, 'a');
  assert.ok(Math.abs(half[0].score - (1 / (RRF_K + 1) + 0.5 / (RRF_K + 2))) < 1e-12);
  assert.ok(Math.abs(half[1].score - 0.5 / (RRF_K + 1)) < 1e-12);
});

test('RRF breaks ties by id and truncates to k', () => {
  const fused = reciprocalRankFuse(
    [
      { list: [R('y')] },
      { list: [R('x')] },
      { list: [R('z')] },
    ],
    2
  );
  assert.deepEqual(
    fused.map((item) => item.id),
    ['x', 'y']
  );
  assert.deepEqual(reciprocalRankFuse([], 5), []);
  assert.deepEqual(reciprocalRankFuse([{ list: [R('a')] }], 0), []);
  assert.deepEqual(reciprocalRankFuse([{ list: [] }], 5), []);
});

test('cosine, dot, norm and unit behave for the standard cases', () => {
  const v = (values: number[]) => Float32Array.from(values);
  assert.ok(Math.abs(cosine(v([1, 0]), v([1, 0])) - 1) < 1e-6);
  assert.ok(Math.abs(cosine(v([1, 0]), v([0, 1]))) < 1e-6);
  assert.ok(Math.abs(cosine(v([1, 0]), v([-1, 0])) + 1) < 1e-6);
  assert.equal(cosine(v([0, 0]), v([1, 1])), 0);
  assert.equal(cosine(v([1, 2]), v([1, 2, 3])), 0);
  assert.ok(Math.abs(cosine(v([3, 4]), v([6, 8])) - 1) < 1e-6);
  assert.equal(dot(v([1, 2, 3]), v([4, 5, 6])), 32);
  assert.equal(norm(v([3, 4])), 5);

  const normal = unit(v([3, 4]));
  assert.ok(Math.abs(norm(normal) - 1) < 1e-6);
  assert.equal(normal.length, 2);
  const zero = unit(v([0, 0]));
  assert.deepEqual([...zero], [0, 0]);
});

test('topK returns the k most similar vectors in order', () => {
  const query = Float32Array.from([1, 0, 0]);
  const vectors = [
    { id: 'low', vector: Float32Array.from([0, 1, 0]) },
    { id: 'mid', vector: Float32Array.from([1, 1, 0]) },
    { id: 'best', vector: Float32Array.from([2, 0, 0]) },
    { id: 'worst', vector: Float32Array.from([-1, 0, 0]) },
    { id: 'zero', vector: Float32Array.from([0, 0, 0]) },
    { id: 'wrong-dims', vector: Float32Array.from([1, 0]) },
  ];
  const top = topK(vectors, query, 3);
  assert.deepEqual(
    top.map((item) => item.id),
    ['best', 'mid', 'low']
  );
  assert.equal(top[0].score, 1);
  assert.ok(Math.abs(top[1].score - Math.SQRT1_2) < 1e-6);
  assert.deepEqual(topK(vectors, query, 0), []);
  assert.deepEqual(topK(vectors, Float32Array.from([0, 0, 0]), 3), []);
  assert.equal(topK(vectors, query, 100).length, 4);
});

test('topK is deterministic on ties and accepts any iterable', () => {
  const query = Float32Array.from([1, 0]);
  function* generate() {
    yield { id: 'b', vector: Float32Array.from([1, 0]) };
    yield { id: 'a', vector: Float32Array.from([1, 0]) };
  }
  assert.deepEqual(
    topK(generate(), query, 2).map((item) => item.id),
    ['a', 'b']
  );
});

test('hitChunkId keys a hit by path and line range', () => {
  assert.equal(hitChunkId({ path: 'src/a.ts', score: 1, lines: { start: 3, end: 9 } }), 'src/a.ts:3-9');
  assert.equal(hitChunkId({ path: 'src/a.ts', score: 1 }), 'src/a.ts:0-0');
});

test('fuseHits puts a chunk found by both lists first and resolves semantic-only hits', () => {
  const lexicalA: CodebaseSearchHit = {
    path: 'src/a.ts',
    score: 4.2,
    lines: { start: 1, end: 10 },
    snippet: 'export function a() {}',
  };
  const lexicalB: CodebaseSearchHit = {
    path: 'src/b.ts',
    score: 2.1,
    lines: { start: 1, end: 5 },
    snippet: 'export const b = 1;',
  };
  const resolved = new Map<string, CodebaseSearchHit>([
    [
      'src/c.ts:1-5',
      { path: 'src/c.ts', score: 0, lines: { start: 1, end: 5 }, snippet: 'export const c = 1;' },
    ],
  ]);
  const fused = fuseHits([lexicalA, lexicalB], [R('src/c.ts:1-5', 0.9), R('src/a.ts:1-10', 0.7)], {
    limit: 5,
    resolve: (id) => resolved.get(id),
  });
  assert.deepEqual(
    fused.map((hit) => hit.path),
    ['src/a.ts', 'src/b.ts', 'src/c.ts']
  );
  // Lexical hits keep their own object and score; semantic-only hits get cosine.
  assert.equal(fused[0], lexicalA);
  assert.equal(fused[1], lexicalB);
  assert.equal(fused[2].score, 0.9);
  assert.equal(fused[2].snippet, 'export const c = 1;');
  assert.equal(fused[2].lines?.start, 1);
});

test('fuseHits keeps one chunk per file, skips unresolvable ids and honours limit', () => {
  const lexical: CodebaseSearchHit[] = [
    { path: 'src/a.ts', score: 4, lines: { start: 1, end: 10 }, snippet: 'a' },
    { path: 'src/b.ts', score: 3, lines: { start: 1, end: 10 }, snippet: 'b' },
  ];
  const hit = (path: string): CodebaseSearchHit => ({ path, score: 0, lines: { start: 1, end: 5 }, snippet: path });
  const semantic = [
    R('src/c.ts:1-5', 0.95),
    R('src/c.ts:6-10', 0.9),
    R('src/gone.ts:1-5', 0.85),
  ];
  const fused = fuseHits(lexical, semantic, {
    limit: 2,
    resolve: (id) => (id.startsWith('src/gone') ? undefined : hit(id.split(':')[0])),
  });
  assert.deepEqual(
    fused.map((item) => item.path),
    ['src/a.ts', 'src/b.ts']
  );
  assert.equal(fuseHits(lexical, semantic, { limit: 0, resolve: () => undefined }).length, 0);

  const all = fuseHits(lexical, semantic, { limit: 10, resolve: (id) => (id.startsWith('src/gone') ? undefined : hit(id.split(':')[0])) });
  assert.deepEqual(
    all.map((item) => item.path),
    ['src/a.ts', 'src/b.ts', 'src/c.ts']
  );
  assert.equal(all.filter((item) => item.path === 'src/c.ts').length, 1);
});

test('fuseHits with no semantic weight falls back to lexical order', () => {
  const lexical: CodebaseSearchHit[] = [
    { path: 'src/a.ts', score: 4, lines: { start: 1, end: 10 }, snippet: 'a' },
    { path: 'src/b.ts', score: 3, lines: { start: 1, end: 10 }, snippet: 'b' },
  ];
  const fused = fuseHits(lexical, [R('src/c.ts:1-5', 0.99)], {
    limit: 5,
    semanticWeight: 0,
    resolve: (id) => ({ path: id.split(':')[0], score: 0, lines: { start: 1, end: 5 }, snippet: 'c' }),
  });
  assert.deepEqual(
    fused.map((item) => item.path),
    ['src/a.ts', 'src/b.ts', 'src/c.ts']
  );
});
