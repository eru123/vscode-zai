import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { CancellationToken } from 'vscode';
import {
  McpManager,
  isStdioServer,
  joinToolContent,
  mcpServerConfigSchema,
  parseMcpServers,
  zaiBundledServers,
  type McpClientLike,
  type McpToolListing,
  type McpToolResult,
} from '../src/tools/mcp';
import {
  ToolRegistry,
  parseToolArgs,
  toDefinition,
  type Tool,
  type ToolContext,
} from '../src/agent/tools';

function context(): ToolContext {
  return {
    workspaceFolders: ['/ws'],
    trusted: true,
    policy: { allowOutsideWorkspace: false, commandDenylist: [], commandAsklist: [], secretPatterns: [] },
    token: { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) } as CancellationToken,
    log() {},
    ui: { ask: async () => undefined, confirm: async () => true, plan() {}, notify() {} },
  };
}

const http = (url: string, headers: Record<string, string> = {}) => ({ url, headers });
const SEARCH_URL = 'https://api.z.ai/api/mcp/web_search_prime/mcp';

/** A client that lists fixed tools, records its calls, and counts its closes. */
function fakeClient(
  tools: McpToolListing[],
  onCall?: (name: string, args: Record<string, unknown>) => McpToolResult | Promise<McpToolResult>
): McpClientLike & { closed: number; calls: { name: string; arguments: Record<string, unknown> }[] } {
  const client = {
    closed: 0,
    calls: [] as { name: string; arguments: Record<string, unknown> }[],
    async listTools() {
      return { tools };
    },
    async callTool(args: { name: string; arguments: Record<string, unknown> }) {
      client.calls.push(args);
      return onCall ? onCall(args.name, args.arguments) : { content: [{ type: 'text', text: `${args.name} ok` }] };
    },
    async close() {
      client.closed++;
    },
  };
  return client;
}

test('server configurations validate as stdio or http, with defaults filled in', () => {
  const parsed = parseMcpServers({
    fs: { type: 'stdio', command: 'npx', args: ['-y', 'server-filesystem'], env: { ROOT: '/tmp' } },
    remote: { type: 'http', url: 'https://mcp.example/api', headers: { Authorization: 'Bearer x' } },
    bare: { command: 'node' },
    bareHttp: { url: 'https://mcp.example/other' },
  });
  assert.deepEqual(Object.keys(parsed.servers), ['fs', 'remote', 'bare', 'bareHttp']);
  assert.deepEqual(parsed.servers.fs, { command: 'npx', args: ['-y', 'server-filesystem'], env: { ROOT: '/tmp' } });
  assert.deepEqual(parsed.servers.remote, { url: 'https://mcp.example/api', headers: { Authorization: 'Bearer x' } });
  assert.deepEqual(parsed.servers.bare, { command: 'node', args: [], env: {} });
  assert.deepEqual(parsed.servers.bareHttp, { url: 'https://mcp.example/other', headers: {} });
  assert.equal(isStdioServer(parsed.servers.fs), true);
  assert.equal(isStdioServer(parsed.servers.remote), false);
  assert.deepEqual(parsed.errors, []);
  // No setting at all is no server, not an error.
  assert.deepEqual(parseMcpServers(undefined), { servers: {}, errors: [] });
  assert.deepEqual(parseMcpServers({}), { servers: {}, errors: [] });
});

test('bad and unknown entries are reported and skipped; the rest still parse', () => {
  const parsed = parseMcpServers({
    good: { command: 'node', args: [] },
    noCommand: { type: 'stdio', args: [] },
    badUrl: { url: 'not a url' },
    badArgs: { command: 'node', args: 'x' },
    badEnv: { command: 'node', env: { A: 1 } },
    text: 'filesystem',
    number: 42,
  });
  assert.deepEqual(Object.keys(parsed.servers), ['good']);
  assert.equal(parsed.errors.length, 6);
  assert.match(parsed.errors[0], /^noCommand: command: /);
  assert.match(parsed.errors[1], /^badUrl: url: /);
  assert.match(parsed.errors[2], /^badArgs: args: /);
  assert.match(parsed.errors[3], /^badEnv: .*env/);
  assert.match(parsed.errors[4], /^text: server: Invalid input: expected object, received string/);
  assert.match(parsed.errors[5], /^number: server: Invalid input: expected object, received number/);
  assert.equal(parseMcpServers(['x']).errors.length, 1);
  assert.match(parseMcpServers(['x']).errors[0], /^mcp\.servers: must be an object/);
  assert.equal(mcpServerConfigSchema.safeParse({ type: 'sse', url: 'https://x.example/sse' }).success, true);
});

