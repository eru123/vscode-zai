import { z } from 'zod';
import { truncateMiddle } from '../agent/budget';
import { defineTool } from '../agent/tools';
import type { Tool } from '../agent/tools';

/** Z.AI's Coding Plan MCP servers, reached over streamable HTTP. */
export const WEB_SEARCH_ENDPOINT = 'https://api.z.ai/api/mcp/web_search_prime/mcp';
/**
 * The search tool's name as the server itself lists it. The docs page calls it
 * `webSearchPrime`, but that name is refused with "Tool not found" (-32603).
 */
export const WEB_SEARCH_TOOL = 'web_search_prime';
export const WEB_READ_ENDPOINT = 'https://api.z.ai/api/mcp/web_reader/mcp';
export const WEB_READ_TOOL = 'webReader';

const MAX_WEB_CHARS = 20_000;
const MISSING_KEY = 'Web tools need the GLM Coding Plan API key; none is configured for this session.';

/** One call to a remote MCP server: connect, call the tool, return its text, disconnect. */
export type CallMcp = (
  endpoint: string,
  tool: string,
  args: Record<string, unknown>,
  apiKey: string
) => Promise<string>;

export interface WebToolDeps {
  callMcp?: CallMcp;
}

// The slice of @modelcontextprotocol/sdk this file uses, declared locally so
// the extension builds without the SDK's module resolution.
interface McpClient {
  connect(transport: { close(): Promise<void> }): Promise<void>;
  callTool(params: { name: string; arguments: Record<string, unknown> }): Promise<McpToolResult>;
  close(): Promise<void>;
}

interface McpModules {
  Client: new (info: { name: string; version: string }) => McpClient;
  StreamableHTTPClientTransport: new (
    url: URL,
    options?: {
      requestInit?: { headers?: Record<string, string> };
      fetch?: typeof fetch;
    }
  ) => { close(): Promise<void> };
}

/** The SDK is loaded on first use, so a test that stubs callMcp never needs it. */
function mcpModules(): McpModules {
  const client = require('@modelcontextprotocol/sdk/client') as { Client: McpModules['Client'] };
  const transport = require('@modelcontextprotocol/sdk/client/streamableHttp.js') as {
    StreamableHTTPClientTransport: McpModules['StreamableHTTPClientTransport'];
  };
  return { Client: client.Client, StreamableHTTPClientTransport: transport.StreamableHTTPClientTransport };
}

/**
 * Z.AI's gateway answers the transport's optional opening GET with a JSON body
 * and HTTP 200 (or, as seen live, 400 with a stack trace) instead of the 405 the
 * spec suggests, which the SDK cannot parse as an event stream. Answering that
 * GET with 405 makes the transport skip the step and go straight to the POST
 * that carries the call.
 *
 * The same gateway reports failures (bad key, no plan) as HTTP 200 with a JSON
 * body that is not a JSON-RPC message; those are turned back into HTTP errors
 * so the person sees the server's own words instead of a schema dump.
 */
const mcpFetch: typeof fetch = async (input, init) => {
  if (init?.method === 'GET') {
    return new Response(null, { status: 405 });
  }
  const response = await fetch(input, init);
  const type = response.headers.get('content-type') ?? '';
  if (response.ok && type.includes('application/json')) {
    const body = (await response.clone().json().catch(() => undefined)) as unknown;
    if (body && typeof body === 'object' && !('jsonrpc' in body)) {
      return new Response(JSON.stringify(body), {
        status: 400,
        statusText: 'the MCP server returned an error body',
      });
    }
  }
  return response;
};

/** What a `tools/call` answers: text blocks, and the server's verdict on the call. */
export interface McpToolResult {
  content?: McpContentBlock[];
  isError?: boolean;
}

/** One block of a tool result; only text blocks carry words the model can read. */
export interface McpContentBlock {
  type?: string;
  text?: string;
  [key: string]: unknown;
}

