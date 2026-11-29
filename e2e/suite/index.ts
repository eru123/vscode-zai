/**
 * End-to-end suite for the ZAI extension, run inside a real VS Code extension
 * host by e2e/runTests.mjs through @vscode/test-electron.
 *
 * Everything here talks to the live Z.AI Coding Plan with the key the runner
 * passed in ZAI_API_KEY (the extension's headless fallback). The suite is a
 * plain list of checks rather than a test framework so its report reads the
 * same in a terminal and in CI: `E2E PASS n/n` on success, `E2E FAIL` plus the
 * failures otherwise (and run() rejects so the host exits non-zero).
 *
 * Budget: three turns, models pinned to glm-5.3-flash, at most ~12 model calls.
 */
import * as nodeFs from 'node:fs/promises';
import * as nodeOs from 'node:os';
import * as nodePath from 'node:path';
import * as vscode from 'vscode';
import { type Tool, type ToolContext, ToolRegistry } from '../../src/agent/tools';
import { parseUiMessage, type HostMessage, type UiMessage } from '../../src/chat/protocol';
import { ChatService } from '../../src/chat/service';
import { readAssistantSettings } from '../../src/core/config';
import { Log } from '../../src/core/log';
import type { ApiKeyStore } from '../../src/core/secrets';
import { SessionStore } from '../../src/core/sessionStore';
import { CodebaseIndex } from '../../src/index/index';
import { QuotaReader } from '../../src/integrate/quota';
import { createCodebaseTool } from '../../src/tools/codebase';
import { registerReadTools } from '../../src/tools/index';
import { createChangeTools } from '../../src/tools/interact';
import { NO_CAPTURE_MESSAGE } from '../../src/tools/terminal';

const EXTENSION_ID = 'eru123.vscode-zai';
/** Where the runner got the key; read again here only to compare, never to print. */
const KEY_FILE = '/tmp/zai-key';
/** The cheap model on every path, so the suite costs as little as possible. */
const FLASH_MODEL = 'glm-5.3-flash';
const NOTE_FILE = 'zai-e2e-note.txt';
const NOTE_LINE = 'zai e2e ok';
const ECHO_OUTPUT = 'zai-e2e-echo';
const TURN_TIMEOUT_MS = 180_000;
/** The whole suite must be done by then; a hung model call cannot hold the runner. */
const WATCHDOG_MS = 12 * 60_000;

type TurnEnd = Extract<HostMessage, { type: 'turnEnd' }>;
type TextDelta = Extract<HostMessage, { type: 'textDelta' }>;
type ReasoningDelta = Extract<HostMessage, { type: 'reasoningDelta' }>;
type ToolStart = Extract<HostMessage, { type: 'toolStart' }>;
type ToolEnd = Extract<HostMessage, { type: 'toolEnd' }>;
type UsageEvent = Extract<HostMessage, { type: 'usage' }>;
type Notice = Extract<HostMessage, { type: 'notice' }>;

/** One user turn as the webview would have seen it. */
interface TurnView {
  events: HostMessage[];
  end?: TurnEnd;
  text: string;
  reasoningChars: number;
  /** One assistantStart per model call: the loop emits it before every request. */
  modelCalls: number;
  toolStarts: ToolStart[];
  toolEnds: ToolEnd[];
  usage?: UsageEvent;
  notices: string[];
  durationMs: number;
}

interface Check {
  name: string;
  ok: boolean;
  detail?: string;
}

const checks: Check[] = [];
const warnings: string[] = [];
const interactions: string[] = [];
/** Every host message the in-process ChatService posted, in order. */
let messages: HostMessage[] = [];
let service: ChatService | undefined;
const SECRET = process.env.ZAI_API_KEY ?? '';

/** The key never reaches the report, whatever an error message says. */
function redact(text: string): string {
  return SECRET.length >= 4 ? text.split(SECRET).join('[redacted]') : text;
}

function say(message: string): void {
  console.log(redact(message));
}

function check(name: string, ok: boolean, detail?: string): boolean {
  checks.push({ name, ok, detail });
  say(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` -- ${detail}` : ''}`);
  return ok;
}

function warn(message: string): void {
  warnings.push(message);
  say(`WARN ${message}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Polls `probe` until it returns something or `ms` passes. */
async function waitFor<T>(probe: () => T | undefined, ms: number): Promise<T | undefined> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = probe();
    if (value !== undefined) {
      return value;
    }
    if (Date.now() >= deadline) {
      return undefined;
    }
    await sleep(200);
  }
}