test('the bundled Z.AI servers search and read the web over HTTP with the plan key', () => {
  const servers = zaiBundledServers('sk-plan');
  assert.deepEqual(servers, {
    zai_web_search: { url: SEARCH_URL, headers: { Authorization: 'Bearer sk-plan' } },
    zai_web_reader: {
      url: 'https://api.z.ai/api/mcp/web_reader/mcp',
      headers: { Authorization: 'Bearer sk-plan' },
    },
  });
  // The vision server spawns npx, so it comes only when asked for.
  assert.equal('zai_vision' in servers, false);
  const vision = zaiBundledServers('sk-plan', 'https://api.z.ai/api/coding/paas/v4', { vision: true });
  assert.deepEqual(vision.zai_vision, {
    command: 'npx',
    args: ['-y', '@z_ai/mcp-server'],
    env: { Z_AI_API_KEY: 'sk-plan', Z_AI_MODE: 'ZAI' },
  });
  for (const config of Object.values(vision)) {
    assert.equal(mcpServerConfigSchema.safeParse(config).success, true);
  }
  // The servers sit at the origin of the endpoint; an address that is not a URL keeps Z.AI's own.
  const elsewhere = zaiBundledServers('k', 'https://example.invalid/api/coding/paas/v4');
  const search = elsewhere.zai_web_search;
  if (isStdioServer(search)) {
    assert.fail('the search server is HTTP');
  }
  assert.equal(search.url, 'https://example.invalid/api/mcp/web_search_prime/mcp');
  const fallback = zaiBundledServers('k', 'not a url').zai_web_search;
  if (isStdioServer(fallback)) {
    assert.fail('the search server is HTTP');
  }
  assert.equal(fallback.url, SEARCH_URL);
});

test('tools are named after their server, sanitized, and told apart', async () => {
  const clients = [
    fakeClient([{ name: 'read_file' }, { name: 'read.file' }]),
    fakeClient([{ name: 'read_file' }, { name: 'x'.repeat(80) }]),
  ];
  let next = 0;
  const manager = new McpManager({
    config: { 'my.server': http('https://a.example/mcp'), my_server: http('https://b.example/mcp') },
    log() {},
    connect: async () => clients[next++],
  });
  const { tools, errors } = await manager.connectAll();
  assert.deepEqual(errors, []);
  assert.deepEqual(tools.map((tool) => tool.name), [
    'mcp_my_server_read_file',
    'mcp_my_server_read_file_2',
    'mcp_my_server_read_file_3',
    'mcp_my_server_' + 'x'.repeat(64 - 'mcp_my_server_'.length),
  ]);
  // Every name is one GLM accepts.
  const registry = new ToolRegistry();
  for (const tool of tools) {
    registry.register(tool);
  }
  assert.equal(registry.list().length, 4);
});

test('a read-only tool is a read; description and schema come from the server', async () => {
  const inputSchema = {
    type: 'object',
    properties: { query: { type: 'string', description: 'What to look for' } },
    required: ['query'],
  };
  const client = fakeClient([
    { name: 'search', description: 'Search the web', inputSchema, annotations: { readOnlyHint: true } },
    { name: 'write_file', annotations: { readOnlyHint: false } },
    { name: 'bare' },
    { name: '' },
  ]);
  const { tools } = await new McpManager({
    config: { srv: http('https://a.example/mcp') },
    log() {},
    connect: async () => client,
  }).connectAll();
  assert.equal(tools.length, 3);
  assert.equal(tools[0].kind, 'read');
  assert.equal(tools[0].description, 'Search the web');
  assert.equal(tools[1].kind, 'write');
  assert.equal(tools[1].description, "srv tool 'write_file'");
  assert.equal(tools[2].kind, 'write');
  assert.deepEqual(toDefinition(tools[0]).parameters, inputSchema);
  assert.deepEqual(toDefinition(tools[1]).parameters, { type: 'object', properties: {} });
  assert.equal(toDefinition(tools[0]).name, 'mcp_srv_search');
});

test('a call passes the arguments through and joins the text of the answer', async () => {
  const client = fakeClient([{ name: 'search' }], (_name, args) => ({
    content: [
      { type: 'text', text: `first ${args.q}` },
      { type: 'image', data: 'AAA', mimeType: 'image/png' },
      { type: 'text', text: 'last' },
    ],
  }));
  const { tools } = await new McpManager({
    config: { srv: http('https://a.example/mcp') },
    log() {},
    connect: async () => client,
  }).connectAll();
  const tool = tools[0] as Tool;
  // The schema takes any object: the server validates against its own.
  const result = await tool.run({ q: 'x', extra: [1, 2] }, context());
  assert.equal(
    result.content,
    'first x\n{"type":"image","data":"AAA","mimeType":"image/png"}\nlast'
  );
  assert.deepEqual(result.details, { server: 'srv', tool: 'search' });
  assert.deepEqual(client.calls, [{ name: 'search', arguments: { q: 'x', extra: [1, 2] } }]);
  // Only an object gets through; the agent checks that before calling.
  assert.equal(parseToolArgs(tool.schema, 'not an object').ok, false);
  assert.equal(parseToolArgs(tool.schema, { anything: [1, 2] }).ok, true);
});

