import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ToolContext } from '../src/agent/tools';
import {
  DEFAULT_COMMAND_TIMEOUT_MS,
  NO_CAPTURE_MESSAGE,
  cleanOutput,
  createTerminalTools,
  formatRunResult,
  pickTask,
  planCommand,
  type PlanContext,
  type RunResult,
  type TaskRunner,
  type TerminalDeps,
} from '../src/tools/terminal';

function context(overrides: Partial<ToolContext['policy']> = {}): ToolContext {
  return {
    workspaceFolders: ['/ws'],
    trusted: true,
    policy: {
      allowOutsideWorkspace: false,
      commandDenylist: [],
      commandAsklist: [],
      secretPatterns: [],
      ...overrides,
    },
    token: { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) },
    log() {},
    ui: { ask: async () => undefined, confirm: async () => true, plan() {}, notify() {} },
  };
}

function planCtx(overrides: Partial<PlanContext['policy']> = {}, folders: readonly string[] = ['/ws']): PlanContext {
  return {
    policy: { commandDenylist: [], commandAsklist: [], allowOutsideWorkspace: false, ...overrides },
    workspaceFolders: folders,
  };
}

function tool(name: string, deps: TerminalDeps = {}) {
  const found = createTerminalTools(deps).find((candidate) => candidate.name === name);
  assert.ok(found, `tool ${name} exists`);
  return found;
}

test('planCommand refuses a denied command and names the pattern', () => {
  const plan = planCommand('rm -rf /', undefined, planCtx());
  assert.equal(plan.ok, false);
  if (plan.ok) {
    return;
  }
  assert.equal(plan.decision.verdict, 'deny');
  assert.match(plan.reason, /^Blocked: this command matches a denied pattern \(.+\)\.$/);
  const custom = planCommand('npm run anything', undefined, planCtx({ commandDenylist: ['anything'] }));
  assert.equal(custom.ok, false);
  assert.equal(!custom.ok && custom.decision.pattern, 'anything');
});

test('planCommand flags an ask-listed command but lets it through', () => {
  const plan = planCommand('npm run deploy', undefined, planCtx({ commandAsklist: ['deploy'] }));
  assert.equal(plan.ok, true);
  assert.equal(plan.ok && plan.decision.verdict, 'ask');
  assert.equal(plan.ok && plan.decision.pattern, 'deploy');
  assert.equal(plan.ok && plan.cwd, '/ws');
});

test('planCommand rejects a cwd outside the workspace unless allowed', () => {
  const outside = planCommand('ls', '/etc', planCtx());
  assert.equal(outside.ok, false);
  if (!outside.ok) {
    assert.match(outside.reason, /"\/etc" is outside the workspace folders/);
    assert.match(outside.reason, /agent\.allowOutsideWorkspace/);
  }
  const allowed = planCommand('ls', '/etc', planCtx({ allowOutsideWorkspace: true }));
  assert.equal(allowed.ok, true);
  assert.equal(allowed.ok && allowed.cwd, '/etc');
});

test('planCommand resolves a relative cwd against the first workspace folder', () => {
  const relative = planCommand('ls', 'src/app', planCtx());
  assert.equal(relative.ok, true);
  assert.equal(relative.ok && relative.cwd, '/ws/src/app');
  const withDots = planCommand('ls', 'src/../lib', planCtx());
  assert.equal(withDots.ok && withDots.cwd, '/ws/lib');
  const absolute = planCommand('ls', '/ws/packages', planCtx());
  assert.equal(absolute.ok && absolute.cwd, '/ws/packages');
});

test('planCommand defaults the cwd to the first folder, or none without folders', () => {
  const plan = planCommand('ls', undefined, planCtx({}, ['/ws', '/other']));
  assert.equal(plan.ok && plan.cwd, '/ws');
  const bare = planCommand('ls', undefined, planCtx({}, []));
  assert.equal(bare.ok && bare.cwd, undefined);
  const relativeWithoutFolder = planCommand('ls', 'src', planCtx({}, []));
  assert.equal(relativeWithoutFolder.ok, false);
  assert.match(!relativeWithoutFolder.ok && relativeWithoutFolder.reason, /no workspace folder is open/);
});

test('formatRunResult shows the command, output, and exit code', () => {
  const text = formatRunResult({
    command: 'npm test',
    output: 'ok\n',
    exitCode: 0,
    killed: false,
    timedOut: false,
    timeoutMs: 1000,
    captured: true,
  });
  assert.equal(text, '$ npm test\nok\n[exit code: 0]');
  assert.equal(
    formatRunResult({
      command: 'false',
      output: '',
      exitCode: 1,
      killed: false,
      timedOut: false,
      timeoutMs: 1000,
      captured: true,
    }),
    '$ false\n[exit code: 1]'
  );
  assert.equal(
    formatRunResult({
      command: 'x',
      output: '',
      exitCode: undefined,
      killed: false,
      timedOut: false,
      timeoutMs: 1000,
      captured: true,
    }),
    '$ x\n[exit code: unknown]'
  );
});

test('formatRunResult reports a timeout and the uncaptured fallback', () => {
  assert.equal(
    formatRunResult({
      command: 'sleep 100',
      output: 'partial',
      exitCode: undefined,
      killed: true,
      timedOut: true,
      timeoutMs: 1500,
      captured: true,
    }),
    '$ sleep 100\npartial\n[timed out after 1500ms]'
  );
  assert.equal(
    formatRunResult({
      command: 'npm test',
      output: '',
      exitCode: undefined,
      killed: false,
      timedOut: false,
      timeoutMs: 1000,
      captured: false,
    }),
    NO_CAPTURE_MESSAGE
  );
});

