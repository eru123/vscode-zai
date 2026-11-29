import { test } from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { defineTool, ToolRegistry } from '../src/agent/tools';
import type { Tool } from '../src/agent/tools';
import type { AssistantStep } from '../src/chat/session';
import type { CancelToken, StreamChatResult } from '../src/core/glmClient';
import { createAgentTool } from '../src/tools/agent';
import { StaticAgentCatalog } from '../src/harness/agents';
import type {
  AgentDefinition,
  HarnessDeps,
  HarnessEvent,
  HarnessOutcome,
  HookDecision,
  HookEvent,
  HookInput,
  HookRunner,
  SubagentReport,
} from '../src/harness/contract';
import {
  DEFAULT_CHILD_STEPS,
  NO_REPORT,
  SubagentManager,
  childDeps,
  childRegistry,
  createSubagentManager,
  subagentMessages,
} from '../src/harness/subagent';
import type { SubagentRunArgs } from '../src/harness/subagent';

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

const scout: AgentDefinition = {
  name: 'scout',
  description: 'Looks into something.',
  systemPrompt: 'Be quick and precise.',
  tools: '*',
  source: 'builtin',
};

function outcome(over: Partial<HarnessOutcome> = {}): HarnessOutcome {
  return {
    steps: [],
    text: 'Found it.',
    toolCalls: [],
    usage: { promptTokens: 10, completionTokens: 2 },
    cancelled: false,
    ...over,
  };
}

function types(events: readonly HarnessEvent[]): string[] {
  return events.map((event) => event.type);
}

type Engine = (args: SubagentRunArgs) => Promise<HarnessOutcome>;

interface Options {
  agents?: AgentDefinition[];
  engine?: Engine;
  token?: FakeToken;
  hook?: (event: HookEvent, input: HookInput) => Promise<HookDecision>;
}

interface Harness {
  manager: SubagentManager;
  events: HarnessEvent[];
  logs: string[];
  calls: SubagentRunArgs[];
  hookCalls: { event: HookEvent; input: HookInput }[];
  decisions: HookDecision[];
  token: FakeToken;
}

function harness(options: Options = {}): Harness {
  const events: HarnessEvent[] = [];
  const logs: string[] = [];
  const calls: SubagentRunArgs[] = [];
  const hookCalls: { event: HookEvent; input: HookInput }[] = [];
  const decisions: HookDecision[] = [];
  const token = options.token ?? new FakeToken();
  const hooks: HookRunner = {
    run: async (event, input) => {
      hookCalls.push({ event, input });
      return options.hook ? options.hook(event, input) : (decisions.shift() ?? { block: false });
    },
  };
  const manager = new SubagentManager({
    catalog: new StaticAgentCatalog(options.agents ?? [scout]),
    runChild: async (args) => {
      calls.push(args);
      return options.engine ? options.engine(args) : outcome();
    },
    hooks,
    onEvent: (event) => events.push(event),
    log: (message) => logs.push(message),
    sessionId: 'session-1',
    cwd: '/ws',
    token,
  });
  return { manager, events, logs, calls, hookCalls, decisions, token };
}

/** Collects every report of a manager and resolves with the first one. */
function reports(manager: SubagentManager): { all: SubagentReport[]; first: Promise<SubagentReport> } {
  const all: SubagentReport[] = [];
  let notify: (report: SubagentReport) => void = () => undefined;
  const first = new Promise<SubagentReport>((resolve) => {
    notify = resolve;
  });
  manager.onReport((report) => {
    all.push(report);
    notify(report);
  });
  return { all, first };
}

const progressEngine: Engine = async (args) => {
  args.onEvent({ type: 'assistantStart', messageId: args.messageId, stepIndex: 0 });
  args.onEvent({ type: 'textDelta', messageId: args.messageId, stepIndex: 0, delta: 'Found it.' });
  args.onEvent({ type: 'assistantEnd', messageId: args.messageId, stepIndex: 0, finishReason: 'stop' });
  return outcome();
};

/** An engine that waits until its token cancels, like the real loop does. */
const untilCancelled: Engine = async (args) => {
  await new Promise<void>((resolve) => args.token.onCancellationRequested(() => resolve()));
  return outcome({ text: 'Partial findings.', cancelled: true });
};

