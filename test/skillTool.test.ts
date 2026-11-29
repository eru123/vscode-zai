import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { SkillSource, ToolContext } from '../src/agent/tools';
import { toDefinition } from '../src/agent/tools';
import { createSkillTool } from '../src/tools/skill';

function context(skills?: SkillSource): ToolContext {
  return {
    workspaceFolders: ['/ws'],
    trusted: true,
    policy: { allowOutsideWorkspace: false, commandDenylist: [], commandAsklist: [], secretPatterns: [] },
    token: { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) },
    log() {},
    ui: { ask: async () => undefined, confirm: async () => true, plan() {}, notify() {} },
    ...(skills ? { skills } : {}),
  };
}

/** A SkillSource over a name -> body map, remembering what was asked of it. */
class FakeSkills implements SkillSource {
  readonly loads: string[] = [];
  private readonly loadedOrder: string[] = [];

  constructor(readonly bodies: Record<string, string>) {}

  list(): { name: string; description: string }[] {
    return Object.keys(this.bodies).map((name) => ({ name, description: `${name} skill` }));
  }

  async load(name: string): Promise<{ name: string; body: string } | undefined> {
    this.loads.push(name);
    const body = this.bodies[name];
    if (body === undefined) {
      return undefined;
    }
    if (!this.loadedOrder.includes(name)) {
      this.loadedOrder.push(name);
    }
    return { name, body };
  }

  loaded(): string[] {
    return [...this.loadedOrder];
  }
}

test('load_skill is a read tool with a name argument', () => {
  const tool = createSkillTool();
  assert.equal(tool.name, 'load_skill');
  assert.equal(tool.kind, 'read');
  assert.match(tool.description, /packaged workflows/);
  assert.match(tool.description, /Load one before relying on it/);

  const definition = toDefinition(tool);
  assert.deepEqual(definition.parameters.required, ['name']);
  assert.equal(tool.schema.safeParse({}).success, false);
  assert.equal(tool.schema.safeParse({ name: 'deploy' }).success, true);
});

test('without a skill source the tool says skills are not available', async () => {
  const result = await createSkillTool().run({ name: 'deploy' }, context());
  assert.equal(result.content, 'Skills are not available.');
  assert.equal(result.details?.error, 'Skills are not available.');
});

test('an unknown skill is an error that lists what is available', async () => {
  const skills = new FakeSkills({ alpha: 'A body', beta: 'B body' });
  const result = await createSkillTool().run({ name: 'nope' }, context(skills));

  assert.ok(result.content.startsWith('No skill named "nope".'), result.content);
  assert.match(result.content, /alpha/);
  assert.match(result.content, /beta/);
  assert.equal(result.details?.error, result.content);
  assert.deepEqual(result.details?.available, ['alpha', 'beta']);
  assert.deepEqual(skills.loads, ['nope']);
});

test('the available-names list in an error is capped at 300 characters', async () => {
  const bodies: Record<string, string> = {};
  for (let i = 0; i < 100; i += 1) {
    bodies[`skill-${String(i).padStart(3, '0')}-${'x'.repeat(50)}`] = 'body';
  }
  const result = await createSkillTool().run({ name: 'nope' }, context(new FakeSkills(bodies)));

  const available = String(result.content).slice(String(result.content).indexOf('Available skills:'));
  // truncateMiddle keeps 300 characters of names plus its own "[N characters truncated]" marker.
  assert.ok(available.length <= 300 + 60, `available list is ${available.length} chars`);
  assert.match(result.content ?? '', /characters truncated/);
  assert.ok((result.details?.available as string[]).length === 100, 'details keep the full list');
});

test('loading a skill returns its body and the loaded list', async () => {
  const skills = new FakeSkills({ alpha: '# Alpha\n\n1. Do this', beta: 'B body' });
  const tool = createSkillTool();
  const ctx = context(skills);

  const first = await tool.run({ name: 'alpha' }, ctx);
  assert.equal(first.content, '# Alpha\n\n1. Do this');
  assert.deepEqual(first.details, { name: 'alpha', loaded: ['alpha'] });

  const second = await tool.run({ name: 'alpha' }, ctx);
  assert.deepEqual(second.details, { name: 'alpha', loaded: ['alpha'] }, 'still loaded once');

  const other = await tool.run({ name: 'beta' }, ctx);
  assert.equal(other.content, 'B body');
  assert.deepEqual(other.details, { name: 'beta', loaded: ['alpha', 'beta'] });
});

test('a long skill body keeps its head and tail, capped at 20_000 characters', async () => {
  const head = 'H'.repeat(15_000);
  const tail = 'T'.repeat(15_000);
  const result = await createSkillTool().run(
    { name: 'big' },
    context(new FakeSkills({ big: `${head}${tail}` }))
  );

  const content = result.content ?? '';
  assert.ok(content.length <= 20_100, `content is ${content.length} chars`);
  assert.match(content, /characters truncated/);
  assert.ok(content.startsWith('HHHH'));
  assert.ok(content.endsWith('TTTT'));
});
