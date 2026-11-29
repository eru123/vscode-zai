import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ToolContext } from '../src/agent/tools';
import { requestCompletion, streamChat, type CancelToken, type ChatToolDefinition } from '../src/core/glmClient';
import { QuotaReader } from '../src/integrate/quota';
import { createWebSearchTool } from '../src/tools/web';

/**
 * Integration tests against the live Z.AI Coding Plan. They cost real quota, so
 * they run only when ZAI_API_KEY is set and are kept to four requests:
 * one streamed tool call, one plain completion, one quota read, one MCP search.
 */
const key = process.env.ZAI_API_KEY;
const skip = key && process.env.ZAI_LIVE === '1' ? false : 'set ZAI_LIVE=1 and ZAI_API_KEY to run live tests';

const BASE_URL = 'https://api.z.ai/api/coding/paas/v4';
const MODEL = 'glm-5.3-flash';
const TIMEOUT_MS = 120_000;

const neverCancel: CancelToken = {
  isCancellationRequested: false,
  onCancellationRequested: () => ({ dispose() {} }),
};

function context(): ToolContext {
  return {
    workspaceFolders: ['/ws'],
    trusted: true,
    policy: { allowOutsideWorkspace: false, commandDenylist: [], commandAsklist: [], secretPatterns: [] },
    token: { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) },
    log() {},
    ui: { ask: async () => undefined, confirm: async () => true, plan() {}, notify() {} },
    glm: { baseUrl: BASE_URL, apiKey: key ?? '' },
  };
}

test('streamChat: GLM streams a tool call, thinking and usage', { skip }, async () => {
  const tools: ChatToolDefinition[] = [
    {
      name: 'read_file',
      description: 'Reads one file from the workspace.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', description: 'Workspace-relative path of the file.' } },
        required: ['path'],
      },
    },
  ];
  const text: string[] = [];
  const reasoning: string[] = [];
  const usages: unknown[] = [];
  const toolCallBatches: unknown[] = [];

  const result = await streamChat(
    {
      baseUrl: BASE_URL,
      model: MODEL,
      messages: [
        {
          role: 'system',
          content: 'You are a coding agent. You must call the read_file tool; do not answer in prose.',
        },
        { role: 'user', content: 'Read src/x.ts and tell me what it does.' },
      ],
      tools,
      thinking: true,
      maxTokens: 1024,
      temperature: 0.2,
      timeoutMs: TIMEOUT_MS,
    },
    key!,
    neverCancel,
    {
      onText: (delta) => text.push(delta),
      onReasoning: (delta) => reasoning.push(delta),
      onToolCalls: (calls) => toolCallBatches.push(calls),
      onUsage: (usage) => usages.push(usage),
    }
  );

  assert.ok(result.toolCalls.length >= 1, 'the model made no tool call');
  const call = result.toolCalls[0];
  assert.equal(call.name, 'read_file');
  assert.equal(typeof call.id, 'string');
  assert.ok(call.id.length > 0, 'tool call has no id');
  const args = JSON.parse(call.arguments) as Record<string, unknown>;
  assert.equal(typeof args.path, 'string');
  assert.ok((args.path as string).length > 0);
  assert.equal(result.finishReason, 'tool_calls');
  assert.ok((result.usage.promptTokens ?? 0) > 0, `promptTokens=${result.usage.promptTokens}`);
  assert.ok((result.usage.completionTokens ?? 0) > 0, `completionTokens=${result.usage.completionTokens}`);
  // The handlers saw exactly what the result holds.
  assert.equal(text.join(''), result.text);
  assert.equal(reasoning.join(''), result.reasoning);
  assert.deepEqual(toolCallBatches[0], result.toolCalls);
  if (result.reasoning.length > 0) {
    assert.ok(reasoning.length > 0, 'reasoning arrived but onReasoning was never called');
  }
  if (usages.length > 0) {
    assert.deepEqual(usages[usages.length - 1], result.usage);
  }
});

test('requestCompletion: a plain answer from glm-5.3-flash', { skip }, async () => {
  const { text, usage } = await requestCompletion(
    {
      baseUrl: BASE_URL,
      model: MODEL,
      messages: [{ role: 'user', content: 'Reply with exactly one word: ok' }],
      maxTokens: 64,
      temperature: 0.2,
      disableThinking: true,
      timeoutMs: TIMEOUT_MS,
    },
    key!,
    neverCancel
  );

  assert.ok(text.trim().length > 0, 'empty completion');
  assert.ok((usage.promptTokens ?? 0) > 0, `promptTokens=${usage.promptTokens}`);
  assert.ok((usage.completionTokens ?? 0) > 0, `completionTokens=${usage.completionTokens}`);
});

test('QuotaReader reads the Coding Plan windows', { skip }, async () => {
  const info = await new QuotaReader({ apiKey: async () => key!, baseUrl: BASE_URL }).read();

  assert.equal(info.error, undefined, `quota error: ${info.error}`);
  assert.equal(info.scope, 'personal');
  assert.equal(info.level, 'max');
  assert.ok(info.windows.length >= 1, 'no quota windows');
  assert.equal(info.windows[0].span, 'fiveHour');
  for (const window of info.windows) {
    const percentage = window.percentage;
    assert.equal(typeof percentage, 'number', `${window.span} has no percentage`);
    assert.ok(percentage! >= 0 && percentage! <= 100, `${window.span} percentage=${percentage}`);
  }
});

test('web_search reaches the live search MCP through the default adapter', { skip }, async () => {
  const tool = createWebSearchTool();
  const result = await tool.run({ query: 'Z.AI GLM coding plan' }, context());

  assert.ok(result.content.trim().length > 0, 'empty search result');
  assert.equal(result.details?.query, 'Z.AI GLM coding plan');
  assert.equal(result.details?.truncated, false);
});