test('wait: true resolves with the report, after start, progress, hook and end events in order', async () => {
  const h = harness({ engine: progressEngine });
  const seen = reports(h.manager);
  const result = await h.manager.dispatch({ agent: 'scout', prompt: 'find the config loader', wait: true });

  assert.equal(result.started, true);
  assert.equal(result.name, 'scout');
  assert.equal(result.report, 'Found it.');
  assert.equal(result.cancelled, false);
  assert.equal(result.error, undefined);

  assert.deepEqual(types(h.events), [
    'subagentStart',
    'subagentProgress',
    'subagentProgress',
    'subagentProgress',
    'hook',
    'hook',
    'subagentEnd',
  ]);
  const start = h.events[0];
  assert.deepEqual(start, {
    type: 'subagentStart',
    agentId: result.agentId,
    name: 'scout',
    prompt: 'find the config loader',
    wait: true,
  });
  assert.deepEqual(
    h.events
      .filter((event) => event.type === 'subagentProgress')
      .map((event) => (event.type === 'subagentProgress' ? [event.agentId, event.name, event.event.type] : [])),
    [
      [result.agentId, 'scout', 'assistantStart'],
      [result.agentId, 'scout', 'textDelta'],
      [result.agentId, 'scout', 'assistantEnd'],
    ]
  );
  assert.deepEqual(
    h.events.filter((event) => event.type === 'hook').map((event) => (event.type === 'hook' ? [event.event, event.status] : [])),
    [
      ['SubagentStop', 'running'],
      ['SubagentStop', 'allowed'],
    ]
  );
  assert.deepEqual(h.events.at(-1), {
    type: 'subagentEnd',
    agentId: result.agentId,
    name: 'scout',
    report: 'Found it.',
    cancelled: false,
  });

  // What the engine was given, and that the child's token follows the parent's.
  assert.equal(h.calls.length, 1);
  const args = h.calls[0];
  assert.deepEqual(args.agent, scout);
  assert.equal(args.prompt, 'find the config loader');
  assert.equal(args.messageId, result.agentId);
  assert.equal(args.history, undefined);
  assert.equal(args.token.isCancellationRequested, false);
  h.token.cancel();
  assert.equal(args.token.isCancellationRequested, true);

  // The report carries the outcome, and the hook saw the stop.
  assert.equal(seen.all.length, 1);
  assert.deepEqual(seen.all[0], {
    agentId: result.agentId,
    name: 'scout',
    report: 'Found it.',
    usage: { promptTokens: 10, completionTokens: 2 },
    steps: [],
    cancelled: false,
  });
  assert.equal(h.hookCalls.length, 1);
  assert.equal(h.hookCalls[0].event, 'SubagentStop');
  assert.equal(h.hookCalls[0].input.agent, 'scout');
  assert.equal(h.hookCalls[0].input.stopReason, 'finished');
  assert.equal(h.hookCalls[0].input.sessionId, 'session-1');
  assert.equal(h.hookCalls[0].input.cwd, '/ws');

  assert.deepEqual(h.manager.running(), []);
  assert.ok(h.logs.some((line) => /sub-agent scout started \(waiting for its report\)/.test(line)));
  assert.ok(h.logs.some((line) => /sub-agent scout finished \(0 steps\)/.test(line)));
});

