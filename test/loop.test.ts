import { test } from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { runTurn } from '../src/agent/loop';
import { ToolRegistry, defineTool } from '../src/agent/tools';
import type { ToolContext, ToolResult } from '../src/agent/tools';
import type { TurnDeps, TurnEvent } from '../src/agent/turn';
import { GlmError } from '../src/core/glmClient';
import type { ChatMessage, CancelToken, StreamChatResult } from '../src/core/glmClient';

type Stream = NonNullable<TurnDeps['stream']>;

class FakeToken implements CancelToken {
  private readonly listeners = new Set<() => void>();
  private cancelled = false;

  get isCancellationRequested(): boolean {
    return this.cancelled;
  }

  onCancellationRequested(cb: () => void): { dispose(): void } {
    if (this.cancelled) {
      cb();
      return { dispose() {} };
    }
    this.listeners.add(cb);
    return { dispose: () => this.listeners.delete(cb) };
  }

  cancel(): void {
    if (this.cancelled) {
      return;
    }
    this.cancelled = true;
    for (const listener of [...this.listeners]) {
      listener();
    }
    this.listeners.clear();
  }
}

interface Script {
  /** Every call the loop made, in order. */
  calls: { opts: Parameters<Stream>[0]; tools: unknown[] | undefined }[];
  push(result: StreamChatResult): void;
  stream: Stream;
}

/** A model that answers from a queue instead of the network. */
function scripter(): Script {
  const queue: StreamChatResult[] = [];
  const calls: Script['calls'] = [];
  const stream: Stream = async (opts, _apiKey, _token, handlers) => {
    calls.push({ opts, tools: opts.tools });
    const next = queue.shift();
    if (!next) {
      throw new Error('the scripted stream ran out of results');
    }
    if (next.text) {
      handlers?.onText?.(next.text);
    }
    if (next.reasoning) {
      handlers?.onReasoning?.(next.reasoning);
    }
    if (next.usage.promptTokens !== undefined || next.usage.completionTokens !== undefined) {
      handlers?.onUsage?.(next.usage);
    }
    return next;
  };
  return { calls, push: (result) => queue.push(result), stream };
}

const echo = defineTool({
  name: 'echo',
  description: 'Echoes its text back.',
  kind: 'read',
  schema: z.object({ text: z.string() }),
  run: async (args) => ({ content: `echo:${args.text}`, details: { text: args.text } }),
});

const boom = defineTool({
  name: 'boom',
  description: 'Always throws.',
  kind: 'read',
  schema: z.object({}),
  run: async () => {
    throw new Error('the tool exploded');
  },
});

const writer = defineTool({
  name: 'write_file',
  description: 'Writes a file.',
  kind: 'write',
  schema: z.object({ path: z.string() }),
  run: async () => ({ content: 'wrote' }),
});

interface Harness {
  deps: TurnDeps;
  events: TurnEvent[];
  token: FakeToken;
  script: Script;
}

function harness(options: {
  registry: ToolRegistry;
  script: Script;
  token?: FakeToken;
  mode?: 'ask' | 'agent';
  trusted?: boolean;
  maxSteps?: number;
  messages?: ChatMessage[];
  maxToolResultChars?: number;
}): Harness {
  const events: TurnEvent[] = [];
  const token = options.token ?? new FakeToken();
  const deps: TurnDeps = {
    settings: {
      baseUrl: 'https://example.test/v4',
      model: 'glm-test',
      thinking: false,
      temperature: 0.2,
      maxTokens: 1024,
      timeoutMs: 5000,
      mode: options.mode ?? 'agent',
    },
    messageId: 'm1',
    registry: options.registry,
    policy: { allowOutsideWorkspace: false, commandDenylist: [], commandAsklist: [], secretPatterns: [] },
    budget: {
      maxSteps: options.maxSteps ?? 25,
      contextTokens: 100_000,
      maxToolResultChars: options.maxToolResultChars ?? 20_000,
    },
    apiKey: 'key',
    token,
    workspaceFolders: ['/ws'],
    trusted: options.trusted ?? true,
    ui: { ask: async () => undefined, confirm: async () => true, plan() {}, notify() {} },
    log() {},
    onEvent: (event) => events.push(event),
    stream: options.script.stream,
  };
  return { deps, events, token, script: options.script };
}

function types(events: readonly TurnEvent[]): string[] {
  return events.map((event) => event.type);
}

