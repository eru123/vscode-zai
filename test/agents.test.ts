import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AgentDefinition } from '../src/harness/contract';
import {
  READ_ONLY_TOOLS,
  DirectoryAgentCatalog,
  StaticAgentCatalog,
  agentsFolder,
  builtinAgents,
  listAgentMarkdown,
  loadAgentFolder,
  mergeCatalogs,
  parseAgentMarkdown,
} from '../src/harness/agents';

const EXPLORER_FILE = `---
name: explorer
description: Reads the codebase and reports facts.
tools: read_file, grep, glob
model: glm-5.3
maxSteps: 12
thinking: true
---
Find things out fast and report file:line.
Never edit anything.
`;

function source(file: string, text: string) {
  return { path: file, read: async () => text };
}

function builtin(name: string): AgentDefinition {
  const agent = builtinAgents().find((candidate) => candidate.name === name);
  assert.ok(agent, `builtin agent ${name} exists`);
  return agent;
}

test('a frontmatter block becomes an agent definition with every field', () => {
  const agent = parseAgentMarkdown(EXPLORER_FILE);

  assert.ok(agent);
  assert.equal(agent.name, 'explorer');
  assert.equal(agent.description, 'Reads the codebase and reports facts.');
  assert.deepEqual(agent.tools, ['read_file', 'grep', 'glob']);
  assert.equal(agent.model, 'glm-5.3');
  assert.equal(agent.maxSteps, 12);
  assert.equal(agent.thinking, true);
  assert.equal(agent.source, 'project');
  assert.equal(agent.systemPrompt, 'Find things out fast and report file:line.\nNever edit anything.');
});

test('the defaults: every tool, the parent model, no step limit, no thinking choice, project source', () => {
  const agent = parseAgentMarkdown(`---
name: scout
description: Looks around.
---
Be quick.`);
  assert.ok(agent);
  assert.equal(agent.tools, '*');
  assert.equal(agent.model, undefined);
  assert.equal(agent.maxSteps, undefined);
  assert.equal(agent.thinking, undefined);
  assert.equal(agent.source, 'project');
  assert.equal(agent.systemPrompt, 'Be quick.');
  assert.equal(parseAgentMarkdown('---\nname: s\ndescription: d\n---\n', 'user')?.source, 'user');
});

test('the parser tolerates CRLF, a BOM, blank lines, quotes, comments and list-style tools', () => {
  const text =
    '\uFEFF\r\n\r\n---\r\n# the agent\r\nname: "reviewer"\r\ndescription: \'Reviews code.\'\r\n' +
    'tools:\r\n  - read_file\r\n  - "git_diff"\r\nthinking: yes\r\nmaxSteps: "5"\r\n---\r\nReview it.\r\n';
  const agent = parseAgentMarkdown(text);
  assert.ok(agent);
  assert.equal(agent.name, 'reviewer');
  assert.equal(agent.description, 'Reviews code.');
  assert.deepEqual(agent.tools, ['read_file', 'git_diff']);
  assert.equal(agent.thinking, true);
  assert.equal(agent.maxSteps, 5);
  assert.equal(agent.systemPrompt, 'Review it.');

  const bracketed = parseAgentMarkdown('---\nname: a\ndescription: d\ntools: [read_file, grep]\n---\n');
  assert.deepEqual(bracketed?.tools, ['read_file', 'grep']);
});

test('tools: * means every tool, and an empty tools line means the same', () => {
  assert.equal(parseAgentMarkdown('---\nname: a\ndescription: d\ntools: *\n---\n')?.tools, '*');
  assert.equal(parseAgentMarkdown('---\nname: a\ndescription: d\ntools:\n---\n')?.tools, '*');
});

test('a file without a frontmatter block, a name or a description is not an agent', () => {
  assert.equal(parseAgentMarkdown('# Just a readme\n\nNo frontmatter here.'), undefined);
  assert.equal(parseAgentMarkdown(''), undefined);
  assert.equal(parseAgentMarkdown('---\ndescription: no name\n---\n'), undefined);
  assert.equal(parseAgentMarkdown('---\nname: noname\n---\n'), undefined);
  assert.equal(parseAgentMarkdown('---\nname: noname\ndescription:   \n---\n'), undefined);
  assert.equal(parseAgentMarkdown('---\nname: has spaces\ndescription: d\n---\n'), undefined);
  assert.equal(parseAgentMarkdown('---\nname: ok\ndescription: never closed\n'), undefined);
  assert.equal(parseAgentMarkdown('text before\n---\nname: ok\ndescription: d\n---\n'), undefined);
});