function clip(text: string, max = 600): string {
  return text.length > max ? `${text.slice(0, max)}...[${text.length} chars]` : text;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Same as the extension's wrapper: a tool that reports failure through
 * `details.error` throws, so the loop marks the call as an error.
 */
function failOnDetailsError(tool: Tool): Tool {
  const inner = tool as Tool;
  return {
    ...inner,
    run: async (args, ctx) => {
      const result = await inner.run(args, ctx);
      const error = result.details?.error;
      if (typeof error === 'string') {
        throw Object.assign(new Error(error), { details: result.details });
      }
      return result;
    },
  };
}

function view(events: HostMessage[], startedAt: number): TurnView {
  const text = events
    .filter((message): message is TextDelta => message.type === 'textDelta')
    .map((message) => message.delta)
    .join('');
  const reasoningChars = events
    .filter((message): message is ReasoningDelta => message.type === 'reasoningDelta')
    .map((message) => message.delta)
    .join('').length;
  const usage = [...events].reverse().find((message): message is UsageEvent => message.type === 'usage');
  return {
    events,
    end: events.find((message): message is TurnEnd => message.type === 'turnEnd'),
    text,
    reasoningChars,
    modelCalls: events.filter((message) => message.type === 'assistantStart').length,
    toolStarts: events.filter((message): message is ToolStart => message.type === 'toolStart'),
    toolEnds: events.filter((message): message is ToolEnd => message.type === 'toolEnd'),
    usage,
    notices: events.filter((message): message is Notice => message.type === 'notice').map((m) => m.message),
    durationMs: Date.now() - startedAt,
  };
}

/** The tool-end events of a turn whose call was to one of `names`. */
function endsFor(turn: TurnView, names: readonly string[]): ToolEnd[] {
  const calledAs = new Map(turn.toolStarts.map((start) => [start.call.id, start.call.name]));
  return turn.toolEnds.filter((end) => names.includes(calledAs.get(end.callId) ?? ''));
}

function toolNames(turn: TurnView): string {
  return turn.toolStarts.map((start) => start.call.name).join(', ') || '(none)';
}

function describeToolEnds(ends: readonly ToolEnd[]): string {
  return ends.map((end) => `${end.isError ? 'ERROR' : 'ok'}: ${JSON.stringify(clip(end.result, 160))}`).join(' | ') || '(none)';
}

/** run_command's structured summary: whether the terminal's output was read back. */
interface RunDetails {
  captured?: boolean;
  exitCode?: number;
  timedOut?: boolean;
}

function runDetailsOf(details: Record<string, unknown> | undefined): RunDetails {
  return (details ?? {}) as RunDetails;
}

function runDetailsFrom(end: ToolEnd): RunDetails {
  return runDetailsOf(end.details);
}

/** Sends one message and waits for the turn to end; `send()` already resolves then. */
async function turn(text: string): Promise<TurnView> {
  if (!service) {
    throw new Error('turn() before the service was built');
  }
  const before = messages.length;
  const startedAt = Date.now();
  say(`\n>>> ${service.current.mode} / ${service.current.model}: ${text}`);
  const sending = service.send(text).catch((error: unknown) => {
    warn(`send() rejected: ${messageOf(error)}`);
  });
  const timedOut = await Promise.race([sending.then(() => false), sleep(TURN_TIMEOUT_MS).then(() => true)]);
  if (timedOut) {
    warn(`turn "${clip(text, 60)}" exceeded ${TURN_TIMEOUT_MS / 1000}s; stopping it`);
    service.stop();
    await Promise.race([sending, sleep(30_000)]);
  }
  // send() awaits the turn, so turnEnd is normally already there; poll only
  // if the service ever starts resolving earlier than the turn.
  const deadline = Date.now() + TURN_TIMEOUT_MS;
  let current = view(messages.slice(before), startedAt);
  while (!current.end && Date.now() < deadline) {
    await sleep(250);
    current = view(messages.slice(before), startedAt);
  }
  const counts: Record<string, number> = {};
  for (const message of current.events) {
    counts[message.type] = (counts[message.type] ?? 0) + 1;
  }
  say(`events: ${Object.entries(counts).map(([type, count]) => `${type}=${count}`).join(' ')}`);
  say(`tools: ${toolNames(current)}`);
  say(`answer (${current.text.length} chars, ${current.durationMs} ms): ${JSON.stringify(clip(current.text, 500))}`);
  return current;
}

async function runSuite(): Promise<void> {
  say(`ZAI E2E in VS Code ${vscode.version} (${process.platform}/${process.arch})`);
  check('ZAI_API_KEY reached the extension host', SECRET.length > 0);
  // Compared, never printed: a login-shell ZAI_API_KEY (see runTests.mjs) or a
  // truncated value would otherwise show up only as a confusing 401. The key
  // may come from the environment instead of the file, in which case there is
  // nothing to compare against.
  const fileKey = await nodeFs
    .readFile(KEY_FILE, 'utf8')
    .then((text) => text.trim())
    .catch(() => undefined);
  if (fileKey !== undefined) {
    check(
      'ZAI_API_KEY in the host is the key from /tmp/zai-key',
      SECRET === fileKey,
      SECRET === fileKey ? `${SECRET.length} chars` : `host has ${SECRET.length} chars, file has ${fileKey.length}`
    );
  }

  // --- a. the extension is loaded, activated, and its commands exist ---

  let extension = vscode.extensions.getExtension(EXTENSION_ID);
  for (let waited = 0; !extension && waited < 15_000; waited += 500) {
    await sleep(500);
    extension = vscode.extensions.getExtension(EXTENSION_ID);
  }
  if (!extension) {
    check(`extension ${EXTENSION_ID} is present`, false, 'not loaded in the test host');
    throw new Error('The extension is not loaded in the test host.');
  }
  check(`extension ${EXTENSION_ID} is present`, true);
  await extension.activate();
  check('extension activates', true);
  const commands = await vscode.commands.getCommands(true);
  for (const id of [
    'zai.chat.open',
    'zai.chat.openEditor',
    'zai.edit.selection',
    'zai.index.rebuild',
    'zai.quota.refresh',
  ]) {
    check(`command registered: ${id}`, commands.includes(id));
  }
  check('workspace is trusted', vscode.workspace.isTrusted);

  // --- b. the cheap model everywhere, for this workspace only ---

  const config = vscode.workspace.getConfiguration('zaiAutocomplete');
  for (const key of ['models.fast', 'models.chat', 'models.agent']) {
    await config.update(key, FLASH_MODEL, vscode.ConfigurationTarget.Workspace);
  }
  const settings = readAssistantSettings();
  check(
    `models set to ${FLASH_MODEL}`,
    settings.models.fast === FLASH_MODEL &&
      settings.models.chat === FLASH_MODEL &&
      settings.models.agent === FLASH_MODEL,
    JSON.stringify(settings.models)
  );
  say(`endpoint: ${settings.baseUrl}`);

  // --- c. a ChatService built the way the extension builds its own ---

  const workspaceDir = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!workspaceDir) {
    check('workspace folder is open', false, 'no folder in the test host');
    throw new Error('No workspace folder is open in the test host.');
  }
  check('workspace folder is open', workspaceDir === process.env.ZAI_E2E_WORKSPACE, workspaceDir);

  const tmp = await nodeFs.mkdtemp(nodePath.join(nodeOs.tmpdir(), 'zai-e2e-'));
  const log = new Log('ZAI E2E');
  const writeToChannel = log.write.bind(log);
  log.write = (message: string) => {
    writeToChannel(message);
    say(`    [zai] ${message}`);
  };
  const apiKey = {
    get: async () => process.env.ZAI_API_KEY,
    set: async () => undefined,
    clear: async () => undefined,
  } as unknown as ApiKeyStore;

  const registry = new ToolRegistry();
  registerReadTools(registry, { web: { enabled: false } });
  registry.register(createCodebaseTool());
  for (const tool of createChangeTools()) {
    registry.register(failOnDetailsError(tool));
  }
  say(`tools: ${registry.list().map((tool) => tool.name).join(', ')}`);

  const indexSettings = settings.index;
  const index = new CodebaseIndex({
    storageDir: nodePath.join(tmp, 'index'),
    settings: {
      maxFiles: 500,
      exclude: indexSettings.exclude,
      secretPatterns: indexSettings.secretPatterns,
      maxFileSizeKb: indexSettings.maxFileSizeKb,
    },
  });
  await index.start([vscode.Uri.file(workspaceDir)]);
  say(`index after start: ${JSON.stringify(index.status())}`);

  const quotaReader = new QuotaReader({
    apiKey: async () => process.env.ZAI_API_KEY,
    baseUrl: settings.baseUrl,
    log: (message) => log.write(message),
  });

  service = new ChatService({
    settings: readAssistantSettings,
    apiKey,
    log,
    registry,
    store: new SessionStore(nodePath.join(tmp, 'sessions')),
    storageUri: vscode.Uri.file(tmp),
    quota: { read: (fresh) => quotaReader.read(fresh) },
    index: {
      status: () => index.status(),
      search: (query, limit) => index.search(query, limit),
      rebuild: () => index.rebuild(),
      setHints: (hints) => index.setHints({ open: [...hints] }),
    },
  });
  const chat = service;

  // --- d. attach in place of the webview; answer anything the tools ask ---

  chat.attach({
    post: (message) => {
      messages.push(message);
      if (message.type === 'confirmRequest') {
        interactions.push(`confirmed: ${message.message}`);
        say(`    (auto-confirming: ${message.message})`);
        chat.handle({ type: 'confirmReply', id: message.id, ok: true } satisfies UiMessage);
      } else if (message.type === 'question') {
        const answer = message.options?.[0] ?? 'yes';
        interactions.push(`answered "${answer}": ${message.question}`);
        say(`    (auto-answering "${answer}": ${message.question})`);
        chat.handle({ type: 'answer', id: message.id, text: answer } satisfies UiMessage);
      }
    },
  });
  await chat.open();
  const state = messages.find((message) => message.type === 'state');
  say(`state: ${state && state.type === 'state' ? JSON.stringify({
    mode: state.state.mode,
    model: state.state.model,
    apiKeySet: state.state.apiKeySet,
    trusted: state.state.trusted,
    index: state.state.index,
  }) : 'none'}`);
  check('service sees the API key', Boolean(state && state.type === 'state' && state.state.apiKeySet));

  // --- e. Ask mode: a grounded answer, read-only tools ---

  await chat.setMode('ask');
  check('mode is ask', chat.current.mode === 'ask' && chat.current.model === FLASH_MODEL, `${chat.current.mode}/${chat.current.model}`);
  const ask = await turn('In one sentence, what does src/app.ts do? Use your tools to look at it.');
  check('ask: turn ended', Boolean(ask.end));
  check('ask: turn ended without error', ask.end?.error === undefined, ask.end?.error);
  check('ask: answer text is non-empty', ask.text.trim().length > 0, `${ask.text.length} chars`);
  check('ask: no tool call failed', ask.toolEnds.every((end) => !end.isError), describeToolEnds(ask.toolEnds.filter((end) => end.isError)));
  if (ask.toolStarts.length === 0) {
    warn('ask: the model answered without using a tool (allowed; the demo expects tool cards)');
  } else {
    check('ask: at least one tool call', true, toolNames(ask));
  }

  // --- f. Agent mode: write a file, read it back ---

  await chat.setMode('agent');
  check('mode is agent', chat.current.mode === 'agent' && chat.current.model === FLASH_MODEL, `${chat.current.mode}/${chat.current.model}`);
  const notePath = nodePath.join(workspaceDir, NOTE_FILE);
  await nodeFs.rm(notePath, { force: true });
  const edit = await turn(
    `Create a file named ${NOTE_FILE} in the workspace root containing exactly one line: ${NOTE_LINE}. Then read it back to confirm.`
  );
  check('agent: turn ended', Boolean(edit.end));
  check('agent: turn ended without error', edit.end?.error === undefined, edit.end?.error);
  let note: string | undefined;
  try {
    note = await nodeFs.readFile(notePath, 'utf8');
  } catch {
    note = undefined;
  }
  check(`agent: ${NOTE_FILE} exists`, note !== undefined, note === undefined ? 'file not found' : JSON.stringify(note));
  check(`agent: ${NOTE_FILE} holds exactly "${NOTE_LINE}"`, note?.trimEnd() === NOTE_LINE, JSON.stringify(note));
  const writes = endsFor(edit, ['write_file', 'edit_file']);
  check('agent: a write tool ran', writes.length > 0, toolNames(edit));
  check(
    'agent: the write tool succeeded (isError false)',
    writes.some((end) => !end.isError),
    describeToolEnds(writes)
  );
  const reads = endsFor(edit, ['read_file']);
  say(`agent: read-back: ${describeToolEnds(reads)}`);
  const changesPosted = edit.events.filter((message) => message.type === 'changes');
  say(`agent: changes events: ${changesPosted.length ? JSON.stringify(changesPosted.map((message) => (message.type === 'changes' ? message.edits : message))) : '(none)'}`);

  // --- f2. undo: the reply's edits revert together, when this build has it ---

  const undoSupported =
    Boolean(edit.end?.messageId) &&
    parseUiMessage({ type: 'undoTurn', messageId: edit.end?.messageId ?? '' }) !== undefined;
  if (!undoSupported) {
    warn('agent: undoTurn is not in this build; the undo assertion is skipped');
  } else {
    check('agent: a changes card was posted for the reply', changesPosted.length > 0, `${changesPosted.length} changes event(s)`);
    if (changesPosted.length === 0) {
      warn('undo: nothing was recorded for this reply, so there is nothing to undo (the write itself failed above)');
    } else {
      const before = messages.length;
      chat.handle({ type: 'undoTurn', messageId: edit.end?.messageId ?? '' });
      const undone = await waitFor(
        () => messages.slice(before).find((message) => message.type === 'changesUndone'),
        30_000
      );
      const undoNotices = messages
        .slice(before)
        .filter((message) => message.type === 'notice')
        .map((message) => (message.type === 'notice' ? message.message : ''));
      let afterUndo: string | undefined;
      try {
        afterUndo = await nodeFs.readFile(notePath, 'utf8');
      } catch {
        afterUndo = undefined;
      }
      check('undo: changesUndone received', Boolean(undone), undoNotices.join(' | ') || 'no changesUndone within 30s');
      check(
        'undo: the file is gone again',
        afterUndo === undefined,
        afterUndo === undefined ? 'file removed' : JSON.stringify(afterUndo)
      );
    }
  }

  // --- g. Agent mode: a shell command through the ZAI terminal ---

  const command = await turn(`Run this exact shell command: echo ${ECHO_OUTPUT}  Then tell me the exact output it printed.`);
  check('command: turn ended', Boolean(command.end));
  check('command: turn ended without error', command.end?.error === undefined, command.end?.error);
  const runs = endsFor(command, ['run_command']);
  check('command: run_command ran', runs.length > 0, toolNames(command));
  say(`command: run_command details: ${JSON.stringify(runs.map(runDetailsFrom))}`);
  const captured = runs.find(
    (end) => !end.isError && runDetailsFrom(end).captured === true && end.result.includes(ECHO_OUTPUT)
  );
  const fallback = runs.find((end) => !end.isError && end.result.includes(NO_CAPTURE_MESSAGE));
  if (captured) {
    say(`command: OUTPUT CAPTURED: ${JSON.stringify(captured.result)}`);
  } else if (fallback) {
    say(`command: FALLBACK (shell integration unavailable in the test host): ${JSON.stringify(fallback.result)}`);
  } else {
    say(`command: NEITHER: ${describeToolEnds(runs)}`);
  }
  check(
    'command: output captured, or the no-capture fallback reported',
    Boolean(captured || fallback),
    describeToolEnds(runs)
  );

  // --- g2. the terminal tool itself, with no model in the way: this settles
  // whether the test host can capture shell output, whatever the model did ---

  const runTool = registry.get('run_command');
  if (!runTool) {
    check('terminal: run_command is registered', false);
  } else {
    const context: ToolContext = {
      workspaceFolders: [workspaceDir],
      trusted: vscode.workspace.isTrusted,
      policy: {
        allowOutsideWorkspace: settings.allowOutsideWorkspace,
        commandDenylist: settings.commandDenylist,
        commandAsklist: settings.commandAsklist,
        secretPatterns: settings.index.secretPatterns,
      },
      token: new vscode.CancellationTokenSource().token,
      log: (message) => log.write(message),
      ui: { ask: async () => undefined, confirm: async () => true, plan: () => undefined, notify: () => undefined },
    };
    const startedAt = Date.now();
    const direct = await runTool.run({ command: `echo ${ECHO_OUTPUT}` }, context);
    const details = runDetailsOf(direct.details);
    say(
      `terminal: direct run_command -> ${JSON.stringify(clip(direct.content, 200))} details=${JSON.stringify(details)} in ${Date.now() - startedAt} ms`
    );
    check(
      'terminal: direct run_command captures the output or reports the fallback',
      details.captured === true ? direct.content.includes(ECHO_OUTPUT) : direct.content.includes(NO_CAPTURE_MESSAGE),
      details.captured === true ? `captured (exit ${details.exitCode})` : 'fallback: shell integration unavailable'
    );
  }

  // --- h. quota, read the way the chat chip reads it ---

  const quota = await quotaReader.read(true);
  say(`quota: ${JSON.stringify(quota)}`);
  check('quota: at least one window', quota.windows.length >= 1, `${quota.windows.length} windows${quota.error ? `, error: ${quota.error}` : ''}`);
  check('quota: level is max', quota.level === 'max', quota.level);

  // --- i. the codebase index ---

  const status = index.status();
  say(`index: ${JSON.stringify(status)}`);
  check('index: at least 2 files', (status.files ?? 0) >= 2, `${status.files ?? 0} files, ${status.chunks ?? 0} chunks, ${status.state}`);
  const hits = await index.search('app function', 5);
  say(`index search "app function": ${hits.map((hit) => `${hit.path}:${hit.lines?.start ?? '?'} (${hit.score.toFixed(2)})`).join(', ') || '(none)'}`);
  check('index: search for "app function" finds a hit', hits.length >= 1 && hits.some((hit) => hit.path.endsWith('app.ts')), `${hits.length} hits`);

  // --- j. the contributed commands execute without throwing ---

  for (const id of ['zai.chat.open', 'zai.chat.openEditor', 'zai.quota.refresh']) {
    try {
      await vscode.commands.executeCommand(id);
      check(`command executes: ${id}`, true);
    } catch (error) {
      check(`command executes: ${id}`, false, messageOf(error));
    }
  }

  // --- k. cleanup ---

  await nodeFs.rm(notePath, { force: true });
  chat.dispose();
  index.dispose();
  log.dispose();
  await nodeFs.rm(tmp, { recursive: true, force: true }).catch(() => undefined);

  // --- the bill ---

  const turns = [ask, edit, command];
  const turnCalls = turns.reduce((sum, item) => sum + item.modelCalls, 0);
  // The first turn of a session is followed by one title call on models.fast.
  const titleCalls = chat.current.title !== 'New chat' ? 1 : 0;
  const tokens = turns.reduce(
    (sum, item) => ({
      prompt: sum.prompt + (item.usage?.usage.promptTokens ?? 0),
      completion: sum.completion + (item.usage?.usage.completionTokens ?? 0),
    }),
    { prompt: 0, completion: 0 }
  );
  say(
    `MODEL CALLS: ${turnCalls + titleCalls} (turns ${turnCalls}: ask ${ask.modelCalls}, agent ${edit.modelCalls}, command ${command.modelCalls}; title ${titleCalls})`
  );
  say(`TOKENS (last usage event per turn): prompt ${tokens.prompt}, completion ${tokens.completion}`);
  if (interactions.length > 0) {
    say(`interactions auto-answered: ${interactions.join(' | ')}`);
  }
}