test('wait: false returns at once; the report arrives later through onReport while running() tracks the child', async () => {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const h = harness({
    engine: async (args) => {
      await gate;
      args.onEvent({ type: 'notice', message: 'done looking', level: 'info' });
      return outcome({ text: 'It is in src/config.ts:12.' });
    },
  });
  const seen = reports(h.manager);

  const result = await h.manager.dispatch({ agent: 'scout', prompt: 'look around', wait: false });
  assert.equal(result.started, true);
  assert.equal(result.name, 'scout');
  assert.equal('report' in result, false);
  assert.deepEqual(types(h.events), ['subagentStart']);
  assert.deepEqual(h.manager.running(), [{ agentId: result.agentId, name: 'scout' }]);
  const handle = h.manager.handles()[0];
  assert.deepEqual(
    { agentId: handle.agentId, name: handle.name, prompt: handle.prompt },
    { agentId: result.agentId, name: 'scout', prompt: 'look around' }
  );
  assert.equal(typeof handle.cancel, 'function');
  assert.deepEqual(seen.all, []);
  assert.equal(h.hookCalls.length, 0);

  release();
  const report = await seen.first;
  assert.deepEqual(await handle.done, report);
  assert.equal(report.agentId, result.agentId);
  assert.equal(report.name, 'scout');
  assert.equal(report.report, 'It is in src/config.ts:12.');
  assert.equal(report.cancelled, false);
  assert.equal(seen.all.length, 1);
  assert.deepEqual(types(h.events), ['subagentStart', 'subagentProgress', 'hook', 'hook', 'subagentEnd']);
  const end = h.events.at(-1);
  assert.equal(end?.type === 'subagentEnd' && end.report, 'It is in src/config.ts:12.');
  assert.equal(h.hookCalls.length, 1);
  assert.deepEqual(h.manager.running(), []);
  assert.deepEqual(h.manager.handles(), []);
  assert.ok(h.logs.some((line) => /sub-agent scout started \(in the background\)/.test(line)));
});

test('an unknown agent throws with the names that exist, and nothing starts', async () => {
  const h = harness({ agents: [scout, { ...scout, name: 'planner', description: 'Plans.' }] });
  await assert.rejects(
    h.manager.dispatch({ agent: 'nope', prompt: 'p', wait: true }),
    /No agent named "nope"\. Available: scout, planner$/
  );
  assert.deepEqual(h.events, []);
  assert.deepEqual(h.calls, []);
  assert.deepEqual(h.manager.running(), []);

  const empty = harness({ agents: [] });
  await assert.rejects(empty.manager.dispatch({ agent: 'x', prompt: 'p', wait: false }), /Available: none$/);
});

test('a SubagentStop continue runs one more pass with the first pass as history; a second continue is ignored', async () => {
  const firstSteps: AssistantStep[] = [
    {
      text: '',
      reasoning: 'looking',
      toolCalls: [{ id: 'c1', name: 'read_file', args: '{"path":"a.ts"}', status: 'done', result: 'export const a = 1;' }],
    },
    { text: 'First pass done.', toolCalls: [] },
  ];
  let pass = 0;
  const h = harness({
    engine: async () => {
      pass += 1;
      if (pass === 1) {
        return outcome({ steps: firstSteps, text: 'First pass done.', usage: { promptTokens: 10, completionTokens: 2 } });
      }
      return outcome({
        steps: [{ text: 'Also the tests.', toolCalls: [] }],
        text: 'Also the tests.',
        usage: { promptTokens: 5, completionTokens: 1 },
      });
    },
  });
  h.decisions.push({ block: false, continue: true, reason: 'check the tests too' });
  h.decisions.push({ block: false, continue: true, reason: 'once more' });
  const seen = reports(h.manager);

  const result = await h.manager.dispatch({ agent: 'scout', prompt: 'review a.ts', wait: true });

  assert.equal(result.report, 'Also the tests.');
  assert.equal(h.calls.length, 2);
  assert.equal(h.calls[0].history, undefined);
  assert.equal(h.calls[1].prompt, '[hook] continue: check the tests too');
  assert.deepEqual(h.calls[1].history, [
    { role: 'user', content: 'review a.ts' },
    {
      role: 'assistant',
      content: '',
      reasoning_content: 'looking',
      tool_calls: [{ id: 'c1', name: 'read_file', arguments: '{"path":"a.ts"}' }],
    },
    { role: 'tool', tool_call_id: 'c1', content: 'export const a = 1;' },
    { role: 'assistant', content: 'First pass done.' },
  ]);
  assert.equal(h.calls[1].messageId, h.calls[0].messageId);

  assert.equal(h.hookCalls.length, 2);
  assert.deepEqual(
    h.hookCalls.map((call) => [call.input.agent, call.input.stopReason]),
    [
      ['scout', 'finished'],
      ['scout', 'finished'],
    ]
  );
  assert.deepEqual(types(h.events), ['subagentStart', 'hook', 'hook', 'hook', 'hook', 'subagentEnd']);

  assert.equal(seen.all.length, 1);
  const report = seen.all[0];
  assert.equal(report.report, 'Also the tests.');
  assert.equal(report.steps.length, 3);
  assert.deepEqual(report.steps[0], firstSteps[0]);
  assert.equal(report.steps[2].text, 'Also the tests.');
  assert.deepEqual(report.usage, { promptTokens: 15, completionTokens: 3 });
  assert.equal(report.cancelled, false);
  assert.ok(h.logs.some((line) => /the SubagentStop hook asked it to continue/.test(line)));
});