test('a bad optional value is dropped, not fatal', () => {
  const agent = parseAgentMarkdown('---\nname: ok\ndescription: d\nmaxSteps: many\nthinking: maybe\nmodel: ""\n---\n');
  assert.ok(agent);
  assert.equal(agent.maxSteps, undefined);
  assert.equal(agent.thinking, undefined);
  assert.equal(agent.model, undefined);
  assert.equal('model' in agent, false);
  assert.equal(parseAgentMarkdown('---\nname: ok\ndescription: d\nmaxSteps: 0\n---\n')?.maxSteps, undefined);
  assert.equal(parseAgentMarkdown('---\nname: ok\ndescription: d\nthinking: false\n---\n')?.thinking, false);
});

test('StaticAgentCatalog lists what it was given and keeps the first of a repeated name', () => {
  const catalog = new StaticAgentCatalog([
    { name: 'a', description: 'first', systemPrompt: '', tools: '*', source: 'builtin' },
    { name: 'a', description: 'second', systemPrompt: '', tools: '*', source: 'project' },
    { name: 'b', description: 'other', systemPrompt: '', tools: [], source: 'user' },
  ]);
  assert.deepEqual(
    catalog.list().map((agent) => [agent.name, agent.description]),
    [
      ['a', 'first'],
      ['b', 'other'],
    ]
  );
  assert.equal(catalog.get('a')?.source, 'builtin');
  assert.equal(catalog.get('missing'), undefined);
});

test('DirectoryAgentCatalog reads its files once loaded, and is empty before', async () => {
  const logs: string[] = [];
  const catalog = new DirectoryAgentCatalog(
    [
      source('/ws/.zai/agents/explorer.md', EXPLORER_FILE),
      source('/ws/.zai/agents/broken.md', '# not an agent'),
      source('/ws/.zai/agents/explorer-copy.md', '---\nname: explorer\ndescription: a duplicate\n---\n'),
      { path: '/ws/.zai/agents/gone.md', read: async () => Promise.reject(new Error('ENOENT')) },
    ],
    {
      source: 'user',
      extra: [{ name: 'extra', description: 'injected', systemPrompt: '', tools: '*', source: 'user' }],
      log: (message) => logs.push(message),
    }
  );
  assert.deepEqual(catalog.list(), []);
  assert.equal(catalog.get('explorer'), undefined);

  await catalog.load();

  assert.deepEqual(
    catalog.list().map((agent) => agent.name),
    ['explorer', 'extra']
  );
  assert.equal(catalog.get('explorer')?.description, 'Reads the codebase and reports facts.');
  assert.equal(catalog.get('explorer')?.source, 'user');
  assert.equal(catalog.get('missing'), undefined);
  assert.equal(logs.length, 3);
  assert.match(logs[0], /broken\.md is not an agent definition/);
  assert.match(logs[1], /explorer-copy\.md repeats the agent "explorer"/);
  assert.match(logs[2], /gone\.md could not be read: ENOENT/);
});

test('a file wins over an injected definition of the same name', async () => {
  const catalog = await new DirectoryAgentCatalog([source('a.md', '---\nname: a\ndescription: from file\n---\n')], {
    extra: [{ name: 'a', description: 'injected', systemPrompt: '', tools: '*', source: 'user' }],
  }).load();
  assert.equal(catalog.get('a')?.description, 'from file');
  assert.equal(catalog.list().length, 1);
});