test('cleanOutput strips escape sequences and the echoed command line', () => {
  const raw = '\x1b]633;E;npm test\x1b\\npm test\r\n\x1b[32mok\x1b[0m\n';
  assert.equal(cleanOutput(raw, 'npm test'), 'ok');
  assert.equal(cleanOutput('echo hi\nhi\n', 'echo hi'), 'hi');
  assert.equal(cleanOutput('different\noutput\n', 'echo hi'), 'different\noutput');
});

test('run_command is blocked by the denylist before anything runs', async () => {
  let ran = 0;
  const run = async (): Promise<RunResult> => {
    ran++;
    return { output: '', exitCode: 0, killed: false };
  };
  const result = await tool('run_command', { run }).run({ command: 'sudo apt install foo' }, context());
  assert.equal(ran, 0);
  assert.match(result.content, /^Blocked: this command matches a denied pattern/);
  assert.equal(typeof result.details?.error, 'string');
  assert.ok(result.details?.pattern);
});

test("run_command asks for an ask-listed command and skips when the user declines", async () => {
  const asked: string[] = [];
  const ctx = context({ commandAsklist: ['deploy'] });
  ctx.ui.confirm = async (message) => {
    asked.push(message);
    return false;
  };
  let ran = 0;
  const run = async (): Promise<RunResult> => {
    ran++;
    return { output: '', exitCode: 0, killed: false };
  };
  const result = await tool('run_command', { run }).run({ command: 'npm run deploy' }, ctx);
  assert.deepEqual(asked, ['Run: npm run deploy']);
  assert.equal(ran, 0);
  assert.equal(result.content, 'Skipped: the user declined.');
  assert.equal(result.details?.skipped, true);
  assert.equal(result.details?.error, undefined);
});

test('run_command runs with the planned cwd and timeout, then formats the outcome', async () => {
  const calls: { command: string; cwd: string | undefined; timeoutMs: number }[] = [];
  const run = async (command: string, opts: { cwd: string | undefined; timeoutMs: number }): Promise<RunResult> => {
    calls.push({ command, ...opts });
    return { output: 'built\n', exitCode: 0, killed: false };
  };
  const result = await tool('run_command', { run }).run(
    { command: 'npm run build', cwd: 'packages/app', timeoutMs: 5_000 },
    context()
  );
  assert.deepEqual(calls, [{ command: 'npm run build', cwd: '/ws/packages/app', timeoutMs: 5_000 }]);
  assert.equal(result.content, '$ npm run build\nbuilt\n[exit code: 0]');
  assert.equal(result.details?.exitCode, 0);
  assert.equal(result.details?.captured, true);
  assert.equal(result.details?.error, undefined);
});

test('run_command defaults the timeout and reports an uncaptured run', async () => {
  const seen: number[] = [];
  const run = async (_command: string, opts: { timeoutMs: number }): Promise<RunResult> => {
    seen.push(opts.timeoutMs);
    return { output: '', exitCode: undefined, killed: false, captured: false };
  };
  const result = await tool('run_command', { run }).run({ command: 'npm test' }, context());
  assert.deepEqual(seen, [DEFAULT_COMMAND_TIMEOUT_MS]);
  assert.equal(result.content, NO_CAPTURE_MESSAGE);
  assert.equal(result.details?.captured, false);
});

test('run_command refuses to run in a restricted workspace', async () => {
  let ran = 0;
  const run = async (): Promise<RunResult> => {
    ran++;
    return { output: '', exitCode: 0, killed: false };
  };
  const ctx = context();
  ctx.trusted = false;
  const result = await tool('run_command', { run }).run({ command: 'ls' }, ctx);
  assert.equal(ran, 0);
  assert.match(result.content, /restricted/);
});

test('run_task starts the matching task and explains when it cannot', async () => {
  const started: string[] = [];
  const tasks: TaskRunner<string> = {
    fetch: async () => ['build', 'test:unit', 'watch'],
    nameOf: (task) => task,
    execute: async (task) => {
      started.push(task);
    },
  };
  const result = await tool('run_task', { tasks }).run({ taskName: 'build' }, context());
  assert.deepEqual(started, ['build']);
  assert.equal(result.content, 'Started task "build"');

  const partial = await tool('run_task', { tasks }).run({ taskName: 'unit' }, context());
  assert.equal(partial.content, 'Started task "test:unit"');

  const none = await tool('run_task', { tasks }).run({ taskName: 'deploy' }, context());
  assert.match(none.content, /No task named "deploy". Available: build, test:unit, watch/);
  assert.ok(none.details?.error);
});

test('pickTask prefers an exact name and refuses an ambiguous partial match', () => {
  const names = ['build', 'build:prod', 'test'];
  const nameOf = (task: string) => task;
  const exact = pickTask('build', names, nameOf);
  assert.equal(exact.ok && exact.task, 'build');
  const uniquePartial = pickTask('build:', names, nameOf);
  assert.equal(uniquePartial.ok && uniquePartial.task, 'build:prod');
  const ambiguous = pickTask('bu', names, nameOf);
  assert.equal(ambiguous.ok, false);
  assert.match(ambiguous.ok ? '' : ambiguous.reason, /Several tasks match "bu": "build", "build:prod"/);
  assert.equal(pickTask('x', [], nameOf).ok, false);
  const empty = pickTask('x', [], nameOf);
  assert.match(empty.ok ? '' : empty.reason, /defines no tasks/);
});

test('both terminal tools are execute-kind', () => {
  assert.deepEqual(
    createTerminalTools({ run: async () => ({ output: '', exitCode: 0, killed: false }) }).map((t) => [
      t.name,
      t.kind,
    ]),
    [
      ['run_command', 'execute'],
      ['run_task', 'execute'],
    ]
  );
});
