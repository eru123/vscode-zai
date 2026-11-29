import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { SubagentDispatcher, ToolContext } from '../src/agent/tools';
import { ToolRegistry, toDefinition } from '../src/agent/tools';
import { AGENT_LIST_CHARS, AGENT_TOOL_DESCRIPTION, createAgentTool, describeAgents } from '../src/tools/agent';

function context(subagents?: SubagentDispatcher): ToolContext {
  return {
    workspaceFolders: ['/ws'],
    trusted: true,
    policy: { allowOutsideWorkspace: false, commandDenylist: [], commandAsklist: [], secretPatterns: [] },
    token: { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) },
    log() {},
    ui: { ask: async () => undefined, confirm: async () => true, plan() {}, notify() {} },
    subagents,
  };
}

const agents = [
  { name: 'explorer', description: 'Searches and reads the codebase' },
  { name: 'planner', description: 'Breaks a task into a plan' },
];

function tool(listAgents: () => { name: string; description: string }[] = () => agents) {
  return createAgentTool({ listAgents });
}

interface Parameter {
  type?: string;
  description?: string;
  default?: unknown;
}

function parameters(agentTool: ReturnType<typeof createAgentTool>): Record<string, Parameter> {
  const definition = toDefinition(agentTool);
  return definition.parameters.properties as Record<string, Parameter>;
}

interface Sent {
  agent: string;
  prompt: string;
  wait: boolean;
}

type Answer = Awaited<ReturnType<SubagentDispatcher['dispatch']>> & { cancelled?: boolean; error?: string };

/** A dispatcher that records what it was asked and answers from `answer`. */
function dispatcher(answer: (request: Sent) => Promise<Answer>): { dispatcher: SubagentDispatcher; sent: Sent[] } {
  const sent: Sent[] = [];
  return {
    sent,
    dispatcher: {
      dispatch: async (request) => {
        sent.push(request);
        return answer(request);
      },
      listAgents: () => agents,
    },
  };
}

test('the tool is the read-only dispatch_agent, and its schema names the agents', () => {
  const agentTool = tool();
  assert.equal(agentTool.name, 'dispatch_agent');
  assert.equal(agentTool.kind, 'read');
  assert.equal(agentTool.description, AGENT_TOOL_DESCRIPTION);

  const props = parameters(agentTool);
  assert.equal(props.agent.type, 'string');
  assert.equal(props.agent.description, 'The sub-agent to run, by name. Available: explorer: Searches and reads the codebase; planner: Breaks a task into a plan');
  assert.equal(props.prompt.type, 'string');
  assert.equal(props.wait.type, 'boolean');
  assert.equal(props.wait.default, false);
  assert.deepEqual(toDefinition(agentTool).parameters.required, ['agent', 'prompt']);
  assert.equal(new ToolRegistry().register(agentTool).get('dispatch_agent'), agentTool);
});

test('the agent list in the schema is capped at 400 characters', () => {
  const many = Array.from({ length: 40 }, (_, at) => ({ name: `agent-${at}`, description: 'x'.repeat(30) }));
  const description = parameters(tool(() => many)).agent.description ?? '';
  const listed = description.slice(description.indexOf('Available: ') + 'Available: '.length);
  assert.equal(listed.length, AGENT_LIST_CHARS);
  assert.ok(listed.startsWith('agent-0: xxxxxxxx'));
  assert.ok(listed.endsWith('...'));

  assert.equal(describeAgents([]), 'none are configured');
  assert.equal(describeAgents(agents), 'explorer: Searches and reads the codebase; planner: Breaks a task into a plan');
  assert.equal(describeAgents([{ name: 'a', description: 'd' }], 3), '...');
  assert.match(parameters(tool(() => [])).agent.description ?? '', /Available: none are configured$/);
});

