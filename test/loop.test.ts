import { test } from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { runTurn } from '../src/agent/loop';
import { ToolRegistry, defineTool } from '../src/agent/tools';
import type { AppliedEdit, ToolContext, ToolResult } from '../src/agent/tools';
import type { TurnDeps, TurnEvent } from '../src/agent/turn';
import { GlmError } from '../src/core/glmClient';
import type { ChatMessage, CancelToken, StreamChatResult } from '../src/core/glmClient';
import { applyFileEdits, type ApplyAdapter } from '../src/edit/review';
import { createWriteTools } from '../src/tools/writeFs';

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
  assert.equal(outcome.undoEdits, undefined, 'a turn that changed nothing has no undo');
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
  assert.equal(h.events.some((event) => event.type === 'edits'), false, 'a read tool reports no edits');
  assert.equal(outcome.undoEdits, undefined);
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

/** A change with a stub undo; tests pass the same function for edits of one group. */
function fakeEdit(path: string, undo: () => Promise<void>, created = false): AppliedEdit {
  return { path, added: 1, removed: created ? 0 : 1, created, undo };
}

/** A write tool that records fixed edits on the turn's journal, the way write_file does. */
function recorder(name: string, edits: readonly AppliedEdit[]) {
  return defineTool({
    name,
    description: `Records ${edits.length} edit(s).`,
    kind: 'write',
    schema: z.object({}),
    run: async (_args, ctx): Promise<ToolResult> => {
      for (const edit of edits) {
        ctx.journal?.record(edit);
      }
      return { content: `${edits.length} edit(s)` };
    },
  });
}

function editsEvents(events: readonly TurnEvent[]): Extract<TurnEvent, { type: 'edits' }>[] {
  return events.filter((event): event is Extract<TurnEvent, { type: 'edits' }> => event.type === 'edits');
}

test('a tool run that records two edits emits one edits event with both summaries', async () => {
  const script = scripter();
  script.push({
    text: '',
    reasoning: '',
    toolCalls: [{ id: 'c1', name: 'record', arguments: '{}' }],
    usage: {},
    finishReason: 'tool_calls',
  });
  script.push({ text: 'done', reasoning: '', toolCalls: [], usage: {}, finishReason: 'stop' });
  const undo = async (): Promise<void> => {};
  const tool = recorder('record', [fakeEdit('/ws/a.ts', undo), fakeEdit('/ws/new.ts', undo, true)]);
  const h = harness({ registry: new ToolRegistry().register(tool), script });

  const outcome = await runTurn([{ role: 'user', content: 'go' }], h.deps);

  const reported = editsEvents(h.events);
  assert.equal(reported.length, 1, 'one event for the run, not one per file');
  assert.deepEqual(reported[0], {
    type: 'edits',
    messageId: 'm1',
    edits: [
      { path: '/ws/a.ts', added: 1, removed: 1, created: false },
      { path: '/ws/new.ts', added: 1, removed: 0, created: true },
    ],
  });
  assert.equal('undo' in (reported[0].edits[0] ?? {}), false, 'summaries carry no undo handle');
  assert.equal(outcome.toolCalls[0].status, 'done');
  assert.equal(typeof outcome.undoEdits, 'function');
});

test('undoEdits reverts the tool runs newest first, and a group undo shared by several files runs once', async () => {
  const script = scripter();
  script.push({
    text: '',
    reasoning: '',
    toolCalls: [{ id: 'c1', name: 'first', arguments: '{}' }],
    usage: {},
    finishReason: 'tool_calls',
  });
  script.push({
    text: '',
    reasoning: '',
    toolCalls: [{ id: 'c2', name: 'second', arguments: '{}' }],
    usage: {},
    finishReason: 'tool_calls',
  });
  script.push({ text: 'done', reasoning: '', toolCalls: [], usage: {}, finishReason: 'stop' });
  const order: string[] = [];
  const groupA = async (): Promise<void> => {
    order.push('A');
  };
  const groupB = async (): Promise<void> => {
    order.push('B');
  };
  // One apply that touched two files records two edits with the same group undo.
  const first = recorder('first', [fakeEdit('/ws/a.ts', groupA), fakeEdit('/ws/b.ts', groupA)]);
  const second = recorder('second', [fakeEdit('/ws/a.ts', groupB)]);
  const h = harness({ registry: new ToolRegistry().register(first).register(second), script });

  const outcome = await runTurn([{ role: 'user', content: 'go' }], h.deps);

  const reported = editsEvents(h.events);
  assert.deepEqual(
    reported.map((event) => event.edits.map((edit) => edit.path)),
    [['/ws/a.ts', '/ws/b.ts'], ['/ws/a.ts']],
    'each run reports only the edits it added'
  );
  assert.ok(outcome.undoEdits);
  await outcome.undoEdits();
  assert.deepEqual(order, ['B', 'A'], 'newest group first, the shared undo exactly once');
  await outcome.undoEdits();
  assert.deepEqual(order, ['B', 'A', 'B', 'A'], 'undoing again replays the same groups');
});

