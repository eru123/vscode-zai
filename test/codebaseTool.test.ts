import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCodebaseTool } from '../src/tools/codebase';
import type { CodebaseSearch, ToolContext } from '../src/agent/tools';

function context(index?: CodebaseSearch): ToolContext {
  return {
    workspaceFolders: ['/ws'],
    trusted: true,
    policy: {
      allowOutsideWorkspace: false,
      commandDenylist: [],
      commandAsklist: [],
      secretPatterns: [],
    },
    token: {
      isCancellationRequested: false,
      onCancellationRequested: () => ({ dispose() {} }),
    },
    log() {},
    ui: {
      ask: async () => undefined,
      confirm: async () => true,
      plan() {},
      notify() {},
    },
    ...(index ? { index } : {}),
  };
}

test('the tool is a read tool named codebase_search', () => {
  const tool = createCodebaseTool();
  assert.equal(tool.name, 'codebase_search');
  assert.equal(tool.kind, 'read');
  assert.match(tool.description, /workspace index/);
});

test('hits are formatted as path:lines (score) plus the snippet', async () => {
  const index: CodebaseSearch = {
    search: async () => [
      {
        path: 'src/a.ts',
        score: 1.2345,
        lines: { start: 3, end: 9 },
        snippet: 'export function a() {}',
      },
      {
        path: 'src/b.ts',
        score: 0.5,
        lines: { start: 1, end: 2 },
        snippet: 'export const b = 1;',
      },
    ],
  };
  const result = await createCodebaseTool().run({ query: 'a' }, context(index));
  assert.match(result.content, /src\/a\.ts:3-9 \(1\.23\)/);
  assert.match(result.content, /export function a/);
  assert.match(result.content, /src\/b\.ts:1-2 \(0\.50\)/);
  assert.deepEqual(result.details, {
    hits: [
      { path: 'src/a.ts', lines: { start: 3, end: 9 }, score: 1.2345 },
      { path: 'src/b.ts', lines: { start: 1, end: 2 }, score: 0.5 },
    ],
  });
});

test('without an index the tool reports that it is disabled', async () => {
  const result = await createCodebaseTool().run({ query: 'x' }, context());
  assert.equal(
    result.content,
    'The codebase index is disabled (zaiAutocomplete.index.enabled).'
  );
  assert.deepEqual(result.details, { hits: 0 });
});

test('an empty result is reported without invented hits', async () => {
  const index: CodebaseSearch = { search: async () => [] };
  const result = await createCodebaseTool().run({ query: 'nothing' }, context(index));
  assert.match(result.content, /No matches found for "nothing"/);
  assert.deepEqual(result.details, { hits: [] });
});

test('the limit is forwarded to the index and defaults to 8', async () => {
  const seen: (number | undefined)[] = [];
  const index: CodebaseSearch = {
    search: async (_query, limit) => {
      seen.push(limit);
      return [];
    },
  };
  await createCodebaseTool().run({ query: 'x' }, context(index));
  await createCodebaseTool().run({ query: 'x', limit: 3 }, context(index));
  assert.deepEqual(seen, [8, 3]);
});