test('a continue without a reason, or one after an error, still sends the child back once', async () => {
  let pass = 0;
  const h = harness({
    engine: async () => {
      pass += 1;
      return pass === 1 ? outcome({ text: '', error: 'Stopped after 10 tool rounds.' }) : outcome({ text: 'Finished properly.' });
    },
  });
  h.decisions.push({ block: false, continue: true });
  h.decisions.push({ block: false, continue: true });

  const result = await h.manager.dispatch({ agent: 'scout', prompt: 'p', wait: true });
  assert.equal(result.report, 'Finished properly.');
  assert.equal(result.error, undefined);
  assert.equal(h.calls.length, 2);
  assert.equal(h.calls[1].prompt, '[hook] continue: the hook asked for more work');
  assert.deepEqual(
    h.hookCalls.map((call) => call.input.stopReason),
    ['Stopped after 10 tool rounds.', 'finished']
  );
});

test('a SubagentStop hook that throws does not lose the report; the failure is logged and shown', async () => {
  const h = harness({
    hook: async () => {
      throw new Error('hook exploded');
    },
  });
  const result = await h.manager.dispatch({ agent: 'scout', prompt: 'p', wait: true });

  assert.equal(result.report, 'Found it.');
  assert.deepEqual(
    h.events.filter((event) => event.type === 'hook').map((event) => (event.type === 'hook' ? [event.status, event.detail] : [])),
    [
      ['running', 'scout'],
      ['failed', 'hook exploded'],
    ]
  );
  assert.equal(h.events.at(-1)?.type, 'subagentEnd');
  assert.ok(h.logs.some((line) => /SubagentStop hook failed for scout: hook exploded/.test(line)));
  assert.equal(h.calls.length, 1);
});

test('cancelAll cancels the child token; a waited dispatch resolves cancelled and subagentEnd says so', async () => {
  const h = harness({ engine: untilCancelled });
  const seen = reports(h.manager);

  const pending = h.manager.dispatch({ agent: 'scout', prompt: 'p', wait: true });
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].token.isCancellationRequested, false);
  h.manager.cancelAll();
  assert.equal(h.calls[0].token.isCancellationRequested, true);

  const result = await pending;
  assert.equal(result.started, true);
  assert.equal(result.report, 'Partial findings.');
  assert.equal(result.cancelled, true);
  const report = await seen.first;
  assert.equal(report.cancelled, true);
  assert.equal(report.report, 'Partial findings.');
  assert.deepEqual(h.events.at(-1), {
    type: 'subagentEnd',
    agentId: result.agentId,
    name: 'scout',
    report: 'Partial findings.',
    cancelled: true,
  });
  assert.equal(h.hookCalls.length, 0, 'a cancelled child is not asked whether to continue');
  assert.deepEqual(h.manager.running(), []);
});

test('a cancelled child is reported cancelled even when its engine returns normally; cancel of an unknown id is false', async () => {
  const h = harness({
    engine: async (args) => {
      await new Promise<void>((resolve) => args.token.onCancellationRequested(() => resolve()));
      return outcome();
    },
  });
  const seen = reports(h.manager);
  const result = await h.manager.dispatch({ agent: 'scout', prompt: 'p', wait: false });

  assert.equal(h.manager.cancel(result.agentId), true);
  assert.equal(h.manager.cancel('not-running'), false);
  const report = await seen.first;
  assert.equal(report.cancelled, true);
  assert.equal(report.report, 'Found it.');
  const end = h.events.at(-1);
  assert.equal(end?.type === 'subagentEnd' && end.cancelled, true);
  assert.deepEqual(h.manager.running(), []);
});

test('cancelling the parent turn cancels its children', async () => {
  const token = new FakeToken();
  const h = harness({ token, engine: untilCancelled });
  const seen = reports(h.manager);
  await h.manager.dispatch({ agent: 'scout', prompt: 'p', wait: false });

  token.cancel();
  const report = await seen.first;
  assert.equal(report.cancelled, true);
});

