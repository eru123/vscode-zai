import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ToolContext } from '../src/agent/tools';
import { toDefinition } from '../src/agent/tools';
import type { PlanItem } from '../src/chat/types';
import {
  createChangeTools,
  createInteractTools,
  toPlanItems,
  todoItemSchema,
} from '../src/tools/interact';

function context(): ToolContext {
  return {
    workspaceFolders: ['/ws'],
    trusted: true,
    policy: { allowOutsideWorkspace: false, commandDenylist: [], commandAsklist: [], secretPatterns: [] },
    token: { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) },
    log() {},
    ui: { ask: async () => undefined, confirm: async () => true, plan() {}, notify() {} },
  };
}

function interactTool(name: 'todo' | 'ask_user') {
  const found = createInteractTools().find((tool) => tool.name === name);
  assert.ok(found, `tool ${name} exists`);
  return found;
}

test('todo maps every status to a plan item', () => {
  assert.deepEqual(
    toPlanItems([
      { content: 'Read the code', status: 'completed' },
      { content: 'Edit the code', status: 'in_progress' },
      { content: 'Run the tests', status: 'pending' },
    ]),
    [
      { text: 'Read the code', status: 'done' },
      { text: 'Edit the code', status: 'in_progress' },
      { text: 'Run the tests', status: 'pending' },
    ] satisfies PlanItem[]
  );
});

test('the todo schema accepts the three statuses and refuses others', () => {
  assert.equal(todoItemSchema.safeParse({ content: 'x', status: 'completed' }).success, true);
  assert.equal(todoItemSchema.safeParse({ content: 'x', status: 'done' }).success, false);
  assert.equal(todoItemSchema.safeParse({ content: 'x' }).success, false);
});

test('todo replaces the plan shown in the chat', async () => {
  const plans: PlanItem[][] = [];
  const ctx = context();
  ctx.ui.plan = (items) => plans.push([...items]);
  const todo = interactTool('todo');

  const first = await todo.run({ items: [{ content: 'One', status: 'in_progress' }] }, ctx);
  const second = await todo.run(
    {
      items: [
        { content: 'One', status: 'completed' },
        { content: 'Two', status: 'pending' },
      ],
    },
    ctx
  );

  assert.equal(first.content, 'Plan updated.');
  assert.equal(second.details?.items, 2);
  assert.deepEqual(
    plans.map((plan) => plan.map((item) => item.status)),
    [['in_progress'], ['done', 'pending']]
  );
});

test('ask_user returns what the user answered', async () => {
  const asked: [string, readonly string[] | undefined][] = [];
  const ctx = context();
  ctx.ui.ask = async (question, options) => {
    asked.push([question, options]);
    return 'pnpm';
  };
  const result = await interactTool('ask_user').run(
    { question: 'Which package manager?', options: ['npm', 'pnpm'] },
    ctx
  );
  assert.deepEqual(asked, [['Which package manager?', ['npm', 'pnpm']]]);
  assert.equal(result.content, 'pnpm');
  assert.deepEqual(result.details, { answer: 'pnpm' });
});

test('ask_user reports a dismissed question', async () => {
  const ctx = context();
  const result = await interactTool('ask_user').run({ question: 'Continue?' }, ctx);
  assert.equal(result.content, 'The user dismissed the question.');
  assert.deepEqual(result.details, { dismissed: true });
});

test('the interaction tools are read-only', () => {
  assert.deepEqual(
    createInteractTools().map((tool) => [tool.name, tool.kind]),
    [
      ['todo', 'read'],
      ['ask_user', 'read'],
    ]
  );
});

test('createChangeTools builds every tool in plain Node, without loading vscode', () => {
  const tools = createChangeTools();
  assert.deepEqual(
    tools.map((tool) => [tool.name, tool.kind]),
    [
      ['write_file', 'write'],
      ['edit_file', 'write'],
      ['run_command', 'execute'],
      ['run_task', 'execute'],
      ['git_commit', 'write'],
      ['todo', 'read'],
      ['ask_user', 'read'],
    ]
  );
  for (const tool of tools) {
    const definition = toDefinition(tool);
    assert.equal(definition.name, tool.name);
    assert.equal(definition.parameters.type, 'object');
  }
});
