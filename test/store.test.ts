import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as os from 'node:os';
import * as nodePath from 'node:path';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { loadIndex, saveIndex, type IndexSnapshot } from '../src/index/store';

function snapshot(): IndexSnapshot {
  return {
    version: 1,
    workspaceKey: 'abc123',
    createdAt: 123456,
    files: {
      'src/a.ts': {
        mtime: 10,
        size: 25,
        languageId: 'typescript',
        chunks: [{ startLine: 1, endLine: 2, text: 'export const a = 1;\n', symbol: 'a' }],
        symbols: [{ name: 'a', kind: 'const', line: 1 }],
      },
    },
  };
}

test('saveIndex and loadIndex round-trip in a temp dir', async () => {
  const dir = await mkdtemp(nodePath.join(os.tmpdir(), 'zai-index-'));
  try {
    const expected = snapshot();
    await saveIndex(dir, expected);
    const loaded = await loadIndex(dir);
    assert.deepEqual(loaded, expected);

    const raw = JSON.parse(await readFile(nodePath.join(dir, 'lexicon.json'), 'utf8'));
    assert.equal(raw.workspaceKey, 'abc123');
    assert.equal(raw.version, 1);
    assert.equal(raw.files['src/a.ts'].languageId, 'typescript');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('saveIndex creates nested directories', async () => {
  const dir = await mkdtemp(nodePath.join(os.tmpdir(), 'zai-index-'));
  try {
    const nested = nodePath.join(dir, 'deep', 'nested');
    await saveIndex(nested, snapshot());
    const loaded = await loadIndex(nested);
    assert.equal(loaded?.workspaceKey, 'abc123');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('loadIndex returns null for missing, corrupt and foreign snapshots', async () => {
  const dir = await mkdtemp(nodePath.join(os.tmpdir(), 'zai-index-'));
  try {
    assert.equal(await loadIndex(nodePath.join(dir, 'missing')), null);

    await writeFile(nodePath.join(dir, 'lexicon.json'), '{not json', 'utf8');
    assert.equal(await loadIndex(dir), null);

    await writeFile(nodePath.join(dir, 'lexicon.json'), '{"version": 2}', 'utf8');
    assert.equal(await loadIndex(dir), null);

    await writeFile(
      nodePath.join(dir, 'lexicon.json'),
      JSON.stringify({ version: 1, workspaceKey: 'k', createdAt: 1, files: [] }),
      'utf8'
    );
    assert.equal(await loadIndex(dir), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