/**
 * The text blocks of a tool result, or the whole result when it carried no text.
 *
 * A result the server flagged with `isError` is a failure, not an answer: Z.AI
 * reports a refused key this way, with HTTP 200 and the message in a text block.
 * A JSON-RPC `error` (a wrong tool name is -32603 "Tool not found") never gets
 * here: the SDK throws it, and the caller wraps that message.
 */
export function extractToolText(result: McpToolResult): string {
  const text = (result.content ?? [])
    .filter((block) => block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text as string)
    .join('\n');
  if (result.isError) {
    throw new Error(text || 'the MCP server reported an error without a message');
  }
  return text || JSON.stringify(result, null, 2);
}

const defaultCallMcp: CallMcp = async (endpoint, tool, args, apiKey) => {
  const { Client, StreamableHTTPClientTransport } = mcpModules();
  const client = new Client({ name: 'vscode-zai', version: '0.2.0' });
  const transport = new StreamableHTTPClientTransport(new URL(endpoint), {
    requestInit: { headers: { Authorization: `Bearer ${apiKey}` } },
    fetch: mcpFetch,
  });
  try {
    await client.connect(transport);
    return extractToolText(await client.callTool({ name: tool, arguments: args }));
  } finally {
    // One connection per call: the Coding Plan servers are stateless for these tools.
    await client.close().catch(() => undefined);
  }
};

function apiKeyOf(ctx: { glm?: { apiKey: string } }): string {
  const key = ctx.glm?.apiKey;
  if (!key) {
    throw new Error(MISSING_KEY);
  }
  return key;
}

/** `web_search`: Z.AI's search MCP, for anything newer than the model's training data. */
export function createWebSearchTool(deps: WebToolDeps = {}): Tool {
  const callMcp = deps.callMcp ?? defaultCallMcp;
  return defineTool({
    name: 'web_search',
    description:
      'Searches the web and returns results with titles, URLs, and summaries. Use it for current ' +
      'documentation, recent releases, error messages you do not recognize, or anything that may have ' +
      'changed since the model was trained. Follow up with web_read on a promising result.',
    kind: 'read',
    schema: z.object({
      query: z.string().describe('What to search for: a question or a few precise keywords.'),
    }),
    run: async (args, ctx) => {
      const apiKey = apiKeyOf(ctx);
      try {
        const text = await callMcp(WEB_SEARCH_ENDPOINT, WEB_SEARCH_TOOL, { search_query: args.query }, apiKey);
        return {
          content: truncateMiddle(text, MAX_WEB_CHARS),
          details: { query: args.query, truncated: text.length > MAX_WEB_CHARS },
        };
      } catch (err) {
        throw new Error(`Web search failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  });
}

/** `web_read`: Z.AI's reader MCP, which turns a page into text the model can quote. */
export function createWebReadTool(deps: WebToolDeps = {}): Tool {
  const callMcp = deps.callMcp ?? defaultCallMcp;
  return defineTool({
    name: 'web_read',
    description:
      'Fetches one web page and returns its readable content (title, main text, links). Use it after ' +
      'web_search on a URL worth reading in full, or on a documentation page the question cites. ' +
      'It reads the live page, so the content is current.',
    kind: 'read',
    schema: z.object({
      url: z.string().describe('The full URL of the page to read, including the scheme (https://...).'),
    }),
    run: async (args, ctx) => {
      const apiKey = apiKeyOf(ctx);
      try {
        const text = await callMcp(WEB_READ_ENDPOINT, WEB_READ_TOOL, { url: args.url }, apiKey);
        return {
          content: truncateMiddle(text, MAX_WEB_CHARS),
          details: { url: args.url, truncated: text.length > MAX_WEB_CHARS },
        };
      } catch (err) {
        throw new Error(`Web read failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  });
}

/** Both web tools, for a registry that wants them together. */
export function createWebTools(deps: WebToolDeps = {}): Tool[] {
  return [createWebSearchTool(deps), createWebReadTool(deps)];
}
