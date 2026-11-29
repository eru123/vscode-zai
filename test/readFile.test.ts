import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ToolContext } from '../src/agent/tools';
import { createListDirTool, createReadFileTool } from '../src/tools/readFs';
import type { DirEntry } from '../src/tools/readFs';

const encoder = new TextEncoder();

/** An in-memory file system: enough for resolution, listing, and content. */
class FakeFs {
  readonly files = new Map<string, Uint8Array>();
  readonly dirs = new Set<string>();
  readonly listings = new Map<string, DirEntry[]>();

  add(path: string, text: string): this {
    this.files.set(path, encoder.encode(text));
    return this;
  }

  readFile = async (path: string): Promise<Uint8Array> => {
    const bytes = this.files.get(path);
    if (!bytes) {
      throw new Error(`ENOENT: ${path}`);
    }
    return bytes;
  };

  stat = async (path: string): Promise<{ isFile: boolean; isDirectory: boolean } | undefined> => {
    if (this.files.has(path)) {
      return { isFile: true, isDirectory: false };
    }
    if (this.dirs.has(path)) {
      return { isFile: false, isDirectory: true };
    }
    return undefined;
  };

  readdir = async (path: string): Promise<DirEntry[]> => this.listings.get(path) ?? [];
}

function context(folders: string[] = ['/ws']): ToolContext {
  return {
    workspaceFolders: folders,
    trusted: true,
    policy: {
      allowOutsideWorkspace: false,
      commandDenylist: [],
      commandAsklist: [],
      secretPatterns: ['.env', '.env.*', '*.pem', '*.key'],
    },
    token: { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) },
    log() {},
    ui: { ask: async () => undefined, confirm: async () => true, plan() {}, notify() {} },
  };
}

test('a relative path resolves against the first workspace folder that has it', async () => {
  const fsx = new FakeFs().add('/ws/one/keep.txt', 'keep').add('/ws/two/x.txt', 'hello\nworld');
  const tool = createReadFileTool({ readFile: fsx.readFile, stat: fsx.stat });

  const result = await tool.run({ path: 'x.txt' }, context(['/ws/one', '/ws/two']));

  assert.equal(result.content, '1: hello\n2: world');
  assert.deepEqual(result.details, { path: 'x.txt', lines: [1, 2], truncated: false });
});

test('an absolute path is read as given', async () => {
  const fsx = new FakeFs().add('/ws/two/x.txt', 'hello');
  const tool = createReadFileTool({ readFile: fsx.readFile, stat: fsx.stat });

  const result = await tool.run({ path: '/ws/two/x.txt' }, context(['/ws/one']));

  assert.equal(result.content, '1: hello');
  assert.equal(result.details?.path, '/ws/two/x.txt');
});

test('a secret file is refused before it is ever read', async () => {
  const fsx = new FakeFs().add('/ws/.env', 'TOKEN=nope');
  let reads = 0;
  const tool = createReadFileTool({
    readFile: async (path) => {
      reads += 1;
      return fsx.readFile(path);
    },
    stat: fsx.stat,
  });

  await assert.rejects(() => tool.run({ path: '.env' }, context()), /secret/);
  assert.equal(reads, 0);
});

test('a binary file is refused', async () => {
  const fsx = new FakeFs();
  fsx.files.set('/ws/logo.png', new Uint8Array([0x89, 0x50, 0x00, 0x4e, 0x47]));
  const tool = createReadFileTool({ readFile: fsx.readFile, stat: fsx.stat });

  await assert.rejects(() => tool.run({ path: 'logo.png' }, context()), /binary/);
});

test('the line range selects the lines that come back', async () => {
  const fsx = new FakeFs().add('/ws/a.txt', 'one\ntwo\nthree\nfour');
  const tool = createReadFileTool({ readFile: fsx.readFile, stat: fsx.stat });

  const result = await tool.run({ path: 'a.txt', startLine: 2, endLine: 3 }, context());

  assert.equal(result.content, '2: two\n3: three');
  assert.deepEqual(result.details?.lines, [2, 3]);
});

test('a range past the end and a missing file are errors', async () => {
  const fsx = new FakeFs().add('/ws/a.txt', 'one\ntwo');
  const tool = createReadFileTool({ readFile: fsx.readFile, stat: fsx.stat });

  await assert.rejects(() => tool.run({ path: 'nope.txt' }, context()), /File not found: nope\.txt/);
  await assert.rejects(() => tool.run({ path: 'a.txt', startLine: 9 }, context()), /past the end/);
});

test('a long read is capped and says so', async () => {
  const fsx = new FakeFs();
  fsx.files.set('/ws/big.txt', encoder.encode(`${'x'.repeat(200)}\n`.repeat(500)));
  const tool = createReadFileTool({ readFile: fsx.readFile, stat: fsx.stat });

  const result = await tool.run({ path: 'big.txt' }, context());

  assert.equal(result.details?.truncated, true);
  assert.equal((result.content ?? '').length <= 61_000, true);
  assert.match(result.content ?? '', /characters truncated/);
});

test('list_dir puts directories first and never shows the git database', async () => {
  const fsx = new FakeFs();
  fsx.dirs.add('/ws').add('/ws/src').add('/ws/.git');
  fsx.listings.set('/ws', [
    { name: 'b.txt', kind: 'file' },
    { name: 'src', kind: 'dir' },
    { name: '.git', kind: 'dir' },
    { name: 'a.txt', kind: 'file' },
  ]);
  fsx.listings.set('/ws/src', [{ name: 'a.ts', kind: 'file' }]);
  const tool = createListDirTool({ readdir: fsx.readdir, stat: fsx.stat });

  const result = await tool.run({ depth: 2 }, context());

  assert.equal(result.content, 'dir  src\nfile src/a.ts\nfile a.txt\nfile b.txt');
  assert.deepEqual(result.details, { path: 'ws', entries: 4, truncated: false });
});

test('list_dir without a workspace folder is an error', async () => {
  const tool = createListDirTool({ readdir: new FakeFs().readdir, stat: new FakeFs().stat });

  await assert.rejects(() => tool.run({}, context([])), /No workspace folder is open/);
});
