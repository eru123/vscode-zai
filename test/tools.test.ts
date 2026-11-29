import { test } from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import {
  ToolRegistry,
  defineTool,
  parseToolArgs,
  toDefinition,
  type ToolContext,
} from '../src/agent/tools';

function context(): ToolContext {
  return {
    workspaceFolders: ['/ws'],
    trusted: true,
    policy: { allowOutsideWorkspace: false, commandDenylist: [], commandAsklist: [], secretPatterns: [] },
    token: { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) },
    log() {},
    ui: {
      ask: async () => undefined,
      confirm: async () => true,
      plan() {},
      notify() {},
    },
  };
}

const echo = defineTool({
  name: 'echo',
  description: 'Echoes its text back.',
  kind: 'read',
  schema: z.object({
    text: z.string().describe('The text to echo'),
    times: z.number().int().positive().default(1),
  }),
  run: async (args) => ({ content: args.text.repeat(args.times), details: { length: args.text.length } }),
});

const remove = defineTool({
  name: 'remove',
  description: 'Removes a file.',
  kind: 'write',
  schema: z.object({ path: z.string() }),
  run: async () => ({ content: 'removed' }),
});

test('tools register, look up by name, and refuse duplicates and bad names', () => {
  const registry = new ToolRegistry().register(echo).register(remove);
  assert.equal(registry.get('echo'), echo);
  assert.equal(registry.get('missing'), undefined);
  assert.deepEqual(registry.list().map((tool) => tool.name), ['echo', 'remove']);
  assert.throws(() => registry.register(echo), /registered twice/);
  assert.throws(
    () => new ToolRegistry().register({ ...echo, name: 'not a name!' }),
    /must match/
  );
});

test('allow keeps only the kinds a mode may use', () => {
  const readOnly = new ToolRegistry().register(echo).register(remove).allow(['read']);
  assert.deepEqual(readOnly.list().map((tool) => tool.name), ['echo']);
});

test('definitions carry a JSON Schema without the dialect marker', () => {
  const [definition] = new ToolRegistry().register(echo).definitions();
  assert.equal(definition.name, 'echo');
  assert.equal(definition.description, 'Echoes its text back.');
  assert.equal('$schema' in definition.parameters, false);
  const properties = definition.parameters.properties as Record<string, Record<string, unknown>>;
  assert.equal(properties.text.type, 'string');
  assert.equal(properties.text.description, 'The text to echo');
  assert.equal(properties.times.type, 'integer');
  assert.deepEqual(definition.parameters.required, ['text']);
});

test('parseToolArgs accepts good arguments and explains bad ones', () => {
  const good = parseToolArgs(echo.schema, { text: 'hi' });
  assert.equal(good.ok, true);
  assert.deepEqual(good.ok && good.data, { text: 'hi', times: 1 });
  const bad = parseToolArgs(echo.schema, { text: 42 });
  assert.equal(bad.ok, false);
  assert.match(bad.ok ? '' : bad.error, /text:/);
  const missing = parseToolArgs(echo.schema, {});
  assert.equal(missing.ok, false);
  assert.match(missing.ok ? '' : missing.error, /text:/);
  assert.equal(parseToolArgs(echo.schema, 'nonsense').ok, false);
});

test('run receives the parsed arguments', async () => {
  const result = await echo.run({ text: 'ab', times: 2 }, context());
  assert.deepEqual(result, { content: 'abab', details: { length: 2 } });
});

test('toDefinition works for a tool with no arguments', () => {
  const noArgs = defineTool({
    name: 'list_dir',
    description: 'Lists the root.',
    kind: 'read',
    schema: z.object({}),
    run: async () => ({ content: '' }),
  });
  const definition = toDefinition(noArgs);
  assert.deepEqual(definition.parameters, { type: 'object', properties: {} });
});
