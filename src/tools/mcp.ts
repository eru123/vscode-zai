import { z } from 'zod';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { defineTool, type Tool } from '../agent/tools';

/**
 * The MCP servers the user configured (and Z.AI's own, bundled with the
 * Coding Plan) as agent tools. Each server's tools are listed once when the
 * manager connects and wrapped: the model sees `mcp_<server>_<tool>`, the
 * server's own schema and description; the call is passed through.
 *
 * The server validates the arguments: the tool accepts any object so a
 * schema the model could not satisfy never blocks a call the server takes.
 */

/** How long a server gets to connect and list its tools. */
export const CONNECT_TIMEOUT_MS = 20_000;
/** Names GLM accepts for a function, and so the registry does. */
const MAX_NAME = 64;
const CLIENT = { name: 'vscode-zai', version: '1.0' };

const stdioServerSchema = z.object({
  command: z.string(),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).default({}),
});

const httpServerSchema = z.object({
  url: z.string().url(),
  headers: z.record(z.string(), z.string()).default({}),
});

export const mcpServerConfigSchema = z.union([stdioServerSchema, httpServerSchema]);
export type McpServerConfig = z.infer<typeof mcpServerConfigSchema>;
export type StdioServerConfig = z.infer<typeof stdioServerSchema>;
export type HttpServerConfig = z.infer<typeof httpServerSchema>;

/** What a manager needs of an MCP client, so tests can inject fakes. */
export interface McpClientLike {
  listTools(): Promise<{ tools: McpToolListing[] }>;
  callTool(args: { name: string; arguments: Record<string, unknown> }): Promise<McpToolResult>;
  close?(): Promise<void>;
}

/** A tool as a server lists it. */
export interface McpToolListing {
  name: string;
  description?: string;
  /** JSON Schema for the arguments. */
  inputSchema?: unknown;
  annotations?: { readOnlyHint?: boolean };
}

/** A tool's answer as the model sees the parts of it that matter here. */
export interface McpToolResult {
  content?: { type: string; text?: string }[];
  isError?: boolean;
  structuredContent?: unknown;
}

export type McpConnect = (name: string, config: McpServerConfig) => Promise<McpClientLike>;

export interface McpManagerDeps {
  config: Record<string, unknown>;
  log: (message: string) => void;
  /** Overrides how clients are made, for tests; the default speaks MCP over stdio or HTTP. */
  connect?: McpConnect;
  /** Overrides the per-server timeout, for tests. */
  timeoutMs?: number;
}

export interface McpServerError {
  server: string;
  message: string;
}

export interface McpConnected {
  tools: Tool[];
  errors: McpServerError[];
}

export interface ParsedMcpServers {
  servers: Record<string, McpServerConfig>;
  errors: string[];
}

/** Whether a server runs as a process or is reached over HTTP. */
export const isStdioServer = (config: McpServerConfig): config is StdioServerConfig =>
  'command' in config;

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * The servers of a `mcp.servers` setting. Each entry is a stdio server
 * (`command`, `args`, `env`) or an HTTP one (`url`, `headers`); `type` and
 * other keys other clients need are ignored. An entry that is neither is
 * reported in `errors` and skipped; the rest still connect.
 */
export function parseMcpServers(value: unknown): ParsedMcpServers {
  const { servers, errors } = validateServers(value);
  return { servers, errors: errors.map((error) => `${error.server}: ${error.message}`) };
}

function validateServers(
  value: unknown
): { servers: Record<string, McpServerConfig>; errors: McpServerError[] } {
  const servers: Record<string, McpServerConfig> = {};
  const errors: McpServerError[] = [];
  if (value === undefined || value === null) {
    return { servers, errors };
  }
  if (!record(value)) {
    return {
      servers,
      errors: [{ server: 'mcp.servers', message: 'must be an object of server configurations' }],
    };
  }
  for (const [name, config] of Object.entries(value)) {
    const parsed = mcpServerConfigSchema.safeParse(config);
    if (parsed.success) {
      servers[name] = parsed.data;
    } else {
      errors.push({ server: name, message: describeConfigError(config) });
    }
  }
  return { servers, errors };
}

/** The schema's complaint about one entry, in the words of the branch it resembles. */
function describeConfigError(config: unknown): string {
  const candidate = record(config);
  const schema =
    candidate && !('command' in candidate) && ('url' in candidate || 'headers' in candidate)
      ? httpServerSchema
      : stdioServerSchema;
  const result = schema.safeParse(config);
  if (result.success) {
    return 'is neither a stdio server (command, args, env) nor an HTTP one (url, headers)';
  }
  return result.error.issues
    .map((issue) => `${issue.path.join('.') || 'server'}: ${issue.message}`)
    .join('; ');
}

