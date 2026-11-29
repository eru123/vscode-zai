import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ApplyAdapter, EditEntry } from '../src/edit/review';
import { applyFileEdits, detailsFor } from '../src/edit/review';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

class MemoryFs implements ApplyAdapter {
  readonly files = new Map<string, string>();

  async readFile(path: string): Promise<Uint8Array | undefined> {
    const text = this.files.get(path);
    return text === undefined ? undefined : encoder.encode(text);
  }

  async writeFile(path: string, content: string): Promise<void> {
    this.files.set(path, content);
  }

  async deleteFile(path: string): Promise<void> {
    this.files.delete(path);
  }
}

/** A stand-in for workspace.applyEdit: records each group and applies it as a unit. */
function fakeHost(fs: MemoryFs, behaviour: 'apply' | 'refuse' | 'throw' = 'apply') {
  const calls: EditEntry[][] = [];
  const applyEdit = async (entries: readonly EditEntry[]): Promise<boolean> => {
    calls.push(entries.map((entry) => ({ ...entry })));
    if (behaviour === 'throw') {
      throw new Error('the host refused');
    }
    if (behaviour === 'refuse') {
      return false;
    }
    for (const entry of entries) {
      if (entry.remove) {
        fs.files.delete(entry.path);
      } else {
        fs.files.set(entry.path, entry.content);
      }
    }
    return true;
  };
  return { calls, applyEdit };
}

test('a change and a new file go to the host as one group, with snapshots, diffs, and created flags', async () => {
  const fs = new MemoryFs();
  fs.files.set('/ws/a.ts', 'one\ntwo\n');
  const host = fakeHost(fs);

  const result = await applyFileEdits(
    [
      { path: '/ws/a.ts', content: 'one\nTWO\n' },
      { path: '/ws/new.ts', content: 'x\n' },
    ],
    { adapter: fs, applyEdit: host.applyEdit, now: () => 42 }
  );

  assert.equal(host.calls.length, 1, 'one host edit for the whole group');
  const [group] = host.calls;
  assert.equal(group.length, 2);
  assert.equal(decoder.decode(group[0].original), 'one\ntwo\n', 'the existing file carries its snapshot');
  assert.equal(group[1].original, undefined, 'a new file has no snapshot');
  assert.equal(fs.files.get('/ws/a.ts'), 'one\nTWO\n');
  assert.equal(fs.files.get('/ws/new.ts'), 'x\n');

  assert.deepEqual(
    result.applied.map((edit) => [edit.path, edit.created, edit.added, edit.removed]),
    [
      ['/ws/a.ts', false, 1, 1],
      ['/ws/new.ts', true, 1, 0],
    ]
  );
  assert.match(result.applied[0].diff, /-two\n\+TWO/);
  assert.equal(result.applied[1].diff, '--- a/ws/new.ts\n+++ b/ws/new.ts\n@@ -0,0 +1,1 @@\n+x');
  assert.equal(result.appliedAt, 42);

  const details = detailsFor(result.applied);
  assert.deepEqual(details.files, ['/ws/a.ts', '/ws/new.ts']);
  assert.equal(details.diffs['/ws/a.ts'], result.applied[0].diff);
  assert.equal(details.diffs['/ws/new.ts'], result.applied[1].diff);
  assert.equal(details.added, 2);
  assert.equal(details.removed, 1);
});

test('undo puts the original back and removes the created file, again as one group', async () => {
  const fs = new MemoryFs();
  fs.files.set('/ws/a.ts', 'one\ntwo\n');
  const host = fakeHost(fs);
  const result = await applyFileEdits(
    [
      { path: '/ws/a.ts', content: 'changed\n' },
      { path: '/ws/new.ts', content: 'x\n' },
    ],
    { adapter: fs, applyEdit: host.applyEdit }
  );

  await result.undo();

  assert.equal(host.calls.length, 2, 'the undo is a second host edit');
  const group = host.calls[1];
  assert.equal(group[0].remove, undefined);
  assert.equal(group[0].content, 'one\ntwo\n');
  assert.equal(decoder.decode(group[0].original), 'one\ntwo\n');
  assert.equal(group[1].remove, true, 'a created file is removed on undo');
  assert.equal(fs.files.get('/ws/a.ts'), 'one\ntwo\n');
  assert.equal(fs.files.has('/ws/new.ts'), false);
});

test('without a host edit the adapter writes, and undo restores through it', async () => {
  const fs = new MemoryFs();
  fs.files.set('/ws/a.ts', 'old\n');
  const result = await applyFileEdits(
    [
      { path: '/ws/a.ts', content: 'new\n' },
      { path: '/ws/b.ts', content: 'made\n' },
    ],
    { adapter: fs }
  );
  assert.equal(fs.files.get('/ws/a.ts'), 'new\n');
  assert.equal(fs.files.get('/ws/b.ts'), 'made\n');
  assert.ok(result.appliedAt > 0, 'the clock defaults to now');
  assert.deepEqual(result.applied.map((edit) => edit.created), [false, true]);

  await result.undo();
  assert.equal(fs.files.get('/ws/a.ts'), 'old\n');
  assert.equal(fs.files.has('/ws/b.ts'), false);
});

test('a host that refuses or throws falls back to the adapter', async () => {
  for (const behaviour of ['refuse', 'throw'] as const) {
    const fs = new MemoryFs();
    const host = fakeHost(fs, behaviour);
    const result = await applyFileEdits([{ path: '/ws/a.ts', content: 'landed\n' }], {
      adapter: fs,
      applyEdit: host.applyEdit,
    });
    assert.equal(host.calls.length, 1);
    assert.equal(fs.files.get('/ws/a.ts'), 'landed\n', behaviour);
    await result.undo();
    assert.equal(fs.files.has('/ws/a.ts'), false, `${behaviour}: undo removes the created file`);
  }
});

test('undo only rewinds the apply it belongs to', async () => {
  const fs = new MemoryFs();
  fs.files.set('/ws/a.ts', 'v1\n');
  const first = await applyFileEdits([{ path: '/ws/a.ts', content: 'v2\n' }], { adapter: fs });
  const second = await applyFileEdits([{ path: '/ws/a.ts', content: 'v3\n' }], { adapter: fs });
  await second.undo();
  assert.equal(fs.files.get('/ws/a.ts'), 'v2\n');
  await first.undo();
  assert.equal(fs.files.get('/ws/a.ts'), 'v1\n');
});

test('an empty group is a no-op with nothing to undo', async () => {
  const fs = new MemoryFs();
  const result = await applyFileEdits([], { adapter: fs });
  assert.deepEqual(result.applied, []);
  assert.deepEqual(detailsFor(result.applied), { files: [], diffs: {}, added: 0, removed: 0 });
  await result.undo();
  assert.equal(fs.files.size, 0);
});