test('loadAgentFolder reads <folder>/.zai/agents/*.md through the injected readers', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'zai-agents-'));
  try {
    await mkdir(path.join(dir, '.zai', 'agents'), { recursive: true });
    await mkdir(path.join(dir, '.zai', 'agents', 'nested'), { recursive: true });
    await writeFile(path.join(dir, '.zai', 'agents', 'b-second.md'), '---\nname: second\ndescription: two\n---\n');
    await writeFile(path.join(dir, '.zai', 'agents', 'a-first.md'), '---\nname: first\ndescription: one\n---\n');
    await writeFile(path.join(dir, '.zai', 'agents', 'notes.txt'), 'not an agent');
    await writeFile(path.join(dir, '.zai', 'agents', 'nested', 'deep.md'), '---\nname: deep\ndescription: ignored\n---\n');

    assert.equal(agentsFolder(dir), path.join(dir, '.zai', 'agents'));
    assert.deepEqual(
      (await listAgentMarkdown(path.join(dir, '.zai', 'agents'))).map((file) => path.basename(file)),
      ['a-first.md', 'b-second.md']
    );
    assert.deepEqual(await listAgentMarkdown(path.join(dir, 'missing')), []);

    const catalog = await loadAgentFolder(dir, async (file) => {
      const text = await readFile(file, 'utf8');
      return `${text}\nLoaded through the injected reader.`;
    });
    assert.deepEqual(
      catalog.list().map((agent) => [agent.name, agent.systemPrompt]),
      [
        ['first', 'Loaded through the injected reader.'],
        ['second', 'Loaded through the injected reader.'],
      ]
    );

    const injected = await loadAgentFolder(dir, async () => '---\nname: listed\ndescription: from listFiles\n---\n', {
      listFiles: async (folder) => [path.join(folder, 'listed.md')],
      extra: builtinAgents(),
      log: () => assert.fail('a valid file is not logged'),
    });
    assert.equal(injected.get('listed')?.description, 'from listFiles');
    assert.equal(injected.get('explorer')?.source, 'builtin');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('loadAgentFolder with the default readers reads a real folder, and an empty one is empty', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'zai-agents-'));
  try {
    const empty = await loadAgentFolder(dir);
    assert.deepEqual(empty.list(), []);

    await mkdir(agentsFolder(dir), { recursive: true });
    await writeFile(path.join(agentsFolder(dir), 'scout.md'), '---\nname: scout\ndescription: quick\n---\nGo.');
    const catalog = await loadAgentFolder(dir);
    assert.equal(catalog.get('scout')?.systemPrompt, 'Go.');
    assert.equal(catalog.get('scout')?.source, 'project');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('mergeCatalogs keeps the first definition of a name and never lets a later one shadow it', () => {
  const project = new StaticAgentCatalog([
    { name: 'explorer', description: 'project explorer', systemPrompt: '', tools: [], source: 'project' },
    { name: 'scout', description: 'project scout', systemPrompt: '', tools: [], source: 'project' },
  ]);
  const user = new StaticAgentCatalog([
    { name: 'explorer', description: 'user explorer', systemPrompt: '', tools: [], source: 'user' },
    { name: 'mine', description: 'user mine', systemPrompt: '', tools: [], source: 'user' },
  ]);
  const merged = mergeCatalogs(project, user, new StaticAgentCatalog(builtinAgents()));

  assert.deepEqual(
    merged.list().map((agent) => [agent.name, agent.description]),
    [
      ['explorer', 'project explorer'],
      ['scout', 'project scout'],
      ['mine', 'user mine'],
      ['planner', builtin('planner').description],
      ['reviewer', builtin('reviewer').description],
      ['fixer', builtin('fixer').description],
    ]
  );
  assert.equal(merged.get('explorer')?.source, 'project');
  assert.equal(merged.get('planner')?.source, 'builtin');
  assert.equal(merged.get('missing'), undefined);
  assert.deepEqual(mergeCatalogs().list(), []);
  assert.deepEqual(mergeCatalogs(project).get('explorer')?.description, 'project explorer');
});

test('the builtin agents are valid, read-only where they must be, and say what they are', () => {
  const agents = builtinAgents();
  assert.deepEqual(
    agents.map((agent) => agent.name),
    ['explorer', 'planner', 'reviewer', 'fixer']
  );
  for (const agent of agents) {
    assert.match(agent.name, /^[a-zA-Z0-9_-]{1,64}$/);
    assert.ok(agent.description.length > 0);
    assert.ok(agent.systemPrompt.length > 0);
    assert.equal(agent.source, 'builtin');
  }
  assert.deepEqual(builtin('explorer').tools, [...READ_ONLY_TOOLS]);
  assert.deepEqual(builtin('reviewer').tools, [...READ_ONLY_TOOLS]);
  assert.deepEqual(builtin('planner').tools, ['todo', ...READ_ONLY_TOOLS]);
  assert.equal(builtin('fixer').tools, '*');
  for (const name of ['explorer', 'planner', 'reviewer']) {
    const tools = builtin(name).tools;
    assert.ok(tools !== '*');
    for (const tool of tools) {
      assert.ok(!['write_file', 'edit_file', 'run_command', 'run_task', 'git_commit'].includes(tool), `${name} has ${tool}`);
    }
  }
  assert.equal(builtin('explorer').description, 'Searches and reads the codebase and answers questions about it; makes no changes');
  assert.equal(
    builtin('explorer').systemPrompt,
    'You are the explorer sub-agent. Find things out fast and report facts with file:line references. Never edit anything.'
  );
  assert.equal(builtin('planner').description, 'Breaks a task into an ordered plan with risks and missing information');
  assert.equal(builtin('reviewer').description, 'Reviews code or a diff for bugs, risks and missing tests; cites file:line');
  assert.equal(builtin('fixer').description, 'Applies a focused fix and runs the relevant checks');
  assert.equal(
    builtin('fixer').systemPrompt,
    'You are the fixer sub-agent. Make the smallest correct change and verify it by running a command when possible.'
  );
  // Every call builds fresh arrays, so a caller cannot mutate the shared list.
  assert.notEqual(builtin('explorer').tools, builtin('reviewer').tools);
});
