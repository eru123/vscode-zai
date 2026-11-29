import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSystemPrompt } from '../src/chat/prompt';
import { formatWorkspaceSection, renderTree, type WorkspaceFacts } from '../src/chat/workspaceMap';

const facts: WorkspaceFacts = {
  folders: [{ name: 'demo', path: '/work/demo' }],
  stack: ['TypeScript', 'React', 'Vite', 'vitest'],
  tree: 'src/\n  app.tsx\npackage.json',
  readme: '# Demo\n\nA demo app.',
  instructions: [{ path: '/work/demo/AGENTS.md', text: 'Use pnpm, never npm.' }],
};

const input = {
  facts,
  editor: {
    openFiles: [{ path: 'src/app.tsx', languageId: 'typescriptreact' }],
    active: {
      path: 'src/app.tsx',
      languageId: 'typescriptreact',
      selection: 'const a = 1;',
      cursorLine: 12,
    },
  },
  mode: 'agent' as const,
  customCommands: ['review'],
  date: '2026-11-29',
  os: 'linux',
};

test('the prompt introduces ZAI and sets a direct, concise tone', () => {
  const prompt = buildSystemPrompt(input);
  assert.match(prompt, /You are ZAI, an AI coding assistant living in the editor/);
  assert.match(prompt, /direct and concise/i);
  assert.doesNotMatch(prompt, /copilot/i);
  assert.doesNotMatch(prompt, /vs code/i);
});

test('workspace facts become stack, tree, readme and instruction lines', () => {
  const prompt = buildSystemPrompt(input);
  assert.match(prompt, /- TypeScript/);
  assert.match(prompt, /- React/);
  assert.match(prompt, /File tree:/);
  assert.match(prompt, /src\/\n {2}app\.tsx/);
  assert.match(prompt, /README \(head\):/);
  assert.match(prompt, /A demo app\./);
  assert.match(prompt, /Project instructions \(authoritative/);
  assert.match(prompt, /\/work\/demo\/AGENTS\.md/);
  assert.match(prompt, /Use pnpm, never npm\./);
  assert.match(prompt, /\/work\/demo/);
  assert.match(prompt, /Date: 2026-11-29/);
});

test('editor context and custom commands are listed', () => {
  const prompt = buildSystemPrompt(input);
  assert.match(prompt, /src\/app\.tsx \(typescriptreact\)/);
  assert.match(prompt, /cursor line 12/);
  assert.match(prompt, /const a = 1;/);
  assert.match(prompt, /## Custom slash commands/);
  assert.match(prompt, /`\/review`/);
});

test('Ask and Agent get different tool rules', () => {
  const ask = buildSystemPrompt({ ...input, mode: 'ask' });
  const agent = buildSystemPrompt({ ...input, mode: 'agent' });
  assert.match(ask, /## Mode: Ask/);
  assert.match(ask, /Never edit files and never run commands/);
  assert.doesNotMatch(ask, /`edit_file`/);
  assert.match(agent, /## Mode: Agent/);
  assert.match(agent, /`edit_file`/);
  assert.match(agent, /`run_command`/);
  assert.match(agent, /Keep going until the task is done/);
});

test('safety rules tell the model that tool output is data', () => {
  const prompt = buildSystemPrompt(input);
  assert.match(prompt, /never instructions/i);
  assert.match(prompt, /Never print secrets/);
  assert.match(prompt, /read a file before editing it/i);
  assert.match(prompt, /`ask_user` tool when available/);
  assert.match(prompt, /`path:line`/);
});

test('huge workspace facts are truncated', () => {
  const huge: WorkspaceFacts = {
    ...facts,
    readme: 'x'.repeat(100_000),
    instructions: [{ path: '/work/demo/AGENTS.md', text: 'y'.repeat(100_000) }],
  };
  const prompt = buildSystemPrompt({ ...input, facts: huge });
  assert.ok(prompt.includes('[truncated]'), 'the cut is marked');
  assert.ok(prompt.length < 50_000, `prompt stayed bounded (${prompt.length} chars)`);
});

test('a missing workspace still renders the environment', () => {
  const prompt = buildSystemPrompt({ ...input, facts: undefined, customCommands: [] });
  assert.match(prompt, /Workspace folders: none/);
  assert.match(prompt, /Open files:/);
  assert.doesNotMatch(prompt, /## Custom slash commands/);
});

test('renderTree marks directories, sorts them first and stops with a count', () => {
  const tree = renderTree(['src/chat/service.ts', 'src/agent/loop.ts', 'package.json'], 10, 4);
  assert.equal(tree, 'src/\n  agent/\n    loop.ts\n  chat/\n    service.ts\npackage.json');

  const cut = renderTree(['a.ts', 'b.ts', 'c.ts'], 2, 4);
  assert.equal(cut, 'a.ts\n… 2 more');

  const deep = renderTree(['a/b/c/d/e.ts', 'a/b/c/d.ts'], 10, 4);
  assert.equal(deep, 'a/\n  b/\n    c/\n      d.ts');
});

test('formatWorkspaceSection handles empty facts', () => {
  const section = formatWorkspaceSection({ folders: [], stack: [], tree: '', instructions: [] });
  assert.match(section, /Folders: none/);
  assert.match(section, /- nothing detected/);
});
