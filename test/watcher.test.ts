import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as nodePath from 'node:path';
import {
  WorkspaceWatcher,
  collectExcludePatterns,
  expandBraces,
  type EditorExcludeSettings,
  type WatcherCrawlResult,
  type WatcherDeps,
  type WatcherFs,
  type WatcherStat,
} from '../src/index/watcher';

interface FakeEntry {
  text: string;
  mtime: number;
}

/**
 * An in-memory workspace behind `WatcherFs`. Unlike the editor, its
 * `findFiles` applies no exclude at all, so the watcher's own `IgnoreStack`
 * has to be what keeps excluded files out; the exclude it was handed is
 * recorded so the test can check the editor would have skipped them too.
 */
class FakeWorkspace implements WatcherFs {
  readonly files = new Map<string, FakeEntry>();
  readonly directories = new Set<string>();
  readonly findCalls: { include: string; exclude: string | undefined; maxResults?: number }[] = [];
  readonly reads: string[] = [];
  watchCallback?: (kind: 'create' | 'change' | 'delete', fsPath: string) => void;
  watchDisposed = 0;

  constructor(readonly root: string) {}

  path(rel: string): string {
    return nodePath.join(this.root, rel);
  }

  add(rel: string, text: string, mtime = 1): this {
    this.files.set(this.path(rel), { text, mtime });
    return this;
  }

  asDirectory(rel: string): this {
    this.directories.add(this.path(rel));
    return this;
  }

