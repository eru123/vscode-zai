import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ToolContext } from '../src/agent/tools';
import {
  WEB_READ_ENDPOINT,
  WEB_READ_TOOL,
  WEB_SEARCH_ENDPOINT,
  WEB_SEARCH_TOOL,
  createWebReadTool,
  createWebSearchTool,
  extractToolText,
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
      tool: 'web_search_prime',
      args: { search_query: 'glm coding plan' },
      apiKey: 'k1',
    },
  ]);
  assert.equal(calls[0].endpoint, 'https://api.z.ai/api/mcp/web_search_prime/mcp');
  // The name the live server lists, not the one the docs page uses.
  assert.equal(WEB_SEARCH_TOOL, 'web_search_prime');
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
  assert.equal(WEB_READ_TOOL, 'webReader');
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

test('a tool result\'s text blocks are joined, and a result without text is shown whole', () => {
  assert.equal(
    extractToolText({ content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] }),
    'a\nb'
  );
  // A result with no text at all is shown whole, so the model sees what came back.
  assert.equal(extractToolText({}), '{}');
  assert.equal(extractToolText({ content: [] }), JSON.stringify({ content: [] }, null, 2));
  // Blocks that are not text (an image, a resource) carry nothing readable.
  assert.equal(
    extractToolText({ content: [{ type: 'image', text: 'not text' }] }),
    JSON.stringify({ content: [{ type: 'image', text: 'not text' }] }, null, 2)
  );
  assert.equal(
    extractToolText({ content: [{ type: 'resource', resource: { uri: 'u', text: 't' } }] }),
    JSON.stringify({ content: [{ type: 'resource', resource: { uri: 'u', text: 't' } }] }, null, 2)
  );
});

test('a result the server flagged with isError is a failure carrying its own words', () => {
  // The live search server answers a refused key this way, with HTTP 200.
  assert.throws(
    () => extractToolText({ isError: true, content: [{ type: 'text', text: 'MCP error -401: Api key not found' }] }),
    /MCP error -401: Api key not found/
  );
  // An error with no text still fails, rather than reading as an empty answer.
  assert.throws(() => extractToolText({ isError: true, content: [] }), /reported an error/);
  // A successful result is never mistaken for one.
  assert.equal(extractToolText({ isError: false, content: [{ type: 'text', text: 'ok' }] }), 'ok');
});