test('a plain answer is one step, with the events in order', async () => {
  const script = scripter();
  script.push({
    text: 'Hello there',
    reasoning: '',
    toolCalls: [],
    usage: { promptTokens: 12, completionTokens: 4 },
    finishReason: 'stop',
  });
  const h = harness({ registry: new ToolRegistry().register(echo), script });
  const outcome = await runTurn([{ role: 'user', content: 'hi' }], h.deps);

  assert.deepEqual(types(h.events), ['assistantStart', 'textDelta', 'usage', 'assistantEnd']);
  const end = h.events[3];
  assert.equal(end.type === 'assistantEnd' && end.finishReason, 'stop');
  assert.equal(outcome.text, 'Hello there');
  assert.equal(outcome.steps.length, 1);
  assert.equal(outcome.cancelled, false);
  assert.equal(outcome.error, undefined);
  assert.deepEqual(outcome.usage, { promptTokens: 12, completionTokens: 4 });
  assert.equal(h.script.calls.length, 1);
  assert.equal(h.script.calls[0].opts.baseUrl, 'https://example.test/v4');
  assert.equal(h.script.calls[0].opts.model, 'glm-test');
  assert.equal(h.script.calls[0].opts.thinking, false);
  assert.equal(h.script.calls[0].opts.temperature, 0.2);
  assert.equal(h.script.calls[0].opts.maxTokens, 1024);
  assert.equal(h.script.calls[0].opts.timeoutMs, 5000);
});

test('a tool round feeds the call and its result back to the next step', async () => {
  const script = scripter();
  script.push({
    text: '',
    reasoning: 'thinking about it',
    toolCalls: [{ id: 'c1', name: 'echo', arguments: JSON.stringify({ text: 'hi' }) }],
    usage: { promptTokens: 10, completionTokens: 2 },
    finishReason: 'tool_calls',
  });
  script.push({
    text: 'The answer',
    reasoning: '',
    toolCalls: [],
    usage: { promptTokens: 20, completionTokens: 3 },
    finishReason: 'stop',
  });
  const h = harness({ registry: new ToolRegistry().register(echo), script });
  const outcome = await runTurn([{ role: 'user', content: 'hi' }], h.deps);

  assert.equal(outcome.steps.length, 2);
  assert.equal(outcome.steps[0].reasoning, 'thinking about it');
  assert.equal(outcome.steps[0].toolCalls.length, 1);
  assert.equal(outcome.steps[0].toolCalls[0].status, 'done');
  assert.equal(outcome.steps[0].toolCalls[0].result, 'echo:hi');
  assert.equal(outcome.text, 'The answer');

  assert.equal(h.script.calls.length, 2);
  const messages = h.script.calls[1].opts.messages;
  const assistant = messages[messages.length - 2];
  assert.equal(assistant.role, 'assistant');
  assert.equal(assistant.role === 'assistant' && assistant.reasoning_content, 'thinking about it');
  assert.deepEqual(
    assistant.role === 'assistant' && assistant.tool_calls,
    [{ id: 'c1', name: 'echo', arguments: JSON.stringify({ text: 'hi' }) }]
  );
  const tool = messages[messages.length - 1];
  assert.deepEqual(tool, { role: 'tool', tool_call_id: 'c1', content: 'echo:hi' });

  const starts = h.events.filter((event) => event.type === 'toolStart');
  const ends = h.events.filter((event) => event.type === 'toolEnd');
  assert.equal(starts.length, 1);
  assert.equal(ends.length, 1);
  assert.equal(ends[0].type === 'toolEnd' && ends[0].isError, false);
  assert.deepEqual(ends[0].type === 'toolEnd' && ends[0].details, { text: 'hi' });
});

test('arguments that are not JSON mark the call as an error and the model continues', async () => {
  const script = scripter();
  script.push({
    text: '',
    reasoning: '',
    toolCalls: [{ id: 'c1', name: 'echo', arguments: '{"text": ' }],
    usage: {},
    finishReason: 'tool_calls',
  });
  script.push({ text: 'recovered', reasoning: '', toolCalls: [], usage: {}, finishReason: 'stop' });
  const h = harness({ registry: new ToolRegistry().register(echo), script });
  const outcome = await runTurn([{ role: 'user', content: 'hi' }], h.deps);

  assert.equal(outcome.toolCalls.length, 1);
  assert.equal(outcome.toolCalls[0].status, 'error');
  assert.match(outcome.toolCalls[0].result ?? '', /^Invalid arguments:/);
  const messages = h.script.calls[1].opts.messages;
  const tool = messages[messages.length - 1];
  assert.equal(tool.role, 'tool');
  assert.match(tool.role === 'tool' ? tool.content : '', /^Error: Invalid arguments:/);
  assert.equal(outcome.text, 'recovered');
});

