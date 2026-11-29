import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as os from 'node:os';
import * as nodePath from 'node:path';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { IndexStatus } from '../src/chat/types';
import type { Chunk } from '../src/index/chunk';
import {
  EMBED_BATCH_SIZE,
  SemanticIndex,
  VectorStore,
  chunkHash,
  chunkId,
  loadVectorStore,
  parseChunkId,
  saveVectorStore,
  type EmbeddingProvider,
} from '../src/index/embeddings';
import { unit } from '../src/index/hybrid';
import type { ParentMessage, WorkerMessage } from '../src/index/embedWorker';
import { WorkerEmbeddingProvider } from '../src/index/semantic';

/**
 * Deterministic stand-in for the model: each text maps to a pseudo-random
 * unit vector seeded by its sha1, so equal texts embed identically and the
 * ordering of results is predictable without any real model.
 */
function fakeVector(text: string): Float32Array {
  const hash = createHash('sha1').update(text).digest();
  const raw = new Float32Array(8);
  for (let i = 0; i < raw.length; i++) {
    raw[i] = hash[i] / 127.5 - 1;
  }
  return unit(raw);
}

class FakeProvider implements EmbeddingProvider {
  readonly model = 'fake/model';
  readonly dimensions = 8;
  readonly calls: string[][] = [];
  disposed = false;
  failNext?: Error;

  async embed(texts: string[]): Promise<Float32Array[]> {
    this.calls.push(texts);
    if (this.failNext) {
      const error = this.failNext;
      this.failNext = undefined;
      throw error;
    }
    return texts.map(fakeVector);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
  }
}

function chunk(startLine: number, endLine: number, text: string): Chunk {
  return { startLine, endLine, text };
}

test('chunkId and parseChunkId are inverses, including paths with colons', () => {
  for (const path of ['src/a.ts', 'pkg/dir with space/x.py', 'odd:name.ts']) {
    const id = chunkId(path, { startLine: 3, endLine: 9 });
    assert.equal(id, `${path}:3-9`);
    assert.deepEqual(parseChunkId(id), { path, startLine: 3, endLine: 9 });
  }
  assert.equal(parseChunkId('src/a.ts'), undefined);
  assert.equal(parseChunkId('src/a.ts:x-9'), undefined);
  assert.equal(parseChunkId('src/a.ts:9-3'), undefined);
  assert.equal(parseChunkId(':1-'), undefined);
});

test('chunkHash is a stable sha1 hex digest', () => {
  const hash = chunkHash('export const a = 1;');
  assert.match(hash, /^[0-9a-f]{40}$/);
  assert.equal(hash, createHash('sha1').update('export const a = 1;').digest('hex'));
  assert.notEqual(hash, chunkHash('export const a = 2;'));
});

test('VectorStore stores by id, enforces one dimension and indexes by file', () => {
  const store = new VectorStore();
  assert.equal(store.dimensions, undefined);
  assert.equal(store.set('a.ts:1-2', 'h1', Float32Array.from([1, 0])), true);
  assert.equal(store.dimensions, 2);
  assert.equal(store.set('a.ts:3-4', 'h2', Float32Array.from([0, 1])), true);
  assert.equal(store.set('a.ts:5-6', 'h3', Float32Array.from([1, 0, 0])), false);
  assert.deepEqual(store.get('a.ts:1-2'), { hash: 'h1', vector: Float32Array.from([1, 0]) });
  assert.equal(store.get('missing'), undefined);
  assert.equal(store.size, 2);
  assert.deepEqual(store.ids().sort(), ['a.ts:1-2', 'a.ts:3-4']);
  store.set('b.ts:1-2', 'h4', Float32Array.from([0, 1]));
  assert.deepEqual(store.idsIn('a.ts').sort(), ['a.ts:1-2', 'a.ts:3-4']);
  assert.deepEqual(store.idsIn('b.ts'), ['b.ts:1-2']);
  assert.deepEqual(store.files().sort(), ['a.ts', 'b.ts']);
  assert.equal(store.delete('a.ts:1-2'), true);
  assert.equal(store.delete('a.ts:1-2'), false);
  assert.deepEqual(store.idsIn('a.ts'), ['a.ts:3-4']);
  assert.equal(store.deleteFile('a.ts'), 1);
  assert.equal(store.deleteFile('a.ts'), 0);
  assert.deepEqual(store.ids(), ['b.ts:1-2']);
  assert.equal(store.all().length, 1);
  assert.equal([...store.entries()][0].id, 'b.ts:1-2');
});

