import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ToolContext } from '../src/agent/tools';
import {
  WEB_READ_ENDPOINT,
  WEB_SEARCH_ENDPOINT,
  createWebReadTool,
  createWebSearchTool,
  type CallMcp,
} from '../src/tools/web';

interface Recorded {
  endpoint: string;
  tool: string;
  args: Record<string, unknown>;
  apiKey: string;
}

function stub(reply: string): { callMcp: CallMcp; calls: Recorded[] } {
  const calls: Recorded[] = [];
  const callMcp: CallMcp = async (endpoint, tool, args, apiKey) => {
    calls.push({ endpoint, tool, args, apiKey });
    return reply;
  };
  return { callMcp, calls };
}

function context(apiKey?: string): ToolContext {
  const ctx: ToolContext = {
    workspaceFolders: ['/ws'],
    trusted: true,
    policy: { allowOutsideWorkspace: false, commandDenylist: [], commandAsklist: [], secretPatterns: [] },
    token: { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) },
    log() {},
    ui: { ask: async () => undefined, confirm: async () => true, plan() {}, notify() {} },
  };
  if (apiKey) {
    ctx.glm = { baseUrl: 'https://api.z.ai/api/coding/paas/v4', apiKey };
  }
  return ctx;
}

test('web_search calls the search MCP server with the query', async () => {
  const { callMcp, calls } = stub('1. GLM docs — https://docs.z.ai');

  const tool = createWebSearchTool({ callMcp });
  const result = await tool.run({ query: 'glm coding plan' }, context('k1'));

  assert.equal(result.content, '1. GLM docs — https://docs.z.ai');
  assert.deepEqual(calls, [
    {
      endpoint: WEB_SEARCH_ENDPOINT,
      tool: 'webSearchPrime',
      args: { search_query: 'glm coding plan' },
      apiKey: 'k1',
    },
  ]);
  assert.equal(calls[0].endpoint, 'https://api.z.ai/api/mcp/web_search_prime/mcp');
});

test('web_read calls the reader MCP server with the url', async () => {
  const { callMcp, calls } = stub('# Page\n\nThe content.');

  const tool = createWebReadTool({ callMcp });
  const result = await tool.run({ url: 'https://docs.z.ai/devpack/mcp/reader-mcp-server' }, context('k2'));

  assert.equal(result.content, '# Page\n\nThe content.');
  assert.deepEqual(calls, [
    {
      endpoint: WEB_READ_ENDPOINT,
      tool: 'webReader',
      args: { url: 'https://docs.z.ai/devpack/mcp/reader-mcp-server' },
      apiKey: 'k2',
    },
  ]);
  assert.equal(calls[0].endpoint, 'https://api.z.ai/api/mcp/web_reader/mcp');
});

test('without a GLM key the web tools are an error result', async () => {
  const search = createWebSearchTool({ callMcp: stub('unused').callMcp });
  const read = createWebReadTool({ callMcp: stub('unused').callMcp });

  await assert.rejects(() => search.run({ query: 'anything' }, context()), /API key/);
  await assert.rejects(() => read.run({ url: 'https://example.com' }, context()), /API key/);
});

test('a long page is capped for the model', async () => {
  const { callMcp } = stub('y'.repeat(25_000));

  const tool = createWebReadTool({ callMcp });
  const result = await tool.run({ url: 'https://example.com' }, context('k3'));

  assert.equal((result.content ?? '').length <= 21_000, true);
  assert.equal(result.details?.truncated, true);
  assert.match(result.content ?? '', /characters truncated/);
});