test('a tool that throws becomes an error result and the turn continues', async () => {
  const script = scripter();
  script.push({
    text: '',
    reasoning: '',
    toolCalls: [{ id: 'c1', name: 'boom', arguments: '{}' }],
    usage: {},
    finishReason: 'tool_calls',
  });
  script.push({ text: 'carried on', reasoning: '', toolCalls: [], usage: {}, finishReason: 'stop' });
  const h = harness({ registry: new ToolRegistry().register(boom), script });
  const outcome = await runTurn([{ role: 'user', content: 'hi' }], h.deps);

  assert.equal(outcome.toolCalls[0].status, 'error');
  assert.equal(outcome.toolCalls[0].result, 'the tool exploded');
  const messages = h.script.calls[1].opts.messages;
  const tool = messages[messages.length - 1];
  assert.equal(tool.role === 'tool' ? tool.content : '', 'Error: the tool exploded');
  assert.equal(outcome.text, 'carried on');
  const end = h.events.find((event) => event.type === 'toolEnd');
  assert.equal(end?.type === 'toolEnd' && end.isError, true);
});

test('the step budget stops the turn with a warning notice', async () => {
  const script = scripter();
  script.push({
    text: '',
    reasoning: '',
    toolCalls: [{ id: 'c1', name: 'echo', arguments: JSON.stringify({ text: 'hi' }) }],
    usage: {},
    finishReason: 'tool_calls',
  });
  const h = harness({ registry: new ToolRegistry().register(echo), script, maxSteps: 1 });
  const outcome = await runTurn([{ role: 'user', content: 'hi' }], h.deps);

  assert.match(outcome.error ?? '', /Stopped after 1 tool rounds/);
  const notice = h.events.find((event) => event.type === 'notice');
  assert.equal(notice?.type === 'notice' && notice.level, 'warning');
  assert.match(notice?.type === 'notice' ? notice.message : '', /Stopped after 1 tool rounds/);
  assert.equal(h.script.calls.length, 1);
});

test('cancelling marks the running call and reports cancelled', async () => {
  const token = new FakeToken();
  const script = scripter();
  const hang = defineTool({
    name: 'hang',
    description: 'Never answers.',
    kind: 'read',
    schema: z.object({}),
    run: async (_args: unknown, _ctx: ToolContext): Promise<ToolResult> => {
      token.cancel();
      return new Promise<ToolResult>(() => {});
    },
  });
  script.push({
    text: '',
    reasoning: '',
    toolCalls: [{ id: 'c1', name: 'hang', arguments: '{}' }],
    usage: {},
    finishReason: 'tool_calls',
  });
  const h = harness({ registry: new ToolRegistry().register(hang), script, token });
  const outcome = await runTurn([{ role: 'user', content: 'hi' }], h.deps);

  assert.equal(outcome.cancelled, true);
  assert.equal(outcome.error, undefined);
  assert.equal(outcome.toolCalls[0].status, 'error');
  assert.equal(outcome.toolCalls[0].result, '[cancelled]');
  assert.equal(h.events.some((event) => event.type === 'assistantEnd'), false);
  assert.equal(h.events.some((event) => event.type === 'toolEnd'), false);
  assert.equal(h.script.calls.length, 1);
});

test('ask mode never offers write tools, so calling one is an unknown tool', async () => {
  const script = scripter();
  script.push({
    text: '',
    reasoning: '',
    toolCalls: [{ id: 'w1', name: 'write_file', arguments: JSON.stringify({ path: 'x.txt' }) }],
    usage: {},
    finishReason: 'tool_calls',
  });
  script.push({ text: 'done', reasoning: '', toolCalls: [], usage: {}, finishReason: 'stop' });
  const h = harness({ registry: new ToolRegistry().register(writer), script, mode: 'ask' });
  const outcome = await runTurn([{ role: 'user', content: 'write it' }], h.deps);

  assert.equal(outcome.toolCalls[0].status, 'error');
  assert.equal(outcome.toolCalls[0].result, 'Unknown tool "write_file".');
  assert.equal(h.script.calls[0].tools, undefined);
});