test('VectorStore snapshots round-trip with rounded vectors and tolerate corruption', () => {
  const store = new VectorStore(3, 'fake/model');
  store.set('a.ts:1-2', 'h1', Float32Array.from([0.123456, -0.5, 1]));
  const snapshot = store.toSnapshot();
  assert.equal(snapshot.version, 1);
  assert.equal(snapshot.model, 'fake/model');
  assert.equal(snapshot.dimensions, 3);
  assert.deepEqual(snapshot.vectors['a.ts:1-2'], { hash: 'h1', vector: [0.12346, -0.5, 1] });

  const restored = VectorStore.fromSnapshot(JSON.parse(JSON.stringify(snapshot)));
  assert.ok(restored);
  assert.equal(restored.model, 'fake/model');
  assert.equal(restored.dimensions, 3);
  assert.equal(restored.get('a.ts:1-2')?.hash, 'h1');
  assert.ok(Math.abs((restored.get('a.ts:1-2')?.vector[0] ?? 0) - 0.12346) < 1e-6);

  for (const corrupt of [
    null,
    42,
    'text',
    [],
    {},
    { vectors: [] },
    { vectors: { 'a.ts:1-2': { hash: 'h1', vector: [1, 2] } }, dimensions: 3 },
    { version: 2, vectors: {} },
    { dimensions: 0, vectors: {} },
    { model: 7, vectors: {} },
    { vectors: { 'not-a-chunk-id': { hash: 'h1', vector: [1] } } },
    { vectors: { 'a.ts:1-2': { hash: 1, vector: [1] } } },
    { vectors: { 'a.ts:1-2': { hash: 'h1', vector: ['x'] } } },
    { vectors: { 'a.ts:1-2': { hash: 'h1', vector: [1], extra: true } }, dimensions: 2 },
  ]) {
    assert.equal(VectorStore.fromSnapshot(corrupt), null, JSON.stringify(corrupt));
  }
});