  async findFiles(include: string, exclude: string | undefined, maxResults?: number): Promise<string[]> {
    this.findCalls.push({ include, exclude, maxResults });
    const name = include === '**/*' ? undefined : include.replace(/^\*\*\//, '');
    const all = [...this.files.keys()].filter(
      (fsPath) => name === undefined || nodePath.basename(fsPath) === name
    );
    return maxResults === undefined ? all : all.slice(0, maxResults);
  }

  async readFile(fsPath: string): Promise<Uint8Array | undefined> {
    const entry = this.files.get(fsPath);
    if (!entry) {
      return undefined;
    }
    this.reads.push(fsPath);
    return new TextEncoder().encode(entry.text);
  }

  async stat(fsPath: string): Promise<WatcherStat | undefined> {
    const entry = this.files.get(fsPath);
    if (!entry) {
      return undefined;
    }
    return { mtime: entry.mtime, size: entry.text.length, isDirectory: this.directories.has(fsPath) };
  }

  createFileSystemWatcher(
    onEvent: (kind: 'create' | 'change' | 'delete', fsPath: string) => void
  ): { dispose(): void } {
    this.watchCallback = onEvent;
    return {
      dispose: () => {
        this.watchDisposed++;
        this.watchCallback = undefined;
      },
    };
  }
}

/** The editor's settings as the watcher reads them, mutable per test. */
function makeSettings(): EditorExcludeSettings {
  return {
    filesExclude: {
      '**/node_modules': true,
      'hidden.ts': true,
      '**/.build': true,
      '**/dist': false,
    },
    searchExclude: {
      '**/search-hidden.ts': true,
      '**/*.{min,bundle}.js': true,
    },
    watcherExclude: {
      '**/.git/objects/**': true,
      'watcher-hidden.ts': false,
    },
    useIgnoreFiles: true,
  };
}

/** A settings-change subscription the test fires by hand. */
function makeSettingsEvents(): {
  onDidChangeSettings: NonNullable<WatcherDeps['onDidChangeSettings']>;
  fire: () => Promise<WatcherCrawlResult>;
  disposals: () => number;
} {
  let handler: (() => Promise<WatcherCrawlResult>) | undefined;
  let disposals = 0;
  return {
    onDidChangeSettings: (next) => {
      handler = next;
      return {
        dispose: () => {
          disposals++;
          handler = undefined;
        },
      };
    },
    fire: () => {
      assert.ok(handler, 'the watcher must have subscribed to settings changes');
      return handler!();
    },
    disposals: () => disposals,
  };
}

/** The `{a,b,c}` exclude string findFiles received, as a set of exact patterns. */
function excludeSet(exclude: string | undefined): Set<string> {
  assert.ok(exclude, 'findFiles must be given an exclude');
  assert.equal(exclude!.startsWith('{'), true);
  assert.equal(exclude!.endsWith('}'), true);
  return new Set(exclude!.slice(1, -1).split(','));
}

const SECRET_PATTERNS = ['.env', '.env.*', '*.pem'];
const INDEX_EXCLUDE = ['**/index-hidden.ts', '**/{foo,bar}-gen.ts'];

/** A workspace with one file per exclusion source, plus files that must survive. */
function fixture(): FakeWorkspace {
  const ws = new FakeWorkspace('/ws');
  ws.add('.gitignore', 'git-ignored/\n*.log\n');
  ws.add('.zaiignore', 'zai-ignored/\n');
  ws.add('keep.ts', 'export const keep = 1;\n');
  ws.add('watcher-hidden.ts', 'export const watcher = 1;\n');
  ws.add('pkg/hidden.ts', 'export const pkgHidden = 1;\n');
  // Nested ignore files are loaded up to depth 2 only.
  ws.add('pkg/.gitignore', 'gen/\n');
  ws.add('pkg/keep.ts', 'export const pkgKeep = 1;\n');
  ws.add('pkg/gen/skip.ts', 'export const generated = 1;\n');
  ws.add('pkg/other.log', 'log line\n');
  ws.add('a/b/.gitignore', 'deep-ignored/\n');
  ws.add('a/b/keep.ts', 'export const deepKeep = 1;\n');
  ws.add('a/b/deep-ignored/still-indexed.ts', 'export const deep = 1;\n');
  // files.exclude (`hidden.ts` is root-anchored, so pkg/hidden.ts survives).
  ws.add('hidden.ts', 'export const hidden = 1;\n');
  // search.exclude
  ws.add('search-hidden.ts', 'export const searchHidden = 1;\n');
  ws.add('lib/x.min.js', 'export const minified = 1;\n');
  // index.exclude
  ws.add('index-hidden.ts', 'export const indexHidden = 1;\n');
  ws.add('foo-gen.ts', 'export const fooGen = 1;\n');
  // secret patterns
  ws.add('.env', 'TOKEN=secret\n');
  ws.add('certs/server.pem', 'PRIVATE KEY\n');
  // .gitignore
  ws.add('git-ignored/x.ts', 'export const gitIgnored = 1;\n');
  ws.add('notes.log', 'log\n');
  // .zaiignore
  ws.add('zai-ignored/y.ts', 'export const zaiIgnored = 1;\n');
  return ws;
}

/** What survives every exclusion source in `fixture()`, sorted. */
const SURVIVORS = [
  '.gitignore',
  '.zaiignore',
  'a/b/.gitignore',
  'a/b/deep-ignored/still-indexed.ts',
  'a/b/keep.ts',
  'keep.ts',
  'pkg/.gitignore',
  'pkg/hidden.ts',
  'pkg/keep.ts',
  'watcher-hidden.ts',
];

/** Files in `fixture()` that every crawl must leave out. */
const EXCLUDED = [
  'hidden.ts',
  'search-hidden.ts',
  'lib/x.min.js',
  'index-hidden.ts',
  'foo-gen.ts',
  'pkg/gen/skip.ts',
  'pkg/other.log',
  'git-ignored/x.ts',
  'notes.log',
  'zai-ignored/y.ts',
  '.env',
  'certs/server.pem',
];

interface Harness {
  ws: FakeWorkspace;
  settings: EditorExcludeSettings;
  events: ReturnType<typeof makeSettingsEvents>;
  upserts: string[];
  removals: string[];
  watcher: (overrides?: Partial<WatcherDeps>) => WorkspaceWatcher;
}

function harness(): Harness {
  const ws = fixture();
  const settings = makeSettings();
  const events = makeSettingsEvents();
  const upserts: string[] = [];
  const removals: string[] = [];
  const watcher = (overrides: Partial<WatcherDeps> = {}) =>
    new WorkspaceWatcher({
      folders: [ws.root],
      fs: ws,
      exclude: INDEX_EXCLUDE,
      editorExcludes: () => settings,
      onDidChangeSettings: events.onDidChangeSettings,
      maxFileSizeKb: 1,
      secretPatterns: SECRET_PATTERNS,
      onUpsert: async (path) => {
        upserts.push(path);
      },
      onRemove: (path) => {
        removals.push(path);
      },
      ...overrides,
    });
  return { ws, settings, events, upserts, removals, watcher };
}

// --- pure helpers -----------------------------------------------------------------

test('collectExcludePatterns keeps truthy entries only, in source order, deduplicated', () => {
  const patterns = collectExcludePatterns(
    {
      filesExclude: { '**/node_modules': true, '**/dist': false, 'legacy': null },
      searchExclude: { '**/*.log': true, '**/node_modules': true },
      watcherExclude: { '**/.git/objects/**': true },
    },
    ['**/*.log', '  ', 'custom/**']
  );
  assert.deepEqual(patterns, [
    '**/node_modules',
    '**/node_modules/**',
    '**/*.log',
    '**/*.log/**',
    '**/.git/objects/**',
    'custom/**',
  ]);
});

test('collectExcludePatterns treats a { when } value as on, like any other truthy value', () => {
  const patterns = collectExcludePatterns({
    filesExclude: { '**/*.js': { when: '$(basename) != *.ts.js' }, '**/off': false },
  });
  assert.deepEqual(patterns, ['**/*.js', '**/*.js/**']);
});

test('collectExcludePatterns works without editor settings and without extras', () => {
  assert.deepEqual(collectExcludePatterns(undefined), []);
  assert.deepEqual(collectExcludePatterns(null), []);
  assert.deepEqual(collectExcludePatterns({}), []);
  assert.deepEqual(collectExcludePatterns({}, ['dist']), ['dist', 'dist/**']);
});

test('collectExcludePatterns expands braces before adding the /** form', () => {
  const patterns = collectExcludePatterns(
    { searchExclude: { '**/*.{min,bundle}.js': true } },
    ['**/{foo,bar}-gen.ts', '**/already/**']
  );
  assert.deepEqual(patterns, [
    '**/*.min.js',
    '**/*.min.js/**',
    '**/*.bundle.js',
    '**/*.bundle.js/**',
    '**/foo-gen.ts',
    '**/foo-gen.ts/**',
    '**/bar-gen.ts',
    '**/bar-gen.ts/**',
    '**/already/**',
  ]);
});

test('collectExcludePatterns never turns an empty pattern into /**', () => {
  assert.deepEqual(collectExcludePatterns({ filesExclude: { '': true, '   ': true } }), []);
  assert.deepEqual(collectExcludePatterns({}, ['']), []);
});

test('collectExcludePatterns leaves negations alone', () => {
  assert.deepEqual(collectExcludePatterns({}, ['**/generated/**', '!**/generated/keep.ts']), [
    '**/generated/**',
    '!**/generated/keep.ts',
  ]);
});

test('expandBraces handles nesting, multiple groups, and leaves malformed globs alone', () => {
  assert.deepEqual(expandBraces('plain.ts'), ['plain.ts']);
  assert.deepEqual(expandBraces('**/{out,dist}'), ['**/out', '**/dist']);
  assert.deepEqual(expandBraces('{a,b}/{x,y}'), ['a/x', 'a/y', 'b/x', 'b/y']);
  assert.deepEqual(expandBraces('{a,{b,c}}'), ['a', 'b', 'c']);
  assert.deepEqual(expandBraces('no{close'), ['no{close']);
  assert.deepEqual(expandBraces('}stray{'), ['}stray{']);
  assert.deepEqual(expandBraces('{a,}'), ['a', '']);
  assert.deepEqual(expandBraces('{}.txt'), ['.txt']);
  // Character classes are not alternatives.
  assert.deepEqual(expandBraces('**/[a,b].ts'), ['**/[a,b].ts']);
});

test('expandBraces caps runaway expansions', () => {
  const seven = '{1,2}'.repeat(7);
  const expanded = expandBraces(seven);
  assert.equal(expanded.length, 64);
  assert.ok(expanded.every((pattern) => /^[12]{7}$/.test(pattern)));
});

// --- crawl exclusions -------------------------------------------------------------

test('the crawl skips files.exclude, search.exclude, index.exclude, ignore files and secrets', async () => {
  const h = harness();
  const result = await h.watcher().start();
  assert.equal(result.complete, true);
  assert.equal(result.files, SURVIVORS.length);
  assert.deepEqual([...result.paths].sort(), SURVIVORS);
  assert.deepEqual([...h.upserts].sort(), SURVIVORS);
  assert.deepEqual(h.removals, []);
  for (const excluded of EXCLUDED) {
    assert.equal(h.upserts.includes(excluded), false, `${excluded} must not be indexed`);
  }
});

test('the findFiles exclude carries the editor and index excludes, and only the enabled ones', async () => {
  const h = harness();
  await h.watcher().start();
  const crawl = h.ws.findCalls.find((call) => call.include === '**/*');
  const exclude = excludeSet(crawl?.exclude);
  for (const expected of [
    // built-in
    '**/node_modules/**',
    '**/.git/**',
    // files.exclude, plus the /** form for directories
    '**/node_modules',
    'hidden.ts',
    'hidden.ts/**',
    '**/.build',
    '**/.build/**',
    // search.exclude, braces expanded
    '**/search-hidden.ts',
    '**/search-hidden.ts/**',
    '**/*.min.js',
    '**/*.bundle.js',
    // files.watcherExclude
    '**/.git/objects/**',
    // index.exclude, braces expanded
    '**/index-hidden.ts',
    '**/foo-gen.ts',
    '**/bar-gen.ts',
  ]) {
    assert.ok(exclude.has(expected), `findFiles exclude lacks ${expected}: ${[...exclude].join(' ')}`);
  }
  // Disabled entries are not excludes, even though the built-ins mention similar names.
  assert.equal(exclude.has('**/dist'), false);
  assert.equal(exclude.has('watcher-hidden.ts'), false);
  // One enumeration per crawl: nested ignore files come out of the same listing.
  assert.equal(h.ws.findCalls.filter((call) => call.include === '**/*').length, 1);
  assert.equal(h.ws.findCalls.length, 1);
  assert.equal(crawl?.maxResults, 20_000, 'the listing is capped');
});

test('excluded files are never read, and surviving files are read once', async () => {
  const h = harness();
  await h.watcher().start();
  const reads = (rel: string) => h.ws.reads.filter((fsPath) => fsPath === h.ws.path(rel)).length;
  for (const excluded of EXCLUDED) {
    assert.equal(reads(excluded), 0, `${excluded} must not be read`);
  }
  assert.equal(reads('keep.ts'), 1);
  assert.equal(reads('pkg/keep.ts'), 1);
  // Root ignore files are read once for the stack and once as indexed files.
  assert.equal(reads('.gitignore'), 2);
  assert.equal(reads('pkg/.gitignore'), 2);
});

test('search.useIgnoreFiles: false disables .gitignore but keeps .zaiignore', async () => {
  const h = harness();
  h.settings.useIgnoreFiles = false;
  const result = await h.watcher().start();
  const paths = [...result.paths].sort();
  for (const nowIndexed of [
    'git-ignored/x.ts',
    'notes.log',
    'pkg/gen/skip.ts',
    'pkg/other.log',
    'a/b/deep-ignored/still-indexed.ts',
  ]) {
    assert.ok(paths.includes(nowIndexed), `${nowIndexed} should be indexed without .gitignore`);
  }
  assert.ok(!paths.includes('zai-ignored/y.ts'), '.zaiignore still applies');
  assert.ok(!paths.includes('hidden.ts'), 'files.exclude still applies');
  assert.ok(!paths.includes('.env'), 'secret patterns still apply');
  // Still a single enumeration; which nested ignore files apply is decided from that list.
  assert.equal(h.ws.findCalls.length, 1);
  assert.equal(result.files, paths.length);
});

test('isFresh keeps a file in the crawl without re-reading it', async () => {
  const h = harness();
  const result = await h.watcher({ isFresh: (path) => path === 'keep.ts' }).start();
  assert.ok(result.paths.includes('keep.ts'));
  assert.equal(h.upserts.includes('keep.ts'), false);
  assert.equal(h.ws.reads.includes(h.ws.path('keep.ts')), false);
  assert.equal(result.files, SURVIVORS.length);
});

test('onProgress reports files visited out of files found, ending at the total', async () => {
  const h = harness();
  const reports: [number, number][] = [];
  const result = await h.watcher({ onProgress: (done, total) => reports.push([done, total]) }).start();
  const found = await h.ws.findFiles('**/*', undefined);
  assert.ok(reports.length >= 1, 'at least the final report');
  assert.equal(reports[reports.length - 1]![0], found.length);
  assert.equal(reports[reports.length - 1]![1], found.length);
  for (const [done, total] of reports) {
    assert.equal(total, found.length);
    assert.ok(done >= 1 && done <= total);
  }
  for (let i = 1; i < reports.length; i++) {
    assert.ok(reports[i]![0] > reports[i - 1]![0], 'done only grows');
  }
  // Skipped files still count as visited: the bar completes with the crawl.
  assert.ok(result.files <= found.length);
});

test('oversized files, directories and vanished files are skipped', async () => {
  const h = harness();
  h.ws.add('big.ts', 'x'.repeat(2048));
  h.ws.add('folder.ts', 'not really a file').asDirectory('folder.ts');
  const result = await h.watcher().start();
  assert.equal(result.paths.includes('big.ts'), false);
  assert.equal(result.paths.includes('folder.ts'), false);
  assert.equal(h.ws.reads.includes(h.ws.path('big.ts')), false);
  assert.equal(result.files, SURVIVORS.length);

  // Listed by findFiles, gone by the time it is stat'ed.
  const gone = new FakeWorkspace('/gone');
  gone.findFiles = async () => [gone.path('ghost.ts')];
  const ghost = await h.watcher({ fs: gone, folders: ['/gone'] }).crawl();
  assert.deepEqual(ghost.paths, []);
  assert.deepEqual(h.upserts.filter((path) => path.includes('ghost')), []);
});

test('multiple workspace folders resolve paths relative to the folder holding them', async () => {
  const merged = new FakeWorkspace('/a');
  merged.add('src/x.ts', 'export const x = 1;\n');
  for (const [fsPath, entry] of new FakeWorkspace('/b').add('src/y.ts', 'export const y = 1;\n').files) {
    merged.files.set(fsPath, entry);
  }
  const upserts: string[] = [];
  const watcher = new WorkspaceWatcher({
    folders: ['/a', '/b'],
    fs: merged,
    exclude: [],
    editorExcludes: () => ({}),
    onUpsert: async (path) => {
      upserts.push(path);
    },
    onRemove() {},
  });
  const result = await watcher.crawl();
  assert.deepEqual([...result.paths].sort(), ['src/x.ts', 'src/y.ts']);
  assert.deepEqual(upserts.sort(), ['src/x.ts', 'src/y.ts']);
});

// --- settings changes -------------------------------------------------------------

test('a settings change re-crawls with the new excludes and reports the new file set', async () => {
  const h = harness();
  const watcher = h.watcher();
  const first = await watcher.start();
  assert.equal(first.files, SURVIVORS.length);
  assert.equal(h.upserts.length, SURVIVORS.length);

  h.settings.filesExclude = { ...h.settings.filesExclude, '**/keep.ts': true, pkg: true };
  const second = await h.events.fire();
  assert.equal(second.complete, true);
  const paths = [...second.paths].sort();
  for (const gone of ['keep.ts', 'pkg/keep.ts', 'a/b/keep.ts', 'pkg/hidden.ts', 'pkg/.gitignore']) {
    assert.equal(paths.includes(gone), false, `${gone} is excluded now`);
  }
  assert.deepEqual(paths, [
    '.gitignore',
    '.zaiignore',
    'a/b/.gitignore',
    'a/b/deep-ignored/still-indexed.ts',
    'watcher-hidden.ts',
  ]);
  // Every surviving file was read and upserted again; nothing else.
  assert.equal(second.files, paths.length);
  assert.equal(h.upserts.length, SURVIVORS.length + second.files);

  watcher.dispose();
  assert.equal(h.events.disposals(), 1);
});

test('dispose drops the settings subscription and the file watcher', async () => {
  const h = harness();
  const watcher = h.watcher();
  await watcher.start();
  assert.ok(h.ws.watchCallback, 'start() installs the file watcher');
  watcher.dispose();
  assert.equal(h.events.disposals(), 1);
  assert.equal(h.ws.watchDisposed, 1);
  assert.equal(h.ws.watchCallback, undefined);
  const after = await watcher.recrawl();
  assert.equal(after.complete, false);
  assert.deepEqual(after.paths, []);
});

// --- live file events -------------------------------------------------------------

test('file-system events refresh single files and reload changed ignore files', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const ws = new FakeWorkspace('/live')
    .add('.gitignore', '')
    .add('keep.ts', 'export const a = 1;\n')
    // Built-in excludes are not in the editor settings: the stack must carry them.
    .add('dist/bundle.js', 'export const bundle = 1;\n');
  const upserts: string[] = [];
  const removals: string[] = [];
  const watcher = new WorkspaceWatcher({
    folders: ['/live'],
    fs: ws,
    exclude: [],
    editorExcludes: () => ({}),
    onUpsert: async (path) => {
      upserts.push(path);
    },
    onRemove: (path) => {
      removals.push(path);
    },
  });
  await watcher.start();
  assert.deepEqual(upserts, ['.gitignore', 'keep.ts']);

  // A live create under a built-in exclude is dropped like the crawl would.
  ws.watchCallback!('create', ws.path('dist/bundle.js'));
  t.mock.timers.tick(300);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(upserts.includes('dist/bundle.js'), false);
  assert.deepEqual(removals, ['dist/bundle.js']);

  // A change is debounced, then re-read.
  ws.add('keep.ts', 'export const a = 2;\n', 2);
  ws.watchCallback!('change', ws.path('keep.ts'));
  t.mock.timers.tick(300);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(upserts.filter((path) => path === 'keep.ts').length, 2);

  // A delete removes the file right away.
  ws.watchCallback!('delete', ws.path('keep.ts'));
  assert.deepEqual(removals, ['dist/bundle.js', 'keep.ts']);

  // Editing .gitignore reloads the stack; the next refresh of a now-ignored
  // file removes it instead of re-indexing it.
  ws.add('.gitignore', 'keep.ts\n*.log\n', 2);
  ws.watchCallback!('change', ws.path('.gitignore'));
  t.mock.timers.tick(300);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(upserts.filter((path) => path === '.gitignore').length, 2);
  ws.watchCallback!('change', ws.path('keep.ts'));
  t.mock.timers.tick(300);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(removals, ['dist/bundle.js', 'keep.ts', 'keep.ts']);
  assert.equal(upserts.filter((path) => path === 'keep.ts').length, 2);

  // A create for an ignored file is dropped the same way.
  ws.add('ignored.log', 'x');
  ws.watchCallback!('create', ws.path('ignored.log'));
  t.mock.timers.tick(300);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(upserts.includes('ignored.log'), false);
  assert.equal(removals.includes('ignored.log'), true);
  watcher.dispose();
  assert.equal(ws.watchDisposed, 1);
});
