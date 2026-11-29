import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  loadHookConfigFile,
  matchesHookMatcher,
  mergeHookConfigs,
  parseHookConfig,
} from '../src/harness/hookConfig';

test('parseHookConfig accepts the documented wrapped shape', () => {
  const { config, errors } = parseHookConfig({
    hooks: {
      PreToolUse: [
        {
          matcher: 'edit_file|write_file',
          hooks: [{ type: 'command', command: 'npm test', timeout: 30, cwd: '.' }],
        },
      ],
      Stop: [{ hooks: [{ type: 'command', command: 'node .zai/checks/done.js' }] }],
    },
  });
  assert.deepEqual(errors, []);
  assert.equal(config.PreToolUse?.length, 1);
  assert.equal(config.PreToolUse?.[0].matcher, 'edit_file|write_file');
  assert.deepEqual(config.PreToolUse?.[0].hooks, [{ type: 'command', command: 'npm test', timeout: 30, cwd: '.' }]);
  assert.deepEqual(config.Stop, [{ hooks: [{ type: 'command', command: 'node .zai/checks/done.js' }] }]);
});

test('parseHookConfig accepts a bare event map (the settings shape) and empty input', () => {
  const bare = parseHookConfig({ Stop: [{ hooks: [{ type: 'command', command: 'echo done' }] }] });
  assert.deepEqual(bare.errors, []);
  assert.equal(bare.config.Stop?.[0].hooks[0].command, 'echo done');

  assert.deepEqual(parseHookConfig(undefined), { config: {}, errors: [] });
  assert.deepEqual(parseHookConfig(null), { config: {}, errors: [] });
  assert.deepEqual(parseHookConfig({ hooks: {} }), { config: {}, errors: [] });
  assert.deepEqual(parseHookConfig({ hooks: { Stop: [] } }), { config: {}, errors: [] });

  const nonObject = parseHookConfig('nope');
  assert.deepEqual(nonObject.config, {});
  assert.equal(nonObject.errors.length, 1);
});

test('parseHookConfig collects errors and keeps the valid entries', () => {
  const { config, errors } = parseHookConfig({
    hooks: {
      NotAnEvent: [{ hooks: [{ type: 'command', command: 'x' }] }],
      PreToolUse: [
        { matcher: '[', hooks: [{ type: 'command', command: 'x' }] },
        { matcher: 7, hooks: [{ type: 'command', command: 'x' }] },
        'nope',
        { hooks: 'nope' },
        { hooks: [{ type: 'command', command: '' }, { type: 'command', command: 'ok' }, { type: 'exec', command: 'x' }, { command: 'x' }, { type: 'command', command: 'zero', timeout: 0 }] },
      ],
      Stop: [{ hooks: [{ type: 'command', command: 'ok' }] }],
    },
  });
  assert.deepEqual(config.Stop, [{ hooks: [{ type: 'command', command: 'ok' }] }]);
  assert.equal(config.PreToolUse?.length, 1);
  assert.deepEqual(config.PreToolUse, [{ hooks: [{ type: 'command', command: 'ok' }] }]);
  assert.equal(errors.length, 9, `one error per problem: ${JSON.stringify(errors)}`);
  assert.match(errors[0], /unknown hook event/);
  assert.match(errors[1], /invalid regular expression/);
  assert.match(errors[4], /expected an array of commands/);
  assert.ok(errors.some((e) => e.includes('non-empty "command"')));
});

test('an empty, omitted or "*" matcher matches every tool', () => {
  assert.equal(matchesHookMatcher(undefined, 'read_file'), true);
  assert.equal(matchesHookMatcher('', 'read_file'), true);
  assert.equal(matchesHookMatcher('*', 'read_file'), true);
  assert.equal(matchesHookMatcher('', undefined), true);
  // a specific matcher needs a tool name
  assert.equal(matchesHookMatcher('read_file', undefined), false);
});

test('matchers are non-anchored, case-sensitive regexes; bad patterns match nothing', () => {
  assert.equal(matchesHookMatcher('edit_file|write_file', 'write_file'), true);
  assert.equal(matchesHookMatcher('edit_file|write_file', 'read_file'), false);
  assert.equal(matchesHookMatcher('Edit|Write', 'edit_file'), false);
  assert.equal(matchesHookMatcher('edit', 'my_edit_file'), true);
  assert.equal(matchesHookMatcher('(', 'edit_file'), false);

  // the parser normalizes '' and '*' away
  const { config } = parseHookConfig({ PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: 'x' }] }] });
  assert.equal(config.PreToolUse?.[0].matcher, undefined);
});

test('mergeHookConfigs appends later configs per event', () => {
  const a = parseHookConfig({ PreToolUse: [{ hooks: [{ type: 'command', command: 'a' }] }] }).config;
  const b = parseHookConfig({
    hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'b' }] }], Stop: [{ hooks: [{ type: 'command', command: 's' }] }] },
  }).config;
  const merged = mergeHookConfigs(a, b);
  assert.deepEqual(merged.PreToolUse?.flatMap((entry) => entry.hooks.map((hook) => hook.command)), ['a', 'b']);
  assert.deepEqual(merged.Stop?.flatMap((entry) => entry.hooks.map((hook) => hook.command)), ['s']);
  assert.deepEqual(mergeHookConfigs(), {});
  assert.deepEqual(mergeHookConfigs(a, {}), a);
});

test('loadHookConfigFile reads real files and reports problems', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zai-hook-config-'));
  try {
    const file = path.join(dir, 'hooks.json');
    assert.equal(await loadHookConfigFile(file), undefined, 'a missing file is undefined');

    fs.writeFileSync(file, '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"echo done"}]}]}}');
    const loaded = await loadHookConfigFile(file);
    assert.deepEqual(loaded?.errors, []);
    assert.equal(loaded?.config.Stop?.[0].hooks[0].command, 'echo done');

    fs.writeFileSync(file, '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":""}]}],"Zzz":1}}');
    const brokenEntry = await loadHookConfigFile(file);
    assert.deepEqual(brokenEntry?.config, {});
    assert.ok((brokenEntry?.errors.length ?? 0) >= 2);
    assert.ok(brokenEntry!.errors.some((error) => /non-empty "command"/.test(error)));
    assert.ok(brokenEntry!.errors.some((error) => /unknown hook event/.test(error)));

    fs.writeFileSync(file, '{not json');
    const badJson = await loadHookConfigFile(file);
    assert.deepEqual(badJson?.config, {});
    assert.equal(badJson?.errors.length, 1);
    assert.match(badJson!.errors[0], /invalid JSON/);

    fs.writeFileSync(file, '   ');
    const blank = await loadHookConfigFile(file);
    assert.deepEqual(blank, { config: {}, errors: [] });

    const denied = await loadHookConfigFile(file, async () => {
      throw Object.assign(new Error('nope'), { code: 'EACCES' });
    });
    assert.deepEqual(denied?.config, {});
    assert.equal(denied?.errors.length, 1);
    assert.match(denied!.errors[0], /could not read/);

    const viaInjectedReader = await loadHookConfigFile('/anywhere/.zai/hooks.json', async () =>
      '{"PreToolUse":[{"hooks":[{"type":"command","command":"echo ok"}]}]}'
    );
    assert.deepEqual(viaInjectedReader?.errors, []);
    assert.equal(viaInjectedReader?.config.PreToolUse?.[0].hooks[0].command, 'echo ok');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
