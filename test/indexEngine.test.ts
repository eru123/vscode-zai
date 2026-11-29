import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IndexEngine, type EngineOptions } from '../src/index/engine';

function makeEngine(opts: Partial<EngineOptions> = {}): IndexEngine {
  return new IndexEngine({
    maxFiles: 100,
    exclude: [],
    secretPatterns: [],
    ...opts,
  });
}

const META = { mtime: 1, size: 40, languageId: 'typescript' };

test('adding a file makes it searchable with lines and a snippet', () => {
  const engine = makeEngine();
  engine.addFile(
    'src/parse.ts',
    'export function parseGitignore(text: string) {\n  return text;\n}\n',
    META
  );
  const hits = engine.search('gitignore', 5);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].path, 'src/parse.ts');
  assert.deepEqual(hits[0].lines, { start: 1, end: 3 });
  assert.match(hits[0].snippet ?? '', /parseGitignore/);
  assert.deepEqual(engine.status(), {
    state: 'ready',
    files: 1,
    chunks: 1,
    semantic: false,
  });
});

test('secret files are never indexed', () => {
  const engine = makeEngine({ secretPatterns: ['.env', '.env.*', '*.pem'] });
  engine.addFile('.env', 'API_KEY=supersecretvalue\n', { ...META, languageId: 'plaintext' });
  engine.addFile('config/.env.production', 'TOKEN=abc\n', { ...META, languageId: 'plaintext' });
  engine.addFile('certs/server.pem', 'PRIVATE KEY\n', { ...META, languageId: 'plaintext' });
  assert.equal(engine.files.size, 0);
  assert.deepEqual(engine.search('supersecretvalue', 5), []);
  assert.deepEqual(engine.search('abc', 5), []);
});

test('exclude globs skip matching files', () => {
  const engine = makeEngine({ exclude: ['**/dist/**', '**/*.generated.ts'] });
  engine.addFile('dist/bundle.js', 'function bundle() {}\n', { ...META, languageId: 'javascript' });
  engine.addFile('src/dist/x.js', 'function x() {}\n', { ...META, languageId: 'javascript' });
  engine.addFile('src/ui.generated.ts', 'export const ui = 1;\n', META);
  engine.addFile('src/keep.ts', 'export const keep = 1;\n', META);
  assert.deepEqual([...engine.files.keys()], ['src/keep.ts']);
});

test('editor-style excludes (a directory and its /** form) drop the whole directory only', () => {
  // What collectExcludePatterns() hands the engine for `**/node_modules: true`.
  const engine = makeEngine({ exclude: ['**/node_modules', '**/node_modules/**', 'dist', 'dist/**'] });
  engine.addFile('node_modules/pkg/index.js', 'function pkg() {}\n', { ...META, languageId: 'javascript' });
  engine.addFile('packages/app/node_modules/x.js', 'function x() {}\n', { ...META, languageId: 'javascript' });
  engine.addFile('dist/bundle.js', 'function bundle() {}\n', { ...META, languageId: 'javascript' });
  engine.addFile('src/dist/x.js', 'function x() {}\n', { ...META, languageId: 'javascript' });
  engine.addFile('src/node_modules_helper.ts', 'export const helper = 1;\n', META);
  engine.addFile('src/keep.ts', 'export const keep = 1;\n', META);
  // Bare `dist` is anchored to the root, like files.exclude: src/dist survives.
  assert.deepEqual([...engine.files.keys()].sort(), [
    'src/dist/x.js',
    'src/keep.ts',
    'src/node_modules_helper.ts',
  ]);
});

test('a later exclude pattern can negate an earlier one', () => {
  const engine = makeEngine({ exclude: ['**/generated/**', '!**/generated/keep.ts'] });
  engine.addFile('generated/skip.ts', 'export const skip = 1;\n', META);
  engine.addFile('generated/keep.ts', 'export const keep = 1;\n', META);
  assert.deepEqual([...engine.files.keys()], ['generated/keep.ts']);
  assert.equal(engine.search('skip', 5).length, 0);
});

test('binary files are skipped', () => {
  const engine = makeEngine();
  engine.addFile('blob.bin', 'abc\u0000def\u0001ghi', { ...META, languageId: 'plaintext' });
  engine.addFile('text.txt', 'plain text file', { ...META, languageId: 'plaintext' });
  assert.equal(engine.files.has('blob.bin'), false);
  assert.equal(engine.files.has('text.txt'), true);
});

test('editing a file re-chunks it so search reflects the new content', () => {
  const engine = makeEngine();
  engine.addFile('a.ts', 'export function foo() { return 1; }\n', META);
  assert.equal(engine.search('foo', 5).length, 1);
  engine.addFile('a.ts', 'export function bar() { return 2; }\n', { ...META, mtime: 2 });
  assert.deepEqual(engine.search('foo', 5), []);
  assert.equal(engine.search('bar', 5).length, 1);
  assert.match(engine.files.get('a.ts')?.chunks[0].text ?? '', /bar/);
});

test('removing a file drops it from the index', () => {
  const engine = makeEngine();
  engine.addFile('x.ts', 'export const unique = 1;\n', META);
  assert.equal(engine.search('unique', 5).length, 1);
  engine.removeFile('x.ts');
  assert.equal(engine.files.size, 0);
  assert.deepEqual(engine.search('unique', 5), []);
  assert.deepEqual(engine.status(), { state: 'idle', files: 0, chunks: 0, semantic: false });
});

test('maxFiles evicts the oldest-added file', () => {
  const engine = makeEngine({ maxFiles: 2 });
  engine.addFile('a.ts', 'export const alpha = 1;\n', META);
  engine.addFile('b.ts', 'export const beta = 1;\n', META);
  engine.addFile('c.ts', 'export const gamma = 1;\n', META);
  assert.deepEqual([...engine.files.keys()].sort(), ['b.ts', 'c.ts']);
  assert.deepEqual(engine.search('alpha', 5), []);
  assert.equal(engine.search('beta', 5).length, 1);
  assert.equal(engine.search('gamma', 5).length, 1);
});

test('toSnapshot and sync round-trip without the original text', () => {
  const source = makeEngine({ workspaceKey: 'ws-key' });
  source.addFile('src/a.ts', 'export function alpha() {}\n', {
    mtime: 10,
    size: 25,
    languageId: 'typescript',
  });
  source.addFile('src/b.py', 'def beta():\n    return 1\n', {
    mtime: 20,
    size: 25,
    languageId: 'python',
  });
  const snapshot = source.toSnapshot();
  assert.equal(snapshot.version, 1);
  assert.equal(snapshot.workspaceKey, 'ws-key');
  assert.deepEqual(Object.keys(snapshot.files).sort(), ['src/a.ts', 'src/b.py']);
  assert.equal(snapshot.files['src/a.ts'].mtime, 10);

  const restored = makeEngine();
  restored.sync(snapshot);
  assert.equal(restored.files.size, 2);
  assert.equal(restored.workspaceKey, 'ws-key');
  assert.equal(restored.search('beta', 5)[0]?.path, 'src/b.py');
  assert.equal(restored.status().state, 'ready');
});

test('hints boost open and recently changed files', () => {
  const engine = makeEngine();
  engine.addFile('a.ts', 'export function same() {}\n', META);
  engine.addFile('b.ts', 'export function same() {}\n', META);
  const plain = engine.search('same', 5);
  assert.equal(plain.length, 2);
  const boosted = engine.search('same', 5, { open: new Set(['b.ts']) });
  assert.equal(boosted[0].path, 'b.ts');
  assert.ok(boosted[0].score > plain[0].score);
});
