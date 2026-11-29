import { test } from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { defineTool, ToolRegistry } from '../src/agent/tools';
import type { TurnEvent } from '../src/agent/turn';
import type { StreamChatResult } from '../src/core/glmClient';
import type { HarnessDeps, HarnessEvent, HookDecision, HookEvent, HookInput } from '../src/harness/contract';
import { LoopHarnessRuntime, stepsToChatMessages } from '../src/harness/runtime';

type Script = (
  messages: readonly { role: string; content: string }[],
  handlers: { onText?(d: string): void; onReasoning?(d: string): void; onUsage?(u: StreamChatResult['usage']): void }
) => StreamChatResult;

/** A model that answers from a script and drives the handlers the real client would. */
function scripted(steps: Script[]) {
  let call = 0;
  return async (
    opts: { messages: { role: string; content: string }[] },
    _key: string,
    _token: unknown,
    handlers: Parameters<Script>[1] = {}
  ) => {
    const result = steps[call++]!(opts.messages, handlers);
    if (result.text) handlers.onText?.(result.text);
    if (result.reasoning) handlers.onReasoning?.(result.reasoning);
    if (result.usage) handlers.onUsage?.(result.usage);
    return result;
  };
}

function hookRunner(decisions: Partial<Record<HookEvent, HookDecision | ((input: HookInput) => HookDecision)>>) {
  const seen: HookInput[] = [];
  return {
    seen,
    run: async (event: HookEvent, input: HookInput): Promise<HookDecision> => {
      seen.push(input);
      const decision = decisions[event];
      return typeof decision === 'function' ? decision(input) : (decision ?? { block: false });
    },
  };
}

function deps(overrides: Partial<HarnessDeps> & { events?: HarnessEvent[] } = {}): HarnessDeps {
  const events = overrides.events ?? [];
  return {
    messageId: 'm1',
    sessionId: 's1',
    cwd: '/ws',
    settings: {
      baseUrl: 'https://x',
      model: 'flash',
      thinking: false,
      temperature: 0.2,
      maxTokens: 100,
      timeoutMs: 1000,
      mode: 'agent',
    },
    registry: new ToolRegistry(),
    policy: { allowOutsideWorkspace: false, commandDenylist: [], commandAsklist: [], secretPatterns: [] },
    budget: { maxSteps: 5, contextTokens: 100000, maxToolResultChars: 2000 },
    apiKey: 'k',
    token: { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) },
    workspaceFolders: ['/ws'],
    trusted: true,
    ui: { ask: async () => undefined, confirm: async () => true, plan() {}, notify() {} },
    log() {},
    hooks: hookRunner({}),
    onEvent: (event) => events.push(event),
    ...overrides,
  };
}

function hookEvents(events: HarnessEvent[]) {
  return events.filter((e) => e.type === 'hook');
}

test('with no hook decisions the turn is the loop\'s own events plus hook bookkeeping', async () => {
  const events: HarnessEvent[] = [];
  const runtime = new LoopHarnessRuntime();
  const outcome = await runtime.run(
    [{ role: 'user', content: 'hi' }],
    deps({ events, stream: scripted([() => ({ text: 'hello', reasoning: '', toolCalls: [], usage: { promptTokens: 3, completionTokens: 2 } })]) })
  );
  assert.equal(outcome.text, 'hello');
  assert.deepEqual(outcome.usage, { promptTokens: 3, completionTokens: 2 });
  assert.deepEqual(
    events.filter((e) => e.type !== 'hook').map((e) => e.type),
    ['assistantStart', 'textDelta', 'usage', 'assistantEnd']
  );
  assert.deepEqual(
    hookEvents(events).map((e) => e.type === 'hook' && `${e.event}:${e.status}`),
    ['UserPromptSubmit:running', 'UserPromptSubmit:allowed', 'Stop:running', 'Stop:allowed']
  );
});

test('UserPromptSubmit context is appended to the last user message and reported', async () => {
  let seenMessages: { role: string; content: string }[] = [];
  const d = deps({ stream: async (opts) => { seenMessages = opts.messages; return { text: 'ok', reasoning: '', toolCalls: [], usage: {} }; } });
  d.hooks = hookRunner({ UserPromptSubmit: { block: false, context: 'remember the lint config' } });
  const outcome = await new LoopHarnessRuntime().run([{ role: 'user', content: 'fix it' }], d);
  assert.equal(outcome.addedContext, 'remember the lint config');
  assert.match(seenMessages[0]!.content, /fix it\n\n\[context\]\nremember the lint config/);
});

test('a UserPromptSubmit block stops the turn before any model call', async () => {
  let calls = 0;
  const d = deps({ stream: async () => { calls += 1; return { text: '', reasoning: '', toolCalls: [], usage: {} }; } });
  d.hooks = hookRunner({ UserPromptSubmit: { block: true, reason: 'not on Fridays' } });
  const outcome = await new LoopHarnessRuntime().run([{ role: 'user', content: 'deploy' }], d);
  assert.equal(calls, 0);
  assert.match(outcome.error ?? '', /Blocked by a hook: not on Fridays/);
});

test('PreToolUse block turns the tool call into an error result the model sees', async () => {
  let ran = 0;
  const registry = new ToolRegistry().register(
    defineTool({
      name: 'touch',
      description: 'touch',
      kind: 'write',
      schema: z.object({}),
      run: async () => { ran += 1; return { content: 'touched' }; },
    })
  );
  const seen: string[] = [];
  const d = deps({
    registry,
    hooks: hookRunner({ PreToolUse: { block: true, reason: 'touch is frozen' } }),
    stream: scripted([
      () => ({ text: '', reasoning: '', toolCalls: [{ id: 'c1', name: 'touch', arguments: '{}' }], usage: {} }),
      (messages) => { seen.push(messages.map((m) => m.content).join('|')); return { text: 'could not touch', reasoning: '', toolCalls: [], usage: {} }; },
    ]),
  });
  const outcome = await new LoopHarnessRuntime().run([{ role: 'user', content: 'go' }], d);
  assert.equal(ran, 0);
  assert.match(seen[0] ?? '', /Blocked by a hook: touch is frozen/);
  assert.equal(outcome.toolCalls[0]?.status, 'error');
});