/** The entry point @vscode/test-electron calls; rejects when any check failed. */
export async function run(): Promise<void> {
  const watchdog = setTimeout(() => {
    report();
    say(`E2E FAIL: the suite exceeded ${WATCHDOG_MS / 1000}s`);
    // Only the test instance of VS Code is this process's parent.
    if (process.ppid > 1) {
      process.kill(process.ppid, 'SIGKILL');
    }
  }, WATCHDOG_MS);
  try {
    await runSuite();
  } catch (error) {
    check('the suite ran to the end', false, messageOf(error));
    say((error instanceof Error ? error.stack : undefined) ?? '');
  } finally {
    clearTimeout(watchdog);
  }
  report();
  if (checks.some((item) => !item.ok)) {
    throw new Error(`E2E FAIL: ${checks.filter((item) => !item.ok).map((item) => item.name).join('; ')}`);
  }
}

function report(): void {
  const failed = checks.filter((item) => !item.ok);
  const passed = checks.length - failed.length;
  for (const warning of warnings) {
    say(`WARN ${warning}`);
  }
  if (failed.length === 0) {
    say(`\nE2E PASS ${passed}/${checks.length}`);
    return;
  }
  say(`\nE2E FAIL ${passed}/${checks.length}`);
  for (const item of failed) {
    say(`  FAIL ${item.name}${item.detail ? ` -- ${item.detail}` : ''}`);
  }
}
