import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { CancelToken } from '../src/core/glmClient';
import type { HookEvent, HookInput } from '../src/harness/contract';
import { CommandHookRunner, type CommandHookRunnerDeps, type HookCommand } from '../src/harness/hooks';
import type { HookConfig } from '../src/harness/hookConfig';

const NEVER: CancelToken = {
  isCancellationRequested: false,
  onCancellationRequested: () => ({ dispose: () => {} }),
};

function hookConfig(event: HookEvent, hooks: HookCommand[], matcher?: string): HookConfig {
  const config: HookConfig = {};
  config[event] = [{ ...(matcher === undefined ? {} : { matcher }), hooks }];
  return config;
}

function makeRunner(configs: HookConfig[], extra: Partial<CommandHookRunnerDeps> = {}): CommandHookRunner {
  return new CommandHookRunner({
    configs,
    workspaceFolders: extra.workspaceFolders ?? [process.cwd()],
    sessionId: extra.sessionId ?? 'sess-1',
    env: extra.env,
    spawn: extra.spawn,
    onStatus: extra.onStatus,
  });
}

function input(partial: Partial<HookInput> = {}): HookInput {
  return { event: 'PreToolUse', sessionId: 'sess-1', cwd: process.cwd(), ...partial };
}

/** A real `node -e` that prints `text` and exits 0. */
const say = (text: string): string => `node -e 'process.stdout.write(${JSON.stringify(text)})'`;

test('no matching hooks means an immediate allow and no command runs', async () => {
  // The Stop hook would block; running PreToolUse must not touch it.
  const runner = makeRunner([hookConfig('Stop', [{ type: 'command', command: 'node -e "process.exit(2)"' }])]);
  const statuses: string[] = [];
  const watched = makeRunner([hookConfig('Stop', [{ type: 'command', command: 'node -e "process.exit(2)"' }])], {
    onStatus: (_event, status) => statuses.push(status),
  });
  assert.deepEqual(await runner.run('PreToolUse', input({ toolName: 'read_file' }), NEVER), { block: false });
  assert.deepEqual(await watched.run('PreToolUse', input({ toolName: 'read_file' }), NEVER), { block: false });
  assert.deepEqual(statuses, []);
});

test('the matcher selects tool names by non-anchored, case-sensitive regex', async () => {
  const block = `node -e 'process.stderr.write("matched");process.exit(2)'`;
  const runner = makeRunner([hookConfig('PreToolUse', [{ type: 'command', command: block }], 'edit_file|write_file')]);
  assert.deepEqual(await runner.run('PreToolUse', input({ toolName: 'write_file' }), NEVER), {
    block: true,
    reason: 'matched',
  });
  assert.deepEqual(await runner.run('PreToolUse', input({ toolName: 'read_file' }), NEVER), { block: false });

  const caseSensitive = makeRunner([hookConfig('PreToolUse', [{ type: 'command', command: block }], 'Edit|Write')]);
  assert.deepEqual(await caseSensitive.run('PreToolUse', input({ toolName: 'edit_file' }), NEVER), { block: false });
});

test('an omitted matcher runs for every event, even without a tool name', async () => {
  const runner = makeRunner([hookConfig('UserPromptSubmit', [{ type: 'command', command: say('ran') }])]);
  const decision = await runner.run('UserPromptSubmit', input({ event: 'UserPromptSubmit', prompt: 'hi' }), NEVER);
  assert.deepEqual(decision, { block: false, context: 'ran' });
});

test('plain stdout on exit 0 becomes context for documented events only', async () => {
  const context = makeRunner([hookConfig('UserPromptSubmit', [{ type: 'command', command: say('hello from hook') }])]);
  assert.deepEqual(await context.run('UserPromptSubmit', input({ event: 'UserPromptSubmit' }), NEVER), {
    block: false,
    context: 'hello from hook',
  });

  const ignored = makeRunner([hookConfig('PreToolUse', [{ type: 'command', command: say('noise') }])]);
  assert.deepEqual(await ignored.run('PreToolUse', input({ toolName: 'read_file' }), NEVER), { block: false });
});

test('exit code 2 blocks with stderr, falling back to stdout', async () => {
  const stderr = makeRunner([
    hookConfig('PreToolUse', [
      { type: 'command', command: `node -e 'process.stderr.write("denied by policy");process.exit(2)'` },
    ]),
  ]);
  assert.deepEqual(await stderr.run('PreToolUse', input({ toolName: 'read_file' }), NEVER), {
    block: true,
    reason: 'denied by policy',
  });

  const stdout = makeRunner([
    hookConfig('PreToolUse', [{ type: 'command', command: `node -e 'process.stdout.write("no");process.exit(2)'` }]),
  ]);
  assert.deepEqual(await stdout.run('PreToolUse', input({ toolName: 'read_file' }), NEVER), {
    block: true,
    reason: 'no',
  });
});