test('the agent list is read when the tool is created, so a fresh tool each turn sees the current catalog', () => {
  const live = [...agents];
  const earlier = createAgentTool({ listAgents: () => live.map((entry) => ({ ...entry })) });
  live.push({ name: 'newcomer', description: 'just added' });

  assert.doesNotMatch(parameters(earlier).agent.description ?? '', /newcomer/);
  assert.match(parameters(createAgentTool({ listAgents: () => live })).agent.description ?? '', /Available: .*newcomer: just added$/);
});

test('wait: true returns the report and the child ids', async () => {
  const { dispatcher: fake, sent } = dispatcher(async () => ({
    agentId: 'a-1',
    name: 'explorer',
    report: 'Found it at src/a.ts:3.',
    started: true,
    cancelled: false,
  }));

  const result = await tool().run({ agent: 'explorer', prompt: 'find a', wait: true }, context(fake));

  assert.deepEqual(sent, [{ agent: 'explorer', prompt: 'find a', wait: true }]);
  assert.equal(result.content, 'Found it at src/a.ts:3.');
  assert.deepEqual(result.details, { agentId: 'a-1', name: 'explorer', cancelled: false });
});

test('wait: true marks a cancelled child and an error in the content and the details', async () => {
  const { dispatcher: fake } = dispatcher(async () => ({
    agentId: 'a-2',
    name: 'explorer',
    report: 'Partial.',
    started: true,
    cancelled: true,
    error: 'Stopped after 10 tool rounds.',
  }));

  const result = await tool().run({ agent: 'explorer', prompt: 'p', wait: true }, context(fake));

  assert.equal(result.content, 'Partial.\n[sub-agent error: Stopped after 10 tool rounds.]\n[agent cancelled]');
  assert.deepEqual(result.details, {
    agentId: 'a-2',
    name: 'explorer',
    cancelled: true,
    error: 'Stopped after 10 tool rounds.',
  });
});

test('a dispatcher that does not say whether the child was cancelled still gets a plain report', async () => {
  const { dispatcher: fake } = dispatcher(async () => ({ agentId: 'a-4', name: 'planner', report: 'The plan.', started: true }));

  const result = await tool().run({ agent: 'planner', prompt: 'p', wait: true }, context(fake));

  assert.equal(result.content, 'The plan.');
  assert.deepEqual(result.details, { agentId: 'a-4', name: 'planner', cancelled: false });
});

test('wait: false starts the child and says its report comes later; wait defaults to false', async () => {
  const { dispatcher: fake, sent } = dispatcher(async () => ({ agentId: 'a-3', name: 'planner', started: true }));
  const agentTool = tool();

  const explicit = await agentTool.run({ agent: 'planner', prompt: 'plan it', wait: false }, context(fake));
  assert.deepEqual(sent, [{ agent: 'planner', prompt: 'plan it', wait: false }]);
  assert.equal(explicit.content, 'Started sub-agent "planner". Its report arrives as a new message when it finishes.');
  assert.deepEqual(explicit.details, { agentId: 'a-3', name: 'planner' });

  const parsed = agentTool.schema.parse({ agent: 'planner', prompt: 'plan it' }) as Sent;
  assert.equal(parsed.wait, false);
  await agentTool.run(parsed, context(fake));
  assert.deepEqual(sent, [
    { agent: 'planner', prompt: 'plan it', wait: false },
    { agent: 'planner', prompt: 'plan it', wait: false },
  ]);
});

test('without a dispatcher the tool throws that sub-agents are not available', async () => {
  await assert.rejects(tool().run({ agent: 'explorer', prompt: 'p', wait: false }, context()), /Sub-agents are not available\./);
  await assert.rejects(tool().run({ agent: 'explorer', prompt: 'p', wait: true }, context(undefined)), /Sub-agents are not available\./);
});

test('an error from the dispatcher propagates, so the loop records the call as an error', async () => {
  const { dispatcher: fake } = dispatcher(async () => {
    throw new Error('No agent named "ghost". Available: explorer, planner');
  });

  await assert.rejects(
    tool().run({ agent: 'ghost', prompt: 'p', wait: false }, context(fake)),
    /No agent named "ghost"\. Available: explorer, planner/
  );
});