test('saveVectorStore and loadVectorStore round-trip through a temp dir', async () => {
  const dir = await mkdtemp(nodePath.join(os.tmpdir(), 'zai-vectors-'));
  try {
    assert.equal(await loadVectorStore(dir), null);
    const store = new VectorStore(2, 'fake/model');
    store.set('a.ts:1-2', 'h1', Float32Array.from([1, 0]));
    await saveVectorStore(nodePath.join(dir, 'nested'), store);
    const loaded = await loadVectorStore(nodePath.join(dir, 'nested'));
    assert.ok(loaded);
    assert.deepEqual(loaded.ids(), ['a.ts:1-2']);
    assert.equal(loaded.model, 'fake/model');

    const file = nodePath.join(dir, 'nested', 'vectors.json');
    assert.equal(JSON.parse(await readFile(file, 'utf8')).vectors['a.ts:1-2'].vector[0], 1);
    await writeFile(file, '{not json', 'utf8');
    assert.equal(await loadVectorStore(nodePath.join(dir, 'nested')), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('SemanticIndex without a provider is inert', async () => {
  const index = new SemanticIndex({ provider: undefined, store: new VectorStore() });
  assert.equal(index.ready, false);
  assert.deepEqual(await index.indexChunks('a.ts', [chunk(1, 2, 'x')]), { embedded: 0, reused: 0 });
  assert.deepEqual(await index.search('x', 5), []);
});

test('SemanticIndex embeds new chunks, reuses unchanged ones and re-embeds changes', async () => {
  const provider = new FakeProvider();
  const statuses: IndexStatus[] = [];
  const index = new SemanticIndex({
    provider,
    store: new VectorStore(),
    onStatus: (status) => statuses.push(status),
  });
  const chunks = [chunk(1, 5, 'export function alpha() {}'), chunk(6, 10, 'export const beta = 1;')];
  assert.deepEqual(await index.indexChunks('a.ts', chunks), { embedded: 2, reused: 0 });
  assert.equal(index.ready, true);
  assert.equal(provider.calls.length, 1);
  assert.deepEqual(provider.calls[0], chunks.map((item) => item.text));
  assert.deepEqual(statuses, [{ state: 'ready', semantic: true }]);

  assert.deepEqual(await index.indexChunks('a.ts', chunks), { embedded: 0, reused: 2 });
  assert.equal(provider.calls.length, 1);
  assert.deepEqual(statuses, [{ state: 'ready', semantic: true }]);

  const edited = [chunks[0], chunk(6, 10, 'export const beta = 2;')];
  assert.deepEqual(await index.indexChunks('a.ts', edited), { embedded: 1, reused: 1 });
  assert.equal(provider.calls.length, 2);
  assert.deepEqual(provider.calls[1], ['export const beta = 2;']);
  assert.equal(index.store.size, 2);
});

test('SemanticIndex embeds in batches and drops orphans when line ranges move', async () => {
  const provider = new FakeProvider();
  const index = new SemanticIndex({ provider, store: new VectorStore() });
  const many = Array.from({ length: EMBED_BATCH_SIZE * 2 + 3 }, (_, i) =>
    chunk(i * 2 + 1, i * 2 + 2, `line ${i}`)
  );
  const result = await index.indexChunks('big.ts', many);
  assert.equal(result.embedded, many.length);
  assert.deepEqual(
    provider.calls.map((call) => call.length),
    [EMBED_BATCH_SIZE, EMBED_BATCH_SIZE, 3]
  );

  const moved = [chunk(1, many.length * 2, 'line 0\nline 1')];
  assert.deepEqual(await index.indexChunks('big.ts', moved), { embedded: 1, reused: 0 });
  assert.deepEqual(index.store.ids(), ['big.ts:1-' + many.length * 2]);
});

test('SemanticIndex removeFile empties the index and flips readiness', async () => {
  const provider = new FakeProvider();
  const statuses: IndexStatus[] = [];
  const index = new SemanticIndex({
    provider,
    store: new VectorStore(),
    onStatus: (status) => statuses.push(status),
  });
  await index.indexChunks('a.ts', [chunk(1, 2, 'a')]);
  await index.indexChunks('b.ts', [chunk(1, 2, 'b')]);
  assert.equal(index.store.size, 2);
  index.removeFile('a.ts');
  assert.deepEqual(index.store.ids(), ['b.ts:1-2']);
  assert.equal(index.ready, true);
  index.removeFile('b.ts');
  assert.equal(index.ready, false);
  assert.deepEqual(statuses, [
    { state: 'ready', semantic: true },
    { state: 'ready', semantic: false },
  ]);
  assert.deepEqual(await index.search('a', 5), []);
});

test('SemanticIndex prune drops files the keeper rejects', async () => {
  const provider = new FakeProvider();
  const index = new SemanticIndex({ provider, store: new VectorStore() });
  await index.indexChunks('a.ts', [chunk(1, 2, 'a')]);
  await index.indexChunks('b.ts', [chunk(1, 2, 'b'), chunk(3, 4, 'b2')]);
  assert.equal(index.prune((path) => path === 'a.ts'), 2);
  assert.deepEqual(index.store.files(), ['a.ts']);
  assert.equal(index.prune(() => true), 0);
});

test('SemanticIndex search ranks the chunk equal to the query first', async () => {
  const provider = new FakeProvider();
  const index = new SemanticIndex({ provider, store: new VectorStore() });
  await index.indexChunks('alpha.ts', [chunk(1, 5, 'export function parseGitignore() {}')]);
  await index.indexChunks('beta.ts', [chunk(1, 5, 'export function parseUrl() {}')]);
  await index.indexChunks('gamma.ts', [chunk(1, 5, 'export const limit = 10;')]);
  const results = await index.search('export function parseUrl() {}', 3);
  assert.equal(results.length, 3);
  assert.equal(results[0].id, 'beta.ts:1-5');
  assert.ok(results[0].score > 0.999);
  assert.ok(results[0].score >= results[1].score && results[1].score >= results[2].score);
  assert.deepEqual(await index.search('anything', 0), []);
});

test('SemanticIndex resets vectors that came from another model or width', async () => {
  const otherModel = new VectorStore(8, 'other/model');
  otherModel.set('a.ts:1-2', 'h', fakeVector('a'));
  const index = new SemanticIndex({ provider: new FakeProvider(), store: otherModel });
  assert.equal(index.store.size, 0);
  assert.equal(index.store.model, 'fake/model');
  assert.equal(index.ready, false);

  const otherWidth = new VectorStore(16, 'fake/model');
  otherWidth.set('a.ts:1-2', 'h', Float32Array.from({ length: 16 }, () => 1));
  const index2 = new SemanticIndex({ provider: new FakeProvider(), store: otherWidth });
  assert.equal(index2.store.size, 0);
  assert.equal(index2.store.dimensions, 8);

  const same = new VectorStore(undefined, 'fake/model');
  same.set('a.ts:1-2', 'h', fakeVector('a'));
  const index3 = new SemanticIndex({ provider: new FakeProvider(), store: same });
  assert.equal(index3.store.size, 1);
  assert.equal(index3.store.dimensions, 8);
  assert.equal(index3.ready, true);
});

test('SemanticIndex propagates provider failures without losing stored vectors', async () => {
  const provider = new FakeProvider();
  const index = new SemanticIndex({ provider, store: new VectorStore() });
  await index.indexChunks('a.ts', [chunk(1, 2, 'keep')]);
  provider.failNext = new Error('worker exploded');
  await assert.rejects(index.indexChunks('b.ts', [chunk(1, 2, 'new')]), /worker exploded/);
  assert.equal(index.store.size, 1);
  assert.deepEqual(
    (await index.search('keep', 5)).map((item) => item.id),
    ['a.ts:1-2']
  );
});

/** A fake worker channel: tests drive it by emitting messages by hand. */
function fakeChannel(options: { embedTimeoutMs?: number; dimensions?: number } = {}) {
  const sent: ParentMessage[] = [];
  let handler: ((message: WorkerMessage) => void) | undefined;
  let terminated = false;
  const provider = new WorkerEmbeddingProvider({
    model: 'fake/model',
    send: (message) => sent.push(message),
    onMessage: (callback) => {
      handler = callback;
    },
    dimensions: options.dimensions,
    embedTimeoutMs: options.embedTimeoutMs,
    terminate: () => {
      terminated = true;
    },
  });
  return {
    provider,
    sent,
    emit: (message: WorkerMessage) => handler?.(message),
    get terminated() {
      return terminated;
    },
  };
}

test('WorkerEmbeddingProvider posts embed jobs and resolves results by id', async () => {
  const channel = fakeChannel();
  const first = channel.provider.embed(['one', 'two']);
  const second = channel.provider.embed(['three']);
  assert.deepEqual(channel.sent, [
    { type: 'embed', id: 1, texts: ['one', 'two'] },
    { type: 'embed', id: 2, texts: ['three'] },
  ]);
  channel.emit({ type: 'result', id: 2, vectors: [[3, 0]] });
  channel.emit({ type: 'result', id: 1, vectors: [[1, 0], [0, 1]] });
  assert.deepEqual(
    (await first).map((vector) => [...vector]),
    [[1, 0], [0, 1]]
  );
  assert.deepEqual(
    (await second).map((vector) => [...vector]),
    [[3, 0]]
  );
  assert.equal(channel.provider.dimensions, 2);
  assert.deepEqual(await channel.provider.embed([]), []);
  assert.equal(channel.provider.model, 'fake/model');
});

test('WorkerEmbeddingProvider takes dimensions from ready and rejects the failing job only', async () => {
  const channel = fakeChannel();
  channel.emit({ type: 'ready', model: 'fake/model', dimensions: 384 });
  assert.equal(channel.provider.dimensions, 384);
  const good = channel.provider.embed(['good']);
  const bad = channel.provider.embed(['bad']);
  channel.emit({ type: 'error', id: 2, message: 'bad text' });
  channel.emit({ type: 'result', id: 1, vectors: [[1]] });
  await assert.rejects(bad, /bad text/);
  assert.equal((await good).length, 1);
  // A result for an unknown id is ignored.
  channel.emit({ type: 'result', id: 99, vectors: [[1]] });
});

test('WorkerEmbeddingProvider fails every pending job on an unscoped error', async () => {
  const channel = fakeChannel();
  const a = channel.provider.embed(['a']);
  const b = channel.provider.embed(['b']);
  channel.emit({ type: 'error', message: 'model missing' });
  await assert.rejects(a, /model missing/);
  await assert.rejects(b, /model missing/);
  await assert.rejects(channel.provider.embed(['c']), /disposed/);
});

test('WorkerEmbeddingProvider times out a silent batch and disposes cleanly', async () => {
  const channel = fakeChannel({ embedTimeoutMs: 15 });
  await assert.rejects(channel.provider.embed(['slow']), /timed out after 15 ms/);
  // A late result for the abandoned id is dropped.
  channel.emit({ type: 'result', id: 1, vectors: [[1]] });

  const pending = channel.provider.embed(['x']);
  const disposed = channel.provider.dispose();
  await assert.rejects(pending, /disposed/);
  assert.deepEqual(channel.sent.at(-1), { type: 'dispose' });
  await disposed;
  // Disposing twice is a no-op.
  await channel.provider.dispose();
});

test('WorkerEmbeddingProvider.create returns undefined for a missing worker script', async () => {
  const logs: string[] = [];
  const provider = await WorkerEmbeddingProvider.create({
    workerScript: nodePath.join(os.tmpdir(), 'definitely-missing-embed-worker.js'),
    model: 'fake/model',
    cacheDir: nodePath.join(os.tmpdir(), 'zai-models-unused'),
    log: (message) => logs.push(message),
  });
  assert.equal(provider, undefined);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /worker script not found/);
});
