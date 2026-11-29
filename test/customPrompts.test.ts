import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { expandPrompt, loadCustomPrompts } from '../src/chat/customPrompts';

async function tempDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), 'zai-prompts-'));
}

test('custom prompts load from .zai/prompts with their description', async () => {
  const dir = await tempDir();
  const folder = path.join(dir, '.zai', 'prompts');
  await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(
    path.join(folder, 'review.md'),
    'description: Review my changes\n\nReview the changes in ${file}.\nFocus: ${input}\n',
    'utf8'
  );
  await fs.writeFile(path.join(folder, 'plain.md'), 'Just do the thing.\n', 'utf8');
  await fs.writeFile(path.join(folder, 'notes.txt'), 'not a prompt\n', 'utf8');

  const prompts = await loadCustomPrompts([dir]);
  assert.deepEqual(
    prompts.map((prompt) => prompt.name),
    ['plain', 'review']
  );
  const review = prompts.find((prompt) => prompt.name === 'review');
  assert.equal(review?.description, 'Review my changes');
  assert.ok(review?.template.startsWith('Review the changes in ${file}.'));
  assert.doesNotMatch(review?.template ?? '', /^description:/m);
  assert.equal(prompts[0].description, undefined);
  assert.equal(prompts[0].template, 'Just do the thing.');
});

test('a missing prompts folder is not an error', async () => {
  const dir = await tempDir();
  assert.deepEqual(await loadCustomPrompts([dir]), []);
  assert.deepEqual(await loadCustomPrompts([]), []);
});

test('the same prompt name in two folders is loaded once', async () => {
  const first = await tempDir();
  const second = await tempDir();
  for (const dir of [first, second]) {
    await fs.mkdir(path.join(dir, '.zai', 'prompts'), { recursive: true });
    await fs.writeFile(path.join(dir, '.zai', 'prompts', 'shared.md'), `from ${dir}\n`, 'utf8');
  }
  const prompts = await loadCustomPrompts([first, second]);
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].template, `from ${first}`);
});

test('expandPrompt fills ${name} and {{name}} from the variables', () => {
  const prompt = 'File ${file}\nSelection {{selection}}\nInput {{ input }}';
  assert.equal(
    expandPrompt(prompt, { file: 'a.ts', selection: 'x = 1;', input: 'go' }),
    'File a.ts\nSelection x = 1;\nInput go'
  );
});

test('expandPrompt drops missing variables', () => {
  assert.equal(expandPrompt('>${selection}< >${file}< >${input}<', {}), '>< >< ><');
  assert.equal(expandPrompt('{{selection}}', { file: 'a.ts' }), '');
});

test('expandPrompt leaves unrelated text and other variables alone', () => {
  assert.equal(expandPrompt('cost ${price} and {{other}}', { input: 'x' }), 'cost ${price} and {{other}}');
});