test('edits recorded before a tool throws are still reported and undoable', async () => {
  const script = scripter();
  script.push({
    text: '',
    reasoning: '',
    toolCalls: [{ id: 'c1', name: 'halfway', arguments: '{}' }],
    usage: {},
    finishReason: 'tool_calls',
  });
  script.push({ text: 'recovered', reasoning: '', toolCalls: [], usage: {}, finishReason: 'stop' });
  let undone = 0;
  const halfway = defineTool({
    name: 'halfway',
    description: 'Writes, then fails.',
    kind: 'write',
    schema: z.object({}),
    run: async (_args, ctx): Promise<ToolResult> => {
      ctx.journal?.record(fakeEdit('/ws/a.ts', async () => {
        undone += 1;
      }));
      throw new Error('the write landed but the check did not');
    },
  });
  const h = harness({ registry: new ToolRegistry().register(halfway), script });

  const outcome = await runTurn([{ role: 'user', content: 'go' }], h.deps);

  assert.equal(outcome.toolCalls[0].status, 'error');
  assert.equal(editsEvents(h.events).length, 1, 'the landed edit is reported even though the tool failed');
  await outcome.undoEdits?.();
  assert.equal(undone, 1);
});

class MemoryFs implements ApplyAdapter {
  readonly files = new Map<string, Uint8Array>();

  async readFile(path: string): Promise<Uint8Array | undefined> {
    return this.files.get(path);
  }

  async writeFile(path: string, content: string): Promise<void> {
    this.files.set(path, new TextEncoder().encode(content));
  }

  async deleteFile(path: string): Promise<void> {
    this.files.delete(path);
  }
}

test('write_file and edit_file record their files on the journal, and undoEdits restores the workspace', async () => {
  const fs = new MemoryFs();
  const tools = createWriteTools({
    adapter: fs,
    applyEdits: (edits) => applyFileEdits(edits, { adapter: fs }),
  });
  const registry = new ToolRegistry();
  for (const tool of tools) {
    registry.register(tool);
  }
  const script = scripter();
  script.push({
    text: '',
    reasoning: '',
    toolCalls: [{ id: 'c1', name: 'write_file', arguments: JSON.stringify({ path: 'a.ts', content: 'one\ntwo\n' }) }],
    usage: {},
    finishReason: 'tool_calls',
  });
  script.push({
    text: '',
    reasoning: '',
    toolCalls: [
      {
        id: 'c2',
        name: 'edit_file',
        arguments: JSON.stringify({ path: 'a.ts', edits: [{ old_string: 'two', new_string: 'THREE' }] }),
      },
    ],
    usage: {},
    finishReason: 'tool_calls',
  });
  script.push({ text: 'done', reasoning: '', toolCalls: [], usage: {}, finishReason: 'stop' });
  const h = harness({ registry, script });

  const outcome = await runTurn([{ role: 'user', content: 'go' }], h.deps);

  assert.equal(new TextDecoder().decode(fs.files.get('/ws/a.ts')), 'one\nTHREE\n');
  const reported = editsEvents(h.events);
  assert.deepEqual(reported.map((event) => event.edits), [
    [{ path: '/ws/a.ts', added: 2, removed: 0, created: true }],
    [{ path: '/ws/a.ts', added: 1, removed: 1, created: false }],
  ]);

  await outcome.undoEdits?.();
  assert.equal(fs.files.has('/ws/a.ts'), false, 'the create is undone after the edit');
});