test('what the model sees of an answer', () => {
  assert.equal(joinToolContent({ content: [{ type: 'text', text: 'a' }, { type: 'text' }] }), 'a\n{"type":"text"}');
  assert.equal(joinToolContent({}), '{}');
  assert.equal(joinToolContent({ structuredContent: { ok: true } }), '{\n  "ok": true\n}');
  assert.equal(joinToolContent({ content: [{ type: 'text', text: 'kept' }], structuredContent: { ok: true } }), 'kept');
});

test('an error answer and a failing call throw with the server named', async () => {
  const failing = fakeClient([{ name: 'boom' }], () => ({
    content: [{ type: 'text', text: 'no such file' }],
    isError: true,
  }));
  const throwing = fakeClient([{ name: 'boom' }], () => {
    throw new Error('EPIPE');
  });
  let next = 0;
  const { tools } = await new McpManager({
    config: { srv: http('https://a.example/mcp') },
    log() {},
    connect: async () => [failing, throwing][next++],
  }).connectAll();
  assert.equal(tools.length, 1);
  await assert.rejects(tools[0].run({}, context()), /MCP server "srv" reported an error: no such file/);

  const { tools: second } = await new McpManager({
    config: { srv: http('https://a.example/mcp') },
    log() {},
    connect: async () => throwing,
  }).connectAll();
  await assert.rejects(second[0].run({}, context()), /MCP server "srv" failed: EPIPE/);
});

test('a server that fails to connect is reported and the others still come through', async () => {
  const logs: string[] = [];
  const manager = new McpManager({
    config: {
      ok: http('https://a.example/mcp'),
      broken: { command: 'does-not-exist' },
      bad: { type: 'weird' },
    },
    log: (line) => logs.push(line),
    connect: async (name) => {
      if (name === 'broken') {
        throw new Error('spawn does-not-exist ENOENT');
      }
      return fakeClient([{ name: 'tool' }]);
    },
  });
  const { tools, errors } = await manager.connectAll();
  assert.deepEqual(tools.map((tool) => tool.name), ['mcp_ok_tool']);
  assert.deepEqual(errors.map((error) => error.server), ['bad', 'broken']);
  assert.match(errors[0].message, /command/);
  assert.equal(errors[1].message, 'spawn does-not-exist ENOENT');
  assert.ok(logs.some((line) => /broken failed: .*ENOENT/.test(line)));
  assert.ok(logs.some((line) => /ok connected with 1 tool/.test(line)));
});

test('a server that never answers is given up on and closed when it finally answers', async () => {
  const { tools, errors } = await new McpManager({
    config: { slow: http('https://a.example/mcp') },
    log() {},
    timeoutMs: 20,
    connect: () => new Promise(() => {}),
  }).connectAll();
  assert.deepEqual(tools, []);
  assert.deepEqual(errors, [{ server: 'slow', message: 'slow did not answer in time.' }]);

  let resolve!: (client: McpClientLike) => void;
  const late = fakeClient([{ name: 'x' }]);
  const manager = new McpManager({
    config: { slow: http('https://a.example/mcp') },
    log() {},
    timeoutMs: 20,
    connect: () => new Promise((done) => {
      resolve = done;
    }),
  });
  await manager.connectAll();
  assert.equal(late.closed, 0);
  resolve(late);
  await new Promise((done) => setImmediate(done));
  assert.equal(late.closed, 1);
});

test('dispose closes every client, and a second connectAll reuses the first', async () => {
  const a = fakeClient([{ name: 'a' }]);
  const b = fakeClient([{ name: 'b' }]);
  const manager = new McpManager({
    config: { a: http('https://a.example/mcp'), b: http('https://b.example/mcp') },
    log() {},
    connect: async (name) => (name === 'a' ? a : b),
  });
  const first = await manager.connectAll();
  assert.equal(first.tools.length, 2);
  assert.equal(await manager.connectAll(), first);
  assert.equal(a.closed, 0);
  manager.dispose();
  assert.equal(a.closed, 1);
  assert.equal(b.closed, 1);
  // After a dispose the manager connects again, under the same names.
  const again = await manager.connectAll();
  assert.deepEqual(again.tools.map((tool) => tool.name), ['mcp_a_a', 'mcp_b_b']);
  assert.notEqual(again, first);
  manager.dispose();
  assert.equal(a.closed, 2);
});

test('secrets of the servers never reach an error or a log line', async () => {
  const logs: string[] = [];
  const manager = new McpManager({
    config: {
      withEnv: { command: 'node', env: { TOKEN: 'super-secret-token' } },
      withHeader: http('https://a.example/mcp', { Authorization: 'Bearer abcdef123456' }),
    },
    log: (line) => logs.push(line),
    connect: async () => {
      throw new Error('said: super-secret-token and Bearer abcdef123456');
    },
  });
  const { errors } = await manager.connectAll();
  assert.deepEqual(errors.map((error) => error.message), ['said: *** and ***', 'said: *** and ***']);
  assert.equal(logs.length, 2);
  for (const line of [...errors.map((error) => error.message), ...logs]) {
    assert.ok(!line.includes('super-secret-token'));
    assert.ok(!line.includes('abcdef123456'));
  }
});
