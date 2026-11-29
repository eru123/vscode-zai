import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { SessionStore, workspaceStorageKey } from '../src/core/sessionStore';
import type { Session } from '../src/chat/session';

function session(id: string, updatedAt: number): Session {
  return {
    id,
    title: `Chat ${id}`,
    createdAt: updatedAt,
    updatedAt,
    mode: 'ask',
    model: 'glm-5.3',
    messages: [],
  };
}

async function tempDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), 'zai-sessions-'));
}

test('sessions round-trip through the store', async () => {
  const dir = await tempDir();
  const store = new SessionStore(dir);
  const original: Session = {
    ...session('abc', 5),
    messages: [
      { id: 'u1', role: 'user', text: 'hello', attachments: [], createdAt: 5 },
      { id: 'a1', role: 'assistant', steps: [{ text: 'hi', toolCalls: [] }], createdAt: 5 },
    ],
  };
  await store.save(original);
  const loaded = await store.load();
  assert.equal(loaded.length, 1);
  assert.deepEqual(loaded[0], original);
});

test('list is sorted by updatedAt, newest first', async () => {
  const dir = await tempDir();
  const store = new SessionStore(dir);
  await store.save(session('old', 1));
  await store.save(session('new', 3));
  await store.save(session('mid', 2));
  const list = await store.list();
  assert.deepEqual(
    list.map((summary) => summary.id),
    ['new', 'mid', 'old']
  );
});

test('prune keeps the newest sessions and deletes the rest', async () => {
  const dir = await tempDir();
  const store = new SessionStore(dir);
  for (let i = 1; i <= 5; i++) {
    await store.save(session(`s${i}`, i));
  }
  const removed = await store.prune(2);
  assert.equal(removed, 3);
  const names = (await fs.readdir(dir)).sort();
  assert.deepEqual(names, ['s4.json', 's5.json']);
});

test('corrupt files are skipped and reported', async () => {
  const dir = await tempDir();
  const store = new SessionStore(dir);
  const corrupt: string[] = [];
  store.onCorrupt = (file) => corrupt.push(file);
  await fs.writeFile(path.join(dir, 'broken.json'), '{not json', 'utf8');
  await fs.writeFile(path.join(dir, 'invalid.json'), JSON.stringify({ id: 'x' }), 'utf8');
  await store.save(session('good', 1));
  const loaded = await store.load();
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0].id, 'good');
  assert.equal(corrupt.length, 2);
  assert.ok(corrupt.some((file) => file.endsWith('broken.json')));
  assert.ok(corrupt.some((file) => file.endsWith('invalid.json')));
});

test('save is atomic and leaves no temporary file behind', async () => {
  const dir = await tempDir();
  const store = new SessionStore(dir);
  await store.save(session('abc', 1));
  const names = await fs.readdir(dir);
  assert.deepEqual(names, ['abc.json']);
  const raw = await fs.readFile(path.join(dir, 'abc.json'), 'utf8');
  assert.equal(JSON.parse(raw).id, 'abc');
  assert.ok(raw.endsWith('\n'));
});

test('delete removes the file and tolerates a missing one', async () => {
  const dir = await tempDir();
  const store = new SessionStore(dir);
  await store.save(session('gone', 1));
  await store.delete('gone');
  await store.delete('never-existed');
  assert.deepEqual(await fs.readdir(dir), []);
});

test('workspaceStorageKey is stable across order and 16 hex characters', () => {
  const a = workspaceStorageKey(['/apps/one', '/apps/two']);
  const b = workspaceStorageKey(['/apps/two', '/apps/one']);
  assert.equal(a, b);
  assert.match(a, /^[0-9a-f]{16}$/);
  assert.notEqual(a, workspaceStorageKey(['/apps/one']));
});