/**
 * Z.AI's own Coding Plan servers, which work over HTTP with the plan's key.
 * Web search and the web reader need nothing installed; the vision server
 * spawns `npx`, so it comes only when `vision` asks for it.
 *
 * The servers sit at the origin of `baseUrl`, Z.AI's own when it is not
 * given or not a URL.
 */
export function zaiBundledServers(
  apiKey: string,
  baseUrl?: string,
  options: { vision?: boolean } = {}
): Record<string, McpServerConfig> {
  const origin = zaiOrigin(baseUrl);
  const headers = { Authorization: `Bearer ${apiKey}` };
  const servers: Record<string, McpServerConfig> = {
    zai_web_search: { url: `${origin}/api/mcp/web_search_prime/mcp`, headers },
    zai_web_reader: { url: `${origin}/api/mcp/web_reader/mcp`, headers },
  };
  if (options.vision) {
    servers.zai_vision = {
      command: 'npx',
      args: ['-y', '@z_ai/mcp-server'],
      env: { Z_AI_API_KEY: apiKey, Z_AI_MODE: 'ZAI' },
    };
  }
  return servers;
}

const ZAI_ORIGIN = 'https://api.z.ai';

function zaiOrigin(baseUrl?: string): string {
  if (!baseUrl) {
    return ZAI_ORIGIN;
  }
  try {
    const origin = new URL(baseUrl).origin;
    return origin && origin !== 'null' ? origin : ZAI_ORIGIN;
  } catch {
    return ZAI_ORIGIN;
  }
}

/** Any object of arguments: the server validates them against its own schema. */
const anyArguments = z.record(z.string(), z.unknown());

/** What the model sees of a tool's answer: its text joined, anything else as JSON. */
export function joinToolContent(result: McpToolResult): string {
  const parts = (result.content ?? []).map((item) =>
    item && item.type === 'text' && typeof item.text === 'string' ? item.text : JSON.stringify(item)
  );
  if (parts.length > 0) {
    return parts.join('\n');
  }
  return result.structuredContent !== undefined
    ? JSON.stringify(result.structuredContent, null, 2)
    : JSON.stringify(result);
}

export class McpManager {
  private readonly clients: McpClientLike[] = [];
  private readonly secrets: string[] = [];
  private readonly taken = new Set<string>();
  private readonly timeoutMs: number;
  private connected?: McpConnected;

  constructor(private readonly deps: McpManagerDeps) {
    this.timeoutMs = deps.timeoutMs ?? CONNECT_TIMEOUT_MS;
  }

  /**
   * Validates the configuration, connects every server at once with a
   * timeout each, and wraps the tools they list. A server that fails is in
   * `errors`; the others still come through. A second call returns what the
   * first found rather than connecting again.
   */
  async connectAll(): Promise<McpConnected> {
    if (this.connected) {
      return this.connected;
    }
    const { servers, errors } = validateServers(this.deps.config);
    const opened = await Promise.all(
      Object.entries(servers).map(([name, config]) => this.open(name, config))
    );
    this.connected = {
      tools: opened.flatMap((result) => result.tools),
      errors: [...errors, ...opened.flatMap((result) => result.errors)],
    };
    return this.connected;
  }

  /** Closes every client, which ends the processes of stdio servers. */
  dispose(): void {
    for (const client of this.clients) {
      void client.close?.().catch(() => {});
    }
    this.clients.length = 0;
    this.taken.clear();
    this.connected = undefined;
  }

  private async open(
    name: string,
    config: McpServerConfig
  ): Promise<{ tools: Tool[]; errors: McpServerError[] }> {
    this.rememberSecrets(config);
    const deadline = Date.now() + this.timeoutMs;
    const connect =
      this.deps.connect ??
      ((server: string, cfg: McpServerConfig) =>
        connectSdk(server, cfg, (message) => this.deps.log(this.redact(message))));
    let client: McpClientLike | undefined;
    let abandoned = false;
    const connecting = connect(name, config);
    // A server that answers after the deadline is closed, not left running.
    connecting
      .then((late) => {
        if (abandoned) {
          void late.close?.().catch(() => {});
        }
      })
      .catch(() => {});
    try {
      client = await within(connecting, this.timeoutMs, `${name} did not answer in time.`);
      this.clients.push(client);
      const listed = await within(
        client.listTools(),
        deadline - Date.now(),
        `${name} did not list its tools in time.`
      );
      const tools = this.wrap(name, client, listed.tools);
      this.deps.log(`MCP: ${name} connected with ${tools.length} tool(s)`);
      return { tools, errors: [] };
    } catch (error) {
      if (client) {
        this.release(client);
      }
      const message = this.redact(errorText(error));
      this.deps.log(`MCP: ${name} failed: ${message}`);
      return { tools: [], errors: [{ server: name, message }] };
    } finally {
      abandoned = true;
    }
  }