test('JSON stdout is interpreted: block, approve, continue', async () => {
  const block = makeRunner([
    hookConfig('PreToolUse', [
      { type: 'command', command: `node -e 'process.stdout.write(JSON.stringify({decision:"block",reason:"nope"}))'` },
    ]),
  ]);
  assert.deepEqual(await block.run('PreToolUse', input({ toolName: 'read_file' }), NEVER), {
    block: true,
    reason: 'nope',
  });

  const stderrWins = makeRunner([
    hookConfig('PreToolUse', [
      {
        type: 'command',
        command: `node -e 'process.stderr.write("err");process.stdout.write(JSON.stringify({decision:"block",reason:"r"}))'`,
      },
    ]),
  ]);
  assert.deepEqual(await stderrWins.run('PreToolUse', input({ toolName: 'read_file' }), NEVER), {
    block: true,
    reason: 'err',
  });

  const approve = makeRunner([
    hookConfig('PreToolUse', [
      { type: 'command', command: `node -e 'process.stdout.write(JSON.stringify({decision:"approve"}))'` },
    ]),
  ]);
  assert.deepEqual(await approve.run('PreToolUse', input({ toolName: 'read_file' }), NEVER), { block: false });

  const keepGoing = makeRunner([
    hookConfig('Stop', [{ type: 'command', command: `node -e 'process.stdout.write(JSON.stringify({continue:true}))'` }]),
  ]);
  assert.deepEqual(await keepGoing.run('Stop', input({ event: 'Stop', stopReason: 'done' }), NEVER), {
    block: false,
    continue: true,
  });
});

test('a hook that overruns its timeout is killed and the turn continues', async () => {
  const runner = makeRunner([
    hookConfig('PreToolUse', [{ type: 'command', command: `node -e 'setTimeout(()=>{},30000)'`, timeout: 1 }]),
  ]);
  const start = Date.now();
  const decision = await runner.run('PreToolUse', input({ toolName: 'read_file' }), NEVER);
  const elapsed = Date.now() - start;
  assert.deepEqual(decision, { block: false });
  assert.ok(elapsed >= 900, `the hook got its second (took ${elapsed}ms)`);
  assert.ok(elapsed < 5000, `the hook was killed, not left to finish (took ${elapsed}ms)`);
});

test('the hook receives the event input as JSON on stdin', async () => {
  const command =
    `node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{` +
    `const i=JSON.parse(d);process.stdout.write(JSON.stringify({decision:"block",reason:"tool="+i.toolName}))})'`;
  const runner = makeRunner([hookConfig('PreToolUse', [{ type: 'command', command }])]);
  const decision = await runner.run('PreToolUse', input({ event: 'PreToolUse', toolName: 'read_file' }), NEVER);
  assert.deepEqual(decision, { block: true, reason: 'tool=read_file' });
});