test('an engine that throws becomes a report with the error and the placeholder text', async () => {
  const h = harness({
    engine: async () => {
      throw new Error('engine exploded');
    },
  });
  const result = await h.manager.dispatch({ agent: 'scout', prompt: 'p', wait: true });

  assert.equal(result.report, NO_REPORT);
  assert.equal(result.error, 'engine exploded');
  assert.equal(result.cancelled, false);
  const end = h.events.at(-1);
  assert.equal(end?.type === 'subagentEnd' && end.error, 'engine exploded');
  assert.equal(end?.type === 'subagentEnd' && end.cancelled, false);
  assert.deepEqual(h.hookCalls, [], 'a child whose engine threw is not asked to continue');
  assert.ok(h.logs.some((line) => /sub-agent scout failed: engine exploded/.test(line)));
  assert.deepEqual(h.manager.running(), []);
});

test('a child that says nothing reports the placeholder', async () => {
  const h = harness({ engine: async () => outcome({ text: '   ', steps: [{ text: '', toolCalls: [] }] }) });
  const result = await h.manager.dispatch({ agent: 'scout', prompt: 'p', wait: true });
  assert.equal(result.report, NO_REPORT);
});

test('report handlers can be removed, and one that throws does not stop the others', async () => {
  const h = harness();
  const seen: string[] = [];
  const off = h.manager.onReport(() => seen.push('removed'));
  h.manager.onReport(() => {
    throw new Error('handler broke');
  });
  h.manager.onReport((report) => seen.push(report.name));
  off();

  await h.manager.dispatch({ agent: 'scout', prompt: 'p', wait: true });
  assert.deepEqual(seen, ['scout']);
  assert.ok(h.logs.some((line) => /report handler failed: handler broke/.test(line)));
});

test("the child's own hook events pass through tagged with its name, and listAgents names the catalog", async () => {
  const h = harness({
    engine: async (args) => {
      args.onEvent({ type: 'hook', event: 'PreToolUse', status: 'allowed', detail: 'read_file' });
      return outcome();
    },
  });
  await h.manager.dispatch({ agent: 'scout', prompt: 'p', wait: true });
  assert.deepEqual(h.events.filter((event) => event.type === 'hook' && event.event === 'PreToolUse'), [
    { type: 'hook', event: 'PreToolUse', status: 'allowed', detail: 'scout: read_file' },
  ]);
  assert.deepEqual(h.manager.listAgents(), [{ name: 'scout', description: 'Looks into something.' }]);
});

test('subagentMessages frames the agent prompt, keeps the history before the task, and copes with no prompt', () => {
  const messages = subagentMessages(scout, 'find it', [{ role: 'user', content: 'earlier' }]);
  assert.equal(messages.length, 3);
  assert.equal(messages[0].role, 'system');
  assert.equal(
    messages[0].content,
    'Be quick and precise.\n\nYou are the "scout" sub-agent. Work only on what the parent asked. Finish with a ' +
      'concise report: what you did, what you found, file:line references, anything you could not verify.'
  );
  assert.deepEqual(messages[1], { role: 'user', content: 'earlier' });
  assert.deepEqual(messages[2], { role: 'user', content: 'find it' });

  const bare = subagentMessages({ ...scout, systemPrompt: '  ' }, 'find it');
  assert.equal(bare.length, 2);
  assert.match(bare[0].content, /^You are the "scout" sub-agent\. Work only/);
});

function tool(name: string, kind: 'read' | 'write'): Tool {
  return defineTool({
    name,
    description: `${name} tool`,
    kind,
    schema: z.object({}),
    run: async () => ({ content: `${name} ran` }),
  });
}

test('childRegistry keeps only the named tools, drops dispatch_agent, and reports the missing ones', () => {
  const parent = new ToolRegistry()
    .register(tool('echo', 'read'))
    .register(tool('write_file', 'write'))
    .register(createAgentTool({ listAgents: () => [] }));
  const missing: string[] = [];
  const narrow = childRegistry(parent, ['echo', 'echo', 'nope', 'dispatch_agent'], (name) => missing.push(name));
  assert.deepEqual(
    narrow.list().map((entry) => entry.name),
    ['echo']
  );
  assert.deepEqual(missing, ['nope']);
  assert.deepEqual(
    childRegistry(parent, '*')
      .list()
      .map((entry) => entry.name),
    ['echo', 'write_file']
  );
});