test('an untrusted workspace is read-only like ask mode', async () => {
  const script = scripter();
  script.push({
    text: '',
    reasoning: '',
    toolCalls: [{ id: 'w1', name: 'write_file', arguments: JSON.stringify({ path: 'x.txt' }) }],
    usage: {},
    finishReason: 'tool_calls',
  });
  script.push({ text: 'done', reasoning: '', toolCalls: [], usage: {}, finishReason: 'stop' });
  const h = harness({
    registry: new ToolRegistry().register(writer),
    script,
    mode: 'agent',
    trusted: false,
  });
  const outcome = await runTurn([{ role: 'user', content: 'write it' }], h.deps);

  assert.equal(outcome.toolCalls[0].result, 'Unknown tool "write_file".');
  assert.equal(h.script.calls[0].tools, undefined);
});

test('read calls in one step run in parallel, before the next model call', async () => {
  const script = scripter();
  const order: string[] = [];
  let release = (): void => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const first = defineTool({
    name: 'first',
    description: 'Waits for the second.',
    kind: 'read',
    schema: z.object({}),
    run: async () => {
      order.push('first:start');
      await gate;
      order.push('first:end');
      return { content: 'one' };
    },
  });
  const second = defineTool({
    name: 'second',
    description: 'Releases the first.',
    kind: 'read',
    schema: z.object({}),
    run: async () => {
      order.push('second:start');
      release();
      order.push('second:end');
      return { content: 'two' };
    },
  });
  script.push({
    text: '',
    reasoning: '',
    toolCalls: [
      { id: 'a', name: 'first', arguments: '{}' },
      { id: 'b', name: 'second', arguments: '{}' },
    ],
    usage: {},
    finishReason: 'tool_calls',
  });
  script.push({ text: 'both done', reasoning: '', toolCalls: [], usage: {}, finishReason: 'stop' });
  const h = harness({ registry: new ToolRegistry().register(first).register(second), script });

  const outcome = await Promise.race([
    runTurn([{ role: 'user', content: 'hi' }], h.deps),
    new Promise<never>((_resolve, reject) =>
      setTimeout(() => reject(new Error('the read calls did not run in parallel')), 2000)
    ),
  ]);

  assert.deepEqual(order, ['first:start', 'second:start', 'second:end', 'first:end']);
  assert.equal(outcome.text, 'both done');
  const starts = h.events.map((event, at) => ({ event, at })).filter(({ event }) => event.type === 'assistantStart');
  const secondStep = starts[1].at;
  const ends = h.events.map((event, at) => ({ event, at })).filter(({ event }) => event.type === 'toolEnd');
  assert.equal(ends.length, 2);
  assert.equal(ends.every(({ at }) => at < secondStep), true);
  assert.deepEqual(
    outcome.toolCalls.map((call) => [call.id, call.result]),
    [['a', 'one'], ['b', 'two']]
  );
});

test('usage is summed over every step', async () => {  const script = scripter();
  script.push({
    text: '',
    reasoning: '',
    toolCalls: [{ id: 'c1', name: 'echo', arguments: JSON.stringify({ text: 'hi' }) }],
    usage: { promptTokens: 10, completionTokens: 5 },
    finishReason: 'tool_calls',
  });
  script.push({
    text: 'done',
    reasoning: '',
    toolCalls: [],
    usage: { promptTokens: 25, completionTokens: 7 },
    finishReason: 'stop',
  });
  const h = harness({ registry: new ToolRegistry().register(echo), script });
  const outcome = await runTurn([{ role: 'user', content: 'hi' }], h.deps);

  assert.deepEqual(outcome.usage, { promptTokens: 35, completionTokens: 12 });
  const usageEvents = h.events.filter((event) => event.type === 'usage');
  assert.equal(usageEvents.length, 2);
  assert.deepEqual(
    usageEvents.map((event) => (event.type === 'usage' ? event.usage : undefined)),
    [
      { promptTokens: 10, completionTokens: 5 },
      { promptTokens: 35, completionTokens: 12 },
    ]
  );
});

test('a model error ends the turn, keeps the partial text, and emits an error event', async () => {
  const script = scripter();
  script.stream = async (opts, _apiKey, _token, handlers) => {
    script.calls.push({ opts, tools: opts.tools });
    handlers?.onText?.('partial answer');
    throw new GlmError('GLM request failed with HTTP 500.', 500);
  };
  const h = harness({ registry: new ToolRegistry().register(echo), script });
  const outcome = await runTurn([{ role: 'user', content: 'hi' }], h.deps);

  assert.equal(outcome.error, 'GLM request failed with HTTP 500.');
  assert.equal(outcome.cancelled, false);
  assert.equal(outcome.steps.length, 1);
  assert.equal(outcome.steps[0].text, 'partial answer');
  assert.deepEqual(types(h.events), ['assistantStart', 'textDelta', 'error']);
});