  private release(client: McpClientLike): void {
    const at = this.clients.indexOf(client);
    if (at !== -1) {
      this.clients.splice(at, 1);
    }
    void client.close?.().catch(() => {});
  }

  /** The server's tools as registry tools. */
  private wrap(server: string, client: McpClientLike, listings: McpToolListing[]): Tool[] {
    const tools: Tool[] = [];
    for (const listing of listings) {
      if (!record(listing) || typeof listing.name !== 'string' || !listing.name) {
        continue;
      }
      const parameters = record(listing.inputSchema) ?? { type: 'object', properties: {} };
      tools.push(
        defineTool({
          name: this.uniqueName(`mcp_${sanitize(server)}_${sanitize(listing.name)}`),
          description: listing.description || `${server} tool '${listing.name}'`,
          kind: listing.annotations?.readOnlyHint === true ? 'read' : 'write',
          schema: anyArguments,
          parameters,
          run: async (args) => {
            let result: McpToolResult;
            try {
              result = await client.callTool({ name: listing.name, arguments: args });
            } catch (error) {
              throw new Error(`MCP server "${server}" failed: ${this.redact(errorText(error))}`);
            }
            const content = joinToolContent(result);
            if (result.isError) {
              throw new Error(`MCP server "${server}" reported an error: ${this.redact(content)}`);
            }
            return { content, details: { server, tool: listing.name } };
          },
        })
      );
    }
    return tools;
  }

  /** A registry name within 64 characters, distinct from the ones taken before. */
  private uniqueName(raw: string): string {
    const base = raw.length > MAX_NAME ? raw.slice(0, MAX_NAME) : raw;
    let name = base;
    for (let n = 2; this.taken.has(name); n++) {
      const suffix = `_${n}`;
      name = base.slice(0, MAX_NAME - suffix.length) + suffix;
    }
    this.taken.add(name);
    return name;
  }

  private rememberSecrets(config: McpServerConfig): void {
    const values = isStdioServer(config)
      ? Object.values(config.env)
      : Object.values(config.headers);
    for (const value of values) {
      if (value.length >= 4) {
        this.secrets.push(value);
      }
    }
  }

  /** The text with every secret of every server replaced, for errors and logs. */
  private redact(message: string): string {
    let said = message;
    for (const secret of this.secrets) {
      said = said.split(secret).join('***');
    }
    return said;
  }
}

function sanitize(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, '_');
}

function errorText(error: unknown): string {
  if (!(error instanceof Error)) {
    return String(error);
  }
  // The SDK's HTTP error keeps the status in `code`, not in its message.
  const code = (error as { code?: unknown }).code;
  return typeof code === 'number' ? `${error.message} (HTTP ${code})` : error.message;
}

/** The promise's answer within `ms`, or a rejection saying it took too long. */
function within<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const guard = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), Math.max(ms, 0));
  });
  // The guard may lose the race and reject with nobody left to tell.
  guard.catch(() => {});
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer));
}

/** Connects a server with the MCP SDK: a process over stdio, or HTTP. */
async function connectSdk(
  name: string,
  config: McpServerConfig,
  log: (message: string) => void
): Promise<McpClientLike> {
  const { Client: SdkClient } = await import('@modelcontextprotocol/sdk/client/index.js');
  const client: Client = new SdkClient(CLIENT, { capabilities: {} });
  await client.connect(await transportFor(name, config, log));
  return {
    listTools: () => listEveryTool(client),
    callTool: (args) => client.callTool(args) as Promise<McpToolResult>,
    close: () => client.close(),
  };
}

async function transportFor(
  name: string,
  config: McpServerConfig,
  log: (message: string) => void
): Promise<Transport> {
  if (isStdioServer(config)) {
    const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined) {
        env[key] = value;
      }
    }
    Object.assign(env, config.env);
    const transport = new StdioClientTransport({
      command: config.command,
      args: config.args,
      env,
      stderr: 'pipe',
    });
    // A stderr nobody reads fills up and stalls the server.
    transport.stderr?.on('data', (chunk: Buffer) => {
      const line = chunk.toString().trim();
      if (line) {
        log(`MCP: ${name} said: ${line}`);
      }
    });
    return transport;
  }
  const { StreamableHTTPClientTransport } = await import(
    '@modelcontextprotocol/sdk/client/streamableHttp.js'
  );
  return new StreamableHTTPClientTransport(new URL(config.url), {
    requestInit: { headers: config.headers },
  });
}

/** Lists every page of tools. */
async function listEveryTool(client: Client): Promise<{ tools: McpToolListing[] }> {
  const tools: McpToolListing[] = [];
  let cursor: string | undefined;
  do {
    const page = await client.listTools(cursor ? { cursor } : undefined);
    tools.push(...page.tools);
    cursor = page.nextCursor;
  } while (cursor);
  return { tools };
}