type Stream = NonNullable<HarnessDeps['stream']>;

/** A model that answers from a queue instead of the network. */
function scripter(): {
  calls: { opts: Parameters<Stream>[0]; tools: { name: string }[] | undefined }[];
  push(result: StreamChatResult): void;
  stream: Stream;
} {
  const queue: StreamChatResult[] = [];
  const calls: { opts: Parameters<Stream>[0]; tools: { name: string }[] | undefined }[] = [];
  const stream: Stream = async (opts, _apiKey, _token, handlers) => {
    calls.push({ opts, tools: opts.tools });
    const next = queue.shift();
    if (!next) {
      throw new Error('the scripted stream ran out of results');
    }
    if (next.text) {
      handlers?.onText?.(next.text);
    }
    if (next.usage.promptTokens !== undefined || next.usage.completionTokens !== undefined) {
      handlers?.onUsage?.(next.usage);
    }
    return next;
  };
  return { calls, push: (result) => queue.push(result), stream };
}

interface Parent {
  deps: HarnessDeps;
  events: HarnessEvent[];
  logs: string[];
}

function parentDeps(registry: ToolRegistry, stream: Stream): Parent {
  const events: HarnessEvent[] = [];
  const logs: string[] = [];
  const deps: HarnessDeps = {
    messageId: 'parent-1',
    sessionId: 'session-1',
    cwd: '/ws',
    settings: {
      baseUrl: 'https://example.test/v4',
      model: 'glm-parent',
      thinking: false,
      temperature: 0.2,
      maxTokens: 1024,
      timeoutMs: 5000,
      mode: 'agent',
    },
    registry,
    policy: { allowOutsideWorkspace: false, commandDenylist: [], commandAsklist: [], secretPatterns: [] },
    budget: { maxSteps: 25, contextTokens: 50_000, maxToolResultChars: 2_000 },
    apiKey: 'key',
    token: new FakeToken(),
    workspaceFolders: ['/ws'],
    trusted: true,
    ui: { ask: async () => undefined, confirm: async () => true, plan() {}, notify() {} },
    log: (message) => logs.push(message),
    hooks: { run: async () => ({ block: false }) },
    onEvent: (event) => events.push(event),
    stream,
  };
  return { deps, events, logs };
}

function fullRegistry(): ToolRegistry {
  return new ToolRegistry()
    .register(tool('echo', 'read'))
    .register(tool('write_file', 'write'))
    .register(createAgentTool({ listAgents: () => [] }));
}

test('the default engine runs the agent loop with the agent tools, model, thinking and events as progress', async () => {
  const script = scripter();
  script.push({
    text: 'The config is loaded in src/config.ts:12.',
    reasoning: '',
    toolCalls: [],
    usage: { promptTokens: 7, completionTokens: 3 },
    finishReason: 'stop',
  });
  const parent = parentDeps(fullRegistry(), script.stream);
  const narrow: AgentDefinition = {
    name: 'narrow',
    description: 'reads one thing',
    systemPrompt: 'Only read.',
    tools: ['echo', 'write_file'],
    model: 'glm-child',
    thinking: true,
    source: 'project',
  };
  const manager = createSubagentManager(parent.deps, new StaticAgentCatalog([narrow]));
  const seen = reports(manager);

  const result = await manager.dispatch({ agent: 'narrow', prompt: 'where is config loaded?', wait: true });

  assert.equal(result.report, 'The config is loaded in src/config.ts:12.');
  assert.equal(script.calls.length, 1);
  const call = script.calls[0];
  assert.equal(call.opts.model, 'glm-child');
  assert.equal(call.opts.thinking, true);
  assert.deepEqual(
    call.tools?.map((definition) => definition.name),
    ['echo', 'write_file']
  );
  assert.equal(call.opts.messages.length, 2);
  assert.equal(call.opts.messages[0].role, 'system');
  assert.match(call.opts.messages[0].content, /^Only read\.\n\nYou are the "narrow" sub-agent\./);
  assert.deepEqual(call.opts.messages[1], { role: 'user', content: 'where is config loaded?' });
  assert.equal(call.opts.baseUrl, 'https://example.test/v4');
  assert.equal(call.opts.temperature, 0.2);
  assert.equal(call.opts.maxTokens, 1024);

  assert.deepEqual(types(parent.events), [
    'subagentStart',
    'subagentProgress',
    'subagentProgress',
    'subagentProgress',
    'subagentProgress',
    'hook',
    'hook',
    'subagentEnd',
  ]);
  assert.deepEqual(
    parent.events
      .filter((event) => event.type === 'subagentProgress')
      .map((event) => (event.type === 'subagentProgress' ? [event.name, event.event.type] : [])),
    [
      ['narrow', 'assistantStart'],
      ['narrow', 'textDelta'],
      ['narrow', 'usage'],
      ['narrow', 'assistantEnd'],
    ]
  );
  assert.equal(seen.all.length, 1);
  assert.deepEqual(seen.all[0].usage, { promptTokens: 7, completionTokens: 3 });
  assert.equal(seen.all[0].steps.length, 1);
  assert.equal(seen.all[0].steps[0].text, 'The config is loaded in src/config.ts:12.');
});