test('cancelling the token kills the hook and resolves at once', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zai-hook-cancel-'));
  try {
    const marker = path.join(dir, 'alive');
    const runner = makeRunner(
      [
        hookConfig('PreToolUse', [
          {
            type: 'command',
            command: `node -e 'setTimeout(()=>{require("fs").writeFileSync(process.env.HOOK_MARKER,"alive")},1000)'`,
            timeout: 30,
          },
        ]),
      ],
      { env: { HOOK_MARKER: marker } }
    );

    let cancelled = false;
    let cancel: (() => void) | undefined;
    const token: CancelToken = {
      get isCancellationRequested() {
        return cancelled;
      },
      onCancellationRequested: (cb) => {
        cancel = cb;
        return { dispose: () => {} };
      },
    };

    const start = Date.now();
    const pending = runner.run('PreToolUse', input({ toolName: 'read_file' }), token);
    await new Promise((resolve) => setTimeout(resolve, 150));
    cancelled = true;
    cancel?.();
    const decision = await pending;
    assert.deepEqual(decision, { block: false });
    assert.ok(Date.now() - start < 1000, 'cancellation resolves without waiting for the process');

    await new Promise((resolve) => setTimeout(resolve, 1300));
    assert.equal(fs.existsSync(marker), false, 'the hook was killed before it could write the marker');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('cwd is resolved against the first workspace folder, relative or absolute', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zai-hook-cwd-')));
  try {
    fs.mkdirSync(path.join(dir, 'sub'));
    const pwd = `node -e 'process.stdout.write(process.cwd())'`;
    const runner = makeRunner(
      [
        hookConfig('UserPromptSubmit', [{ type: 'command', command: pwd, cwd: '.' }]),
        hookConfig('UserPromptSubmit', [{ type: 'command', command: pwd, cwd: 'sub' }]),
        hookConfig('UserPromptSubmit', [{ type: 'command', command: pwd, cwd: dir }]),
      ],
      { workspaceFolders: [dir] }
    );
    const decision = await runner.run('UserPromptSubmit', input({ event: 'UserPromptSubmit' }), NEVER);
    assert.equal(decision.context, [dir, path.join(dir, 'sub'), dir].join('\n\n'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the hook sees the event, session and tool in its environment', async () => {
  const command =
    `node -e 'process.stdout.write([process.env.ZAI_HOOK_EVENT,process.env.ZAI_SESSION_ID,` +
    `process.env.ZAI_HOOK_TOOL,process.env.HOOK_EXTRA].join("|"))'`;
  const runner = makeRunner([hookConfig('UserPromptSubmit', [{ type: 'command', command }])], {
    sessionId: 'sess-42',
    env: { HOOK_EXTRA: 'extra' },
  });
  const decision = await runner.run(
    'UserPromptSubmit',
    input({ event: 'UserPromptSubmit', sessionId: 'sess-42', toolName: 'read_file' }),
    NEVER
  );
  assert.equal(decision.context, 'UserPromptSubmit|sess-42|read_file|extra');
});

test('the first block wins and later commands do not run', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zai-hook-block-'));
  try {
    const marker = path.join(dir, 'second');
    const runner = makeRunner(
      [
        hookConfig('PreToolUse', [
          { type: 'command', command: `node -e 'process.stderr.write("first");process.exit(2)'` },
          { type: 'command', command: `node -e 'require("fs").writeFileSync(process.env.HOOK_MARKER,"ran")'` },
        ]),
      ],
      { env: { HOOK_MARKER: marker } }
    );
    assert.deepEqual(await runner.run('PreToolUse', input({ toolName: 'read_file' }), NEVER), {
      block: true,
      reason: 'first',
    });
    assert.equal(fs.existsSync(marker), false, 'the second command must not run');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('plain stdout from several hooks is concatenated and capped at 8 KB', async () => {
  const two = makeRunner([
    hookConfig('UserPromptSubmit', [
      { type: 'command', command: say('one') },
      { type: 'command', command: say('two') },
    ]),
  ]);
  assert.deepEqual(await two.run('UserPromptSubmit', input({ event: 'UserPromptSubmit' }), NEVER), {
    block: false,
    context: 'one\n\ntwo',
  });

  const huge = makeRunner([
    hookConfig('UserPromptSubmit', [
      { type: 'command', command: `node -e 'process.stdout.write("x".repeat(100000))'` },
    ]),
  ]);
  const decision = await huge.run('UserPromptSubmit', input({ event: 'UserPromptSubmit' }), NEVER);
  assert.equal(decision.context?.length, 8192);
});

test('failed hooks are allowed and reported as failed', async () => {
  const statuses: string[] = [];
  const notFound = makeRunner(
    [hookConfig('PreToolUse', [{ type: 'command', command: 'definitely-not-a-real-command-zai' }])],
    { onStatus: (_event, status) => statuses.push(status) }
  );
  assert.deepEqual(await notFound.run('PreToolUse', input({ toolName: 'read_file' }), NEVER), { block: false });
  assert.deepEqual(statuses, ['running', 'failed']);

  const throwing = makeRunner([hookConfig('PreToolUse', [{ type: 'command', command: 'echo hi' }])], {
    spawn: (() => {
      throw new Error('spawn boom');
    }) as unknown as typeof import('node:child_process').spawn,
  });
  assert.deepEqual(await throwing.run('PreToolUse', input({ toolName: 'read_file' }), NEVER), { block: false });

  const blockedStatuses: string[] = [];
  const blocked = makeRunner(
    [hookConfig('PreToolUse', [{ type: 'command', command: `node -e 'process.exit(2)'` }])],
    { onStatus: (_event, status) => blockedStatuses.push(status) }
  );
  await blocked.run('PreToolUse', input({ toolName: 'read_file' }), NEVER);
  assert.deepEqual(blockedStatuses, ['running', 'blocked']);
});

test('malformed configs never throw', async () => {
  const runner = makeRunner([{}, { PreToolUse: [] }, { PreToolUse: [{ hooks: [] }] }]);
  assert.deepEqual(await runner.run('PreToolUse', input({ toolName: 'read_file' }), NEVER), { block: false });
});

test('notify runs notification hooks and ignores their decisions', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zai-hook-notify-'));
  try {
    const marker = path.join(dir, 'notified');
    const runner = makeRunner(
      [
        hookConfig('Notification', [
          {
            type: 'command',
            command: `node -e 'require("fs").writeFileSync(process.env.HOOK_MARKER,"notified");process.exit(2)'`,
          },
        ]),
      ],
      { env: { HOOK_MARKER: marker } }
    );
    await runner.notify('Notification', { sessionId: 'sess-1', cwd: process.cwd() });
    assert.equal(fs.readFileSync(marker, 'utf8'), 'notified');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