test('PreToolUse may rewrite the input, but only into something the schema accepts', async () => {
  const received: unknown[] = [];
  const registry = new ToolRegistry().register(
    defineTool({
      name: 'read',
      description: 'read',
      kind: 'read',
      schema: z.object({ path: z.string() }),
      run: async (args) => { received.push(args); return { content: 'x' }; },
    })
  );
  const d = deps({
    registry,
    hooks: hookRunner({ PreToolUse: { block: false, updatedInput: { path: 'src/other.ts' } } }),
    stream: scripted([
      () => ({ text: '', reasoning: '', toolCalls: [{ id: 'c1', name: 'read', arguments: '{"path":"src/a.ts"}' }], usage: {} }),
      () => ({ text: 'done', reasoning: '', toolCalls: [], usage: {} }),
    ]),
  });
  await new LoopHarnessRuntime().run([{ role: 'user', content: 'go' }], d);
  assert.deepEqual(received, [{ path: 'src/other.ts' }]);
});

test('PostToolUse context is appended to the tool result the model sees', async () => {
  const registry = new ToolRegistry().register(
    defineTool({ name: 'read', description: 'read', kind: 'read', schema: z.object({}), run: async () => ({ content: 'raw' }) })
  );
  let toolMessage = '';
  const d = deps({
    registry,
    hooks: hookRunner({ PostToolUse: { block: false, context: 'lint says line 3 is unused' } }),
    stream: scripted([
      () => ({ text: '', reasoning: '', toolCalls: [{ id: 'c1', name: 'read', arguments: '{}' }], usage: {} }),
      (messages) => { toolMessage = messages.find((m) => m.role === 'tool')!.content; return { text: 'ok', reasoning: '', toolCalls: [], usage: {} }; },
    ]),
  });
  await new LoopHarnessRuntime().run([{ role: 'user', content: 'go' }], d);
  assert.equal(toolMessage, 'raw\n\n[hook] lint says line 3 is unused');
});

test('a Stop hook can send the agent back to work, bounded, with steps and usage concatenated', async () => {
  let stops = 0;
  const d = deps({
    hooks: hookRunner({ Stop: () => ({ block: false, continue: ++stops === 1, reason: 'tests not run' }) }),
    stream: scripted([
      () => ({ text: 'first', reasoning: '', toolCalls: [], usage: { promptTokens: 10, completionTokens: 1 } }),
      () => ({ text: 'second', reasoning: '', toolCalls: [], usage: { promptTokens: 20, completionTokens: 2 } }),
    ]),
  });
  const events: HarnessEvent[] = [];
  d.onEvent = (event) => events.push(event);
  const outcome = await new LoopHarnessRuntime().run([{ role: 'user', content: 'go' }], d);
  assert.equal(outcome.text, 'second');
  assert.equal(outcome.steps.length, 2);
  assert.deepEqual(outcome.usage, { promptTokens: 30, completionTokens: 3 });
  assert.ok(hookEvents(events).some((e) => e.type === 'hook' && e.event === 'Stop' && e.detail === 'continue'));
});

test('a hook that throws is reported as failed and the turn goes on', async () => {
  const events: HarnessEvent[] = [];
  const d = deps({ events, stream: scripted([() => ({ text: 'fine', reasoning: '', toolCalls: [], usage: {} })]) });
  d.hooks = {
    run: async () => { throw new Error('hook exploded'); },
  };
  const outcome = await new LoopHarnessRuntime().run([{ role: 'user', content: 'go' }], d);
  assert.equal(outcome.text, 'fine');
  assert.ok(hookEvents(events).some((e) => e.type === 'hook' && e.status === 'failed'));
});

test('stepsToChatMessages replays tool rounds the way the protocol expects', () => {
  const messages = stepsToChatMessages([
    {
      text: '',
      toolCalls: [
        { id: 'c1', name: 'read', args: '{}', status: 'error', result: 'nope' },
        { id: 'c2', name: 'grep', args: '{}', status: 'done', result: 'hit' },
      ],
    },
    { text: 'answer', toolCalls: [] },
  ]);
  assert.deepEqual(messages.map((m) => m.role), ['assistant', 'tool', 'tool', 'assistant']);
  assert.deepEqual(
    (messages[0] as { tool_calls?: unknown }).tool_calls,
    [
      { id: 'c1', name: 'read', arguments: '{}' },
      { id: 'c2', name: 'grep', arguments: '{}' },
    ]
  );
  assert.equal(messages[1]!.content, 'Error: nope');
  assert.equal(messages[2]!.content, 'hit');
});

test('the turn events the UI needs survive the wrapper unchanged', async () => {
  const events: TurnEvent[] = [];
  const d = deps({
    stream: scripted([() => ({ text: 'x', reasoning: 'think', toolCalls: [], usage: { promptTokens: 1, completionTokens: 1 } })]),
  });
  d.onEvent = (event) => { if (event.type === 'hook') return; events.push(event as TurnEvent); };
  await new LoopHarnessRuntime().run([{ role: 'user', content: 'go' }], d);
  assert.ok(events.some((e) => e.type === 'reasoningDelta' && e.delta === 'think'));
});