test('a * agent gets every parent tool but dispatch_agent, inherits the model, and its step budget comes from its definition', async () => {
  const script = scripter();
  script.push({ text: '', reasoning: '', toolCalls: [{ id: 'c1', name: 'echo', arguments: '{}' }], usage: {}, finishReason: 'tool_calls' });
  const parent = parentDeps(fullRegistry(), script.stream);
  const star: AgentDefinition = { name: 'star', description: 'does it', systemPrompt: '', tools: '*', maxSteps: 1, source: 'project' };
  const manager = createSubagentManager(parent.deps, new StaticAgentCatalog([star]));

  const result = await manager.dispatch({ agent: 'star', prompt: 'go', wait: true });

  assert.deepEqual(
    script.calls[0].tools?.map((definition) => definition.name),
    ['echo', 'write_file']
  );
  assert.equal(script.calls[0].opts.model, 'glm-parent');
  assert.equal(script.calls[0].opts.thinking, false);
  assert.equal(script.calls.length, 1, 'the child stops after its own step budget');
  assert.equal(result.error, 'Stopped after 1 tool rounds.');
  assert.equal(result.report, NO_REPORT);
  assert.equal(result.cancelled, false);
});

test('childDeps takes the budget and settings from the parent, the overrides from the agent, and logs a missing tool', () => {
  const parent = parentDeps(new ToolRegistry().register(tool('echo', 'read')), scripter().stream);
  const args: SubagentRunArgs = {
    agent: { name: 'picky', description: 'd', systemPrompt: '', tools: ['echo', 'missing_tool'], source: 'builtin' },
    prompt: 'p',
    messageId: 'child-1',
    onEvent() {},
    token: new FakeToken(),
  };
  const deps = childDeps(parent.deps, args.agent, args);

  assert.deepEqual(deps.budget, { maxSteps: DEFAULT_CHILD_STEPS, contextTokens: 50_000, maxToolResultChars: 2_000 });
  assert.deepEqual(deps.settings, { ...parent.deps.settings, model: 'glm-parent', thinking: false });
  assert.equal(deps.messageId, 'child-1');
  assert.equal(deps.token, args.token);
  assert.equal(deps.sessionId, 'session-1');
  assert.equal(deps.cwd, '/ws');
  assert.equal(deps.hooks, parent.deps.hooks);
  assert.equal(deps.stream, parent.deps.stream);
  assert.equal(deps.apiKey, 'key');
  assert.deepEqual(deps.registry.list().map((entry) => entry.name), ['echo']);
  assert.match(parent.logs[0], /sub-agent picky: tool "missing_tool" is not registered/);
  deps.log('hello');
  assert.equal(parent.logs[1], '[sub-agent picky] hello');

  const limited = childDeps(parent.deps, { ...args.agent, maxSteps: 4, model: 'glm-child', thinking: true }, args);
  assert.equal(limited.budget.maxSteps, 4);
  assert.equal(limited.settings.model, 'glm-child');
  assert.equal(limited.settings.thinking, true);
});
