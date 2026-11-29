import { randomUUID } from 'node:crypto';
import * as nodePath from 'node:path';
import * as vscode from 'vscode';
import { runTurn } from '../agent/loop';
import type { Budget } from '../agent/budget';
import type { TurnDeps, TurnEvent, TurnSettings } from '../agent/turn';
import type { CodebaseSearchHit, SessionSearch, SkillSource, ToolPolicy, ToolRegistry, ToolUi } from '../agent/tools';
import type { AgentCatalog, AgentDefinition, HarnessDeps, HarnessEvent, HarnessRuntime, HookRunner, SubagentReport } from '../harness/contract';
import { skillsPromptSection } from '../harness/skills';
import { SubagentManager, subagentMessages, childDeps, type SubagentRun } from '../harness/subagent';
import { isImageAttachment, type ImageDescription, type ImageInput } from '../harness/vision';
import type { AssistantSettings } from '../core/config';
import { requestCompletion, type CancelToken, type ChatMessage } from '../core/glmClient';
import type { Log } from '../core/log';
import type { ApiKeyStore } from '../core/secrets';
import { SessionStore, workspaceStorageKey } from '../core/sessionStore';
import {
  compactionRequest,
  messagesForTurn,
  shouldCompact,
  splitForCompaction,
} from './compaction';
import { expandPrompt, loadCustomPrompts, type CustomPrompt } from './customPrompts';
import {
  diagnosticsAttachment,
  gitDiffAttachment,
  resolveAttachments,
  selectionAttachment,
} from './contextRefs';
import type { ChatState, HostMessage, Offer, SubagentEvent, UiMessage } from './protocol';
import { buildSystemPrompt, type EditorContext } from './prompt';
import { parseFileRefs } from './refs';
import {
  newSession,
  summarize,
  summarizeAll,
  toChatMessages,
  type AssistantMessage,
  type AssistantStep,
  type ChatMode,
  type Session,
  type SessionSummary,
  type UserMessage,
} from './session';
import { formatHelp, parseModeArg, parseModelArg, parseSlash } from './slash';
import type { AttachmentRef, IndexStatus, PlanItem, QuotaInfo, Usage } from './types';
import { collectWorkspaceFacts, type WorkspaceFacts } from './workspaceMap';

/** What the codebase index offers the chat; the index module adapts to this. */
export interface ChatIndexAdapter {
  status(): IndexStatus;
  search(query: string, limit?: number): Promise<unknown[]>;
  rebuild?(): Promise<void>;
  setHints?(hints: readonly string[]): void;
  /** Workspace-relative paths the index holds, for the workspace map's file tree. */
  filePaths?(): string[];
}

export interface ChatServiceDeps {
  settings: () => AssistantSettings;
  apiKey: ApiKeyStore;
  log: Log;
  registry: ToolRegistry;
  store: SessionStore;
  storageUri: vscode.Uri;
  quota?: { read(fresh: boolean): Promise<QuotaInfo | null> };
  index?: ChatIndexAdapter;
  /** The harness around the loop: hooks, sub-agents, skills, past sessions, vision. */
  harness?: ChatHarnessDeps;
  /** The background observer, for the watch switch and its offers. */
  observer?: ChatObserverAdapter;
}

export interface ChatHarnessDeps {
  runtime: HarnessRuntime;
  hooks: HookRunner;
  catalog: AgentCatalog;
  skills?: SkillSource;
  sessions?: SessionSearch;
  describeImages?: (
    images: ImageInput[],
    context: string,
    deps: { baseUrl: string; apiKey: string }
  ) => Promise<ImageDescription[]>;
}

export interface ChatObserverAdapter {
  isEnabled(): boolean;
  watching(): number;
  offersList(): Offer[];
  setEnabled(enabled: boolean): void;
  dismiss(id: string): void;
  dismissAll(): void;
}

export type ChatPanelLike = { post(message: HostMessage): void };

/** The cancellation source a turn owns; `stop()` cancels it. */
export class TurnToken implements CancelToken {
  private cancelled = false;
  private readonly listeners = new Set<() => void>();

  get isCancellationRequested(): boolean {
    return this.cancelled;
  }

  onCancellationRequested(callback: () => void): { dispose(): void } {
    if (this.cancelled) {
      callback();
      return { dispose: () => undefined };
    }
    this.listeners.add(callback);
    return { dispose: () => this.listeners.delete(callback) };
  }

  cancel(): void {
    if (this.cancelled) {
      return;
    }
    this.cancelled = true;
    const listeners = [...this.listeners];
    this.listeners.clear();
    for (const listener of listeners) {
      listener();
    }
  }
}

const KEEP_RECENT_TURNS = 4;

/** A token that never cancels, for hooks that run outside a turn. */
const NEVER_CANCELLED: CancelToken = {
  isCancellationRequested: false,
  onCancellationRequested: () => ({ dispose() {} }),
};

/** The sub-agents a turn can dispatch, for the system prompt. */
function agentsPromptSection(agents: readonly AgentDefinition[]): string {
  return [
    '## Sub-agents',
    'Hand self-contained work to a sub-agent with the dispatch_agent tool. A sub-agent starts with a fresh context, so its prompt must carry everything it needs. With wait=false your reply ends and the chat resumes with its report when it finishes, which suits long tasks.',
    ...agents.map((agent) => `- ${agent.name}: ${agent.description}`),
  ].join('\n');
}

/** Keeps only the lines a `#file:start-end` reference asked for. */
function clipToRange(ref: AttachmentRef): AttachmentRef {
  if (!ref.range || ref.content === undefined) {
    return ref;
  }
  const lines = ref.content.split('\n');
  const start = Math.max(0, ref.range.start.line);
  const end = Math.min(lines.length - 1, ref.range.end.line);
  if (start > end || start >= lines.length) {
    return { ...ref, content: '' };
  }
  return { ...ref, content: lines.slice(start, end + 1).join('\n') };
}

/** "Selection in auth.ts:12-40", for the chip the composer offers when there is a selection. */
function selectionLabel(editor: vscode.TextEditor): string {
  const name = nodePath.basename(editor.document.uri.fsPath);
  const start = editor.selection.start.line + 1;
  const end = editor.selection.end.line + 1;
  return `Selection in ${name}:${start === end ? start : `${start}-${end}`}`;
}
const MAX_TITLE_CHARS = 40;
const MAX_TITLE_INPUT_CHARS = 2_000;
const COMPACT_KEEP_TURNS = 1;

/** Turns index results into the shape the agent loop expects. */
function toHits(results: unknown[]): CodebaseSearchHit[] {
  const hits: CodebaseSearchHit[] = [];
  for (const result of results) {
    if (!result || typeof result !== 'object') {
      continue;
    }
    const record = result as Record<string, unknown>;
    if (typeof record.path !== 'string') {
      continue;
    }
    const range = record.lines as { start?: unknown; end?: unknown } | undefined;
    hits.push({
      path: record.path,
      score: typeof record.score === 'number' ? record.score : 0,
      lines:
        range && typeof range.start === 'number' && typeof range.end === 'number'
          ? { start: range.start, end: range.end }
          : undefined,
      snippet: typeof record.snippet === 'string' ? record.snippet : undefined,
    });
  }
  return hits;
}

function clipText(text: string, maxChars: number): string {
  return text.length > maxChars ? `${text.slice(0, maxChars)}\n[truncated]` : text;
}

function renderSessionMarkdown(session: Session): string {
  const lines: string[] = [`# ${session.title}`, ''];
  lines.push(`- Mode: ${session.mode}`);
  lines.push(`- Model: ${session.model}`);
  lines.push(`- Created: ${new Date(session.createdAt).toISOString()}`, '');
  for (const message of session.messages) {
    if (message.role === 'user') {
      lines.push('## User', '', message.text, '');
      for (const attachment of message.attachments) {
        lines.push(`### Attachment: ${attachment.label}`, '');
        if (attachment.content) {
          lines.push('```', clipText(attachment.content, 4_000), '```', '');
        }
      }
      continue;
    }
    lines.push('## Assistant', '');
    for (const step of message.steps) {
      if (step.text) {
        lines.push(step.text, '');
      }
      for (const call of step.toolCalls) {
        lines.push(`- Tool: ${call.name}(${clipText(call.args, 500).replace(/\n/g, ' ')})`);
        if (call.result) {
          lines.push('', '```', clipText(call.result, 2_000), '```', '');
        }
      }
    }
    if (message.error) {
      lines.push(`> Error: ${message.error}`, '');
    }
  }
  return `${lines.join('\n').trimEnd()}\n`;
}

/**
 * The host side of the chat: sessions, slash commands, context and the turn
 * loop, all tied to the webview protocol.
 */
export class ChatService {
  private panel: ChatPanelLike | undefined;
  private session: Session;
  private sessions: Session[] = [];
  private summaries: SessionSummary[] = [];
  private loaded = false;
  private loading: Promise<void> | undefined;
  private busy = false;
  private token: TurnToken | undefined;
  private readonly compactionSummaries = new Map<string, string>();
  private readonly questionWaiters = new Map<string, (answer: string | undefined) => void>();
  private readonly confirmWaiters = new Map<string, (ok: boolean) => void>();
  /** How to revert each reply's edits, by assistant message id; dropped once used or when the session changes. */
  private readonly undoByMessage = new Map<string, () => Promise<void>>();
  private plan: PlanItem[] = [];
  private quota: QuotaInfo | null = null;
  private apiKeySet = false;
  private customPrompts: CustomPrompt[] = [];
  private customKey: string | undefined;
  private facts: WorkspaceFacts | undefined;
  private factsKey: string | undefined;
  private hints: string[] = [];
  /** Sub-agents of the running turn; background children may outlive it. */
  private turnSubagents: SubagentManager | undefined;
  private readonly backgroundAgents = new Set<string>();
  private readonly pendingReports: SubagentReport[] = [];
  /** Context a SessionStart hook asked to add to every turn. */
  private sessionStartContext: string | undefined;

  constructor(private readonly deps: ChatServiceDeps) {
    const settings = deps.settings();
    this.session = newSession('ask', settings.models.chat);
  }

  /** The session the chat is showing, for commands that act on it. */
  get current(): Session {
    return this.session;
  }

  attach(panel: ChatPanelLike): void {
    this.panel = panel;
  }

  handle(message: UiMessage): void {
    switch (message.type) {
      case 'ready':
        void this.open();
        break;
      case 'send':
        void this.send(message.text, message.attachments);
        break;
      case 'stop':
        this.stop();
        break;
      case 'newSession':
        void this.newSession();
        break;
      case 'openSession':
        void this.openSession(message.id);
        break;
      case 'deleteSession':
        void this.deleteSession(message.id);
        break;
      case 'renameSession':
        void this.renameSession(message.id, message.title);
        break;
      case 'setMode':
        void this.setMode(message.mode);
        break;
      case 'setModel':
        void this.setModel(message.model);
        break;
      case 'pickFile':
        void this.pickFile();
        break;
      case 'requestApiKey':
        void vscode.commands.executeCommand('zaiAutocomplete.setApiKey');
        break;
      case 'answer':
        this.resolveQuestion(message.id, message.text);
        break;
      case 'confirmReply':
        this.resolveConfirm(message.id, message.ok);
        break;
      case 'undoTurn':
        void this.undoTurn(message.messageId);
        break;
      case 'openFile':
        void this.openFile(message.path, message.line);
        break;
      case 'exportSession':
        void this.exportById(message.id);
        break;
      case 'refreshQuota':
        void this.refreshQuota();
        break;
      case 'rebuildIndex':
        void this.rebuildIndex();
        break;
      case 'offerAct':
        void this.actOnOffer(message.id, message.action);
        break;
      case 'setWatch':
        this.deps.observer?.setEnabled(message.enabled);
        break;
      case 'openSettings':
        void vscode.commands.executeCommand('workbench.action.openSettings', 'zaiAutocomplete');
        break;
      case 'openDiff':
        void this.openDiff(message.path, message.content);
        break;
    }
  }

  /** A proposed file beside the real one: the proposal goes to a scratch file under global storage. */
  private async openDiff(path: string, content: string): Promise<void> {
    try {
      const original = vscode.Uri.file(path);
      const scratchDir = vscode.Uri.joinPath(this.deps.storageUri, 'diffs');
      await vscode.workspace.fs.createDirectory(scratchDir);
      const proposed = vscode.Uri.joinPath(
        scratchDir,
        `${nodePath.basename(path)}.${Date.now()}.proposed${nodePath.extname(path)}`
      );
      await vscode.workspace.fs.writeFile(proposed, Buffer.from(content, 'utf8'));
      await vscode.commands.executeCommand(
        'vscode.diff',
        original,
        proposed,
        `${nodePath.basename(path)} (proposed)`,
        { preview: true }
      );
    } catch (err) {
      this.logError('could not open the diff', err);
      this.post({ type: 'notice', message: 'Could not open the diff for that file.', level: 'error' });
    }
  }

  /** Apply an offer as a new Agent turn, or put it away. */
  private async actOnOffer(id: string | undefined, action: 'apply' | 'dismiss' | 'dismissAll'): Promise<void> {
    const observer = this.deps.observer;
    if (!observer) {
      return;
    }
    if (action === 'dismissAll') {
      observer.dismissAll();
      this.postState();
      return;
    }
    const offer = id ? observer.offersList().find((candidate) => candidate.id === id) : undefined;
    if (!offer) {
      return;
    }
    if (action === 'dismiss') {
      observer.dismiss(offer.id);
      this.postState();
      return;
    }
    observer.dismiss(offer.id);
    await this.setMode('agent');
    const attachments: AttachmentRef[] = offer.path
      ? [
          {
            kind: 'file',
            label: `${offer.path}${offer.line ? `:${offer.line}` : ''}`,
            path: offer.path,
            range: offer.line
              ? {
                  start: { line: offer.line - 1, character: 0 },
                  end: { line: offer.line - 1, character: 0 },
                }
              : undefined,
          },
        ]
      : [];
    const suggestion = offer.suggestion ? `\n\nSuggested change:\n\`\`\`\n${offer.suggestion}\n\`\`\`` : '';
    await this.send(
      `Apply this suggestion from the background reviewer.\n\n**${offer.title}**\n${offer.detail}${suggestion}\n\nMake the smallest correct change and verify it.`,
      attachments
    );
  }

  /** Ensures a session exists, posts the state, and starts the lazy pieces. */
  async open(): Promise<void> {
    await this.ensureLoaded();
    await this.refreshApiKeyFlag();
    if (this.sessionStartContext === undefined) {
      await this.fireHook('SessionStart', this.session);
    }
    this.postState();
    void this.refreshQuota();
    void this.loadCustomCommands();
    this.refreshHints();
  }

  /** The SessionStart hook runs once per open; its context rides along on every turn. */
  private async fireHook(event: 'SessionStart' | 'PreCompact', session: Session): Promise<void> {
    const hooks = this.deps.harness?.hooks;
    if (!hooks) {
      return;
    }
    try {
      const decision = await hooks.run(
        event,
        { event, sessionId: session.id, cwd: this.workspaceFolders()[0] ?? '' },
        NEVER_CANCELLED
      );
      if (event === 'SessionStart') {
        this.sessionStartContext = decision.context;
      }
    } catch (err) {
      this.logError(`${event} hook failed`, err);
    }
  }

  postState(): void {
    const state: ChatState = {
      session: this.session,
      sessions: this.summaries,
      mode: this.session.mode,
      model: this.session.model,
      models: this.modelOptions(),
      apiKeySet: this.apiKeySet,
      trusted: vscode.workspace.isTrusted,
      quota: this.quota,
      index: this.indexStatus(),
      customCommands: this.customPrompts.map((prompt) => prompt.name),
      busy: this.busy,
    };
    const observer = this.deps.observer;
    if (observer) {
      state.watch = observer.isEnabled();
      state.watching = observer.watching();
      state.offers = observer.offersList();
    }
    const active = vscode.window.activeTextEditor;
    if (active) {
      const errors = vscode.languages
        .getDiagnostics(active.document.uri)
        .filter((diagnostic) => diagnostic.severity === vscode.DiagnosticSeverity.Error).length;
      state.activeFileDiagnostics = errors;
      const range = active.selection;
      state.selection =
        range && !range.isEmpty
          ? { path: active.document.uri.fsPath, label: selectionLabel(active) }
          : null;
    }
    this.post({ type: 'state', state });
  }

  async send(
    text: string,
    attachments: readonly AttachmentRef[] = [],
    origin: 'user' | 'subagent' | 'system' = 'user'
  ): Promise<void> {
    const trimmed = text.trim();
    if (!trimmed) {
      return;
    }
    if (trimmed.startsWith('/') && (await this.handleSlash(trimmed))) {
      return;
    }
    await this.runUserTurn(trimmed, attachments, origin);
  }

  stop(): void {
    this.token?.cancel();
    this.turnSubagents?.cancelAll();
    this.backgroundAgents.clear();
  }

  async newSession(): Promise<void> {
    this.stop();
    await this.ensureLoaded();
    const settings = this.settings();
    this.session = newSession(this.session.mode, this.modeDefaultModel(this.session.mode, settings));
    this.undoByMessage.clear();
    this.postState();
  }

  async openSession(id: string): Promise<void> {
    await this.ensureLoaded();
    if (id === this.session.id) {
      this.postState();
      return;
    }
    this.stop();
    // The other session's replies are no longer on screen, and their cards go with them.
    this.undoByMessage.clear();
    const known = this.sessions.find((session) => session.id === id);
    if (known) {
      this.session = known;
    } else {
      const all = await this.deps.store.load();
      this.sessions = all;
      this.summaries = summarizeAll(all);
      const found = all.find((session) => session.id === id);
      if (found) {
        this.session = found;
      }
    }
    this.postState();
  }

  async deleteSession(id: string): Promise<void> {
    await this.ensureLoaded();
    try {
      await this.deps.store.delete(id);
    } catch (err) {
      this.logError('could not delete the session', err);
    }
    this.sessions = this.sessions.filter((session) => session.id !== id);
    this.summaries = this.summaries.filter((summary) => summary.id !== id);
    this.compactionSummaries.delete(id);
    if (this.session.id === id) {
      this.stop();
      const settings = this.settings();
      this.session = newSession(this.session.mode, this.modeDefaultModel(this.session.mode, settings));
      this.undoByMessage.clear();
    }
    this.postState();
  }

  async renameSession(id: string, title: string): Promise<void> {
    await this.ensureLoaded();
    const clean = title.trim();
    if (!clean) {
      return;
    }
    const index = this.summaries.findIndex((summary) => summary.id === id);
    if (index >= 0) {
      this.summaries[index] = { ...this.summaries[index], title: clean };
    }
    const stored = this.sessions.find((session) => session.id === id);
    if (stored) {
      stored.title = clean;
      stored.updatedAt = Date.now();
      await this.persist(stored);
    }
    if (this.session.id === id) {
      this.session.title = clean;
      this.session.updatedAt = Date.now();
    }
    this.postState();
  }

  async setMode(mode: ChatMode): Promise<void> {
    await this.ensureLoaded();
    const settings = this.settings();
    const previousDefault = this.modeDefaultModel(this.session.mode, settings);
    this.session.mode = mode;
    if (!this.session.model || this.session.model === previousDefault) {
      this.session.model = this.modeDefaultModel(mode, settings);
    }
    await this.persist(this.session);
    this.postState();
  }

  async setModel(model: string): Promise<void> {
    await this.ensureLoaded();
    const clean = model.trim();
    if (!clean) {
      return;
    }
    this.session.model = clean;
    await this.persist(this.session);
    this.postState();
    this.post({ type: 'notice', message: `Model set to ${clean}.`, level: 'info' });
  }

  async pickFile(): Promise<void> {
    const folders = this.workspaceFolders();
    const picked = await vscode.window.showOpenDialog({
      canSelectMany: false,
      openLabel: 'Attach',
      defaultUri: folders[0] ? vscode.Uri.file(folders[0]) : undefined,
    });
    if (!picked || picked.length === 0) {
      return;
    }
    const uri = picked[0];
    const inside = folders.some((folder) => {
      const root = folder.endsWith('/') ? folder : `${folder}/`;
      return uri.fsPath === folder || uri.fsPath.startsWith(root);
    });
    if (!inside) {
      this.post({ type: 'notice', message: 'Pick a file inside the workspace.', level: 'warning' });
      return;
    }
    const settings = this.settings();
    const refs = await resolveAttachments(
      [{ kind: 'file', label: nodePath.basename(uri.fsPath), path: uri.fsPath }],
      this.attachmentDeps(settings)
    );
    this.post({ type: 'attachment', attachment: refs[0] });
  }

  async exportSession(id: string): Promise<string | undefined> {
    await this.ensureLoaded();
    const session =
      this.sessions.find((candidate) => candidate.id === id) ??
      (this.session.id === id ? this.session : undefined);
    if (!session) {
      return undefined;
    }
    try {
      const directory = vscode.Uri.joinPath(this.deps.storageUri, 'exports');
      await vscode.workspace.fs.createDirectory(directory);
      const file = vscode.Uri.joinPath(directory, `${session.id}.md`);
      await vscode.workspace.fs.writeFile(file, Buffer.from(renderSessionMarkdown(session), 'utf8'));
      return file.fsPath;
    } catch (err) {
      this.logError('could not export the session', err);
      return undefined;
    }
  }

  async refreshQuota(): Promise<void> {
    if (!this.deps.quota) {
      return;
    }
    try {
      this.quota = await this.deps.quota.read(true);
    } catch (err) {
      this.logError('quota refresh failed', err);
      this.quota = {
        scope: 'personal',
        windows: [],
        checkedAt: new Date().toISOString(),
        error: err instanceof Error ? err.message : String(err),
      };
    }
    this.post({ type: 'quota', quota: this.quota });
    this.postState();
  }

  async rebuildIndex(): Promise<void> {
    const index = this.deps.index;
    if (!index) {
      this.post({ type: 'notice', message: 'The codebase index is off.', level: 'warning' });
      return;
    }
    if (!index.rebuild) {
      this.post({ type: 'notice', message: 'This index cannot be rebuilt from here.', level: 'warning' });
      return;
    }
    try {
      await index.rebuild();
      this.post({ type: 'indexStatus', status: this.indexStatus() });
      this.post({ type: 'notice', message: 'Index rebuilt.', level: 'info' });
      this.postState();
    } catch (err) {
      this.post({
        type: 'notice',
        message: `Index rebuild failed: ${err instanceof Error ? err.message : String(err)}`,
        level: 'error',
      });
    }
  }

  dispose(): void {
    this.stop();
    this.turnSubagents?.cancelAll();
    for (const id of [...this.questionWaiters.keys()]) {
      this.resolveQuestion(id, undefined);
    }
    for (const id of [...this.confirmWaiters.keys()]) {
      this.resolveConfirm(id, false);
    }
    this.panel = undefined;
  }

  private settings(): AssistantSettings {
    return this.deps.settings();
  }

  private post(message: HostMessage): void {
    this.panel?.post(message);
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) {
      return;
    }
    this.loading ??= (async () => {
      try {
        this.sessions = await this.deps.store.load();
        this.summaries = summarizeAll(this.sessions);
        if (this.sessions[0]) {
          this.session = this.sessions[0];
        }
      } catch (err) {
        this.logError('could not load sessions', err);
      } finally {
        this.loaded = true;
        this.loading = undefined;
      }
    })();
    await this.loading;
  }

  private async refreshApiKeyFlag(): Promise<void> {
    try {
      this.apiKeySet = Boolean(await this.deps.apiKey.get());
    } catch {
      this.apiKeySet = false;
    }
  }

  private modelOptions(): string[] {
    const { models } = this.settings();
    const offered = [models.fast, models.chat, models.agent, 'glm-5.4', 'glm-5.3', 'glm-5.3-flash'];
    if (this.session.model && !offered.includes(this.session.model)) {
      offered.unshift(this.session.model);
    }
    return [...new Set(offered.filter((model) => typeof model === 'string' && model.length > 0))];
  }

  private modeDefaultModel(mode: ChatMode, settings: AssistantSettings): string {
    return mode === 'agent' ? settings.models.agent : settings.models.chat;
  }

  private indexStatus(): IndexStatus {
    return this.deps.index?.status() ?? { state: 'off', semantic: false };
  }

  private describeIndex(): string {
    const status = this.indexStatus();
    const parts = [`state: ${status.state}`];
    if (status.files !== undefined) {
      parts.push(`files: ${status.files}`);
    }
    if (status.chunks !== undefined) {
      parts.push(`chunks: ${status.chunks}`);
    }
    parts.push(`semantic: ${status.semantic ? 'on' : 'off'}`);
    if (status.message) {
      parts.push(status.message);
    }
    return `Codebase index — ${parts.join(', ')}. Use /index rebuild to rebuild.`;
  }

  private workspaceFolders(): string[] {
    return vscode.workspace.workspaceFolders?.map((folder) => folder.uri.fsPath) ?? [];
  }

  private async workspaceFacts(settings: AssistantSettings): Promise<WorkspaceFacts | undefined> {
    const folders = (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri);
    // The index's file count is part of the key, so the tree fills in once the index is ready.
    const index = this.deps.index;
    const key = `${workspaceStorageKey(folders.map((folder) => folder.fsPath))}:${settings.index.exclude.join(',')}:${index?.status().files ?? 0}`;
    if (this.facts && this.factsKey === key) {
      return this.facts;
    }
    try {
      const listFiles = index?.filePaths ? () => index.filePaths!() : undefined;
      this.facts = await collectWorkspaceFacts(folders, {
        exclude: settings.index.exclude,
        listFiles,
      });
      this.factsKey = key;
    } catch (err) {
      this.logError('could not collect workspace facts', err);
    }
    return this.facts;
  }

  private async loadCustomCommands(): Promise<void> {
    const folders = this.workspaceFolders();
    const key = workspaceStorageKey(folders);
    if (this.customKey === key) {
      return;
    }
    try {
      this.customPrompts = await loadCustomPrompts(folders);
      this.customKey = key;
    } catch (err) {
      this.logError('could not load custom prompts', err);
    }
    this.postState();
  }

  private async ensureCustomPrompts(): Promise<void> {
    if (!this.customKey) {
      await this.loadCustomCommands();
    }
  }

  private refreshHints(): void {
    const hints = (vscode.window.visibleTextEditors ?? []).map((editor) => editor.document.uri.fsPath);
    if (hints.length === this.hints.length && hints.every((hint, i) => hint === this.hints[i])) {
      return;
    }
    this.hints = hints;
    this.deps.index?.setHints?.(hints);
  }

  private editorContext(): EditorContext {
    const editors = vscode.window.visibleTextEditors ?? [];
    const openFiles = editors.map((editor) => ({
      path: editor.document.uri.fsPath,
      languageId: editor.document.languageId,
    }));
    const active = vscode.window.activeTextEditor;
    if (!active) {
      return { openFiles };
    }
    const selection = selectionAttachment(active);
    return {
      openFiles,
      active: {
        path: active.document.uri.fsPath,
        languageId: active.document.languageId,
        selection: selection?.content,
        cursorLine: active.selection.active.line + 1,
      },
    };
  }

  private async buildMessages(session: Session, settings: AssistantSettings): Promise<ChatMessage[]> {
    const summary = this.compactionSummaries.get(session.id);
    const history = messagesForTurn(session, summary, KEEP_RECENT_TURNS);
    const facts = await this.workspaceFacts(settings);
    let system = buildSystemPrompt({
      facts,
      editor: this.editorContext(),
      diagnosticsSummary: diagnosticsAttachment()?.content,
      mode: session.mode,
      customCommands: this.customPrompts.map((prompt) => prompt.name),
      date: new Date().toISOString().slice(0, 10),
      os: process.platform,
    });
    const harness = this.deps.harness;
    if (harness) {
      if (harness.skills) {
        system += `\n\n${skillsPromptSection(harness.skills.list(), harness.skills.loaded())}`;
      }
      const agents = harness.catalog.list();
      if (agents.length > 0) {
        system += `\n\n${agentsPromptSection(agents)}`;
      }
    }
    if (this.sessionStartContext) {
      system += `\n\n## Session context\n${this.sessionStartContext}`;
    }
    return [{ role: 'system', content: system }, ...history];
  }

  private async runUserTurn(
    text: string,
    attachments: readonly AttachmentRef[],
    origin: 'user' | 'subagent' | 'system' = 'user'
  ): Promise<void> {
    if (this.busy) {
      return;
    }
    // Claim the turn before the first await so two quick sends cannot both start.
    this.busy = true;
    const token = new TurnToken();
    this.token = token;
    const messageId = randomUUID();
    let session = this.session;
    try {
      await this.ensureLoaded();
      session = this.session;
      const settings = this.settings();
      const apiKey = await this.deps.apiKey.get();
      this.apiKeySet = Boolean(apiKey);
      if (!apiKey) {
        this.post({
          type: 'notice',
          message: 'No API key. Run "ZAI: Set API Key" and try again.',
          level: 'warning',
        });
        this.postState();
        return;
      }

      // `#src/app.ts:12-40` tokens become file attachments; images become descriptions the model can read.
      const parsed = origin === 'user' ? parseFileRefs(text) : undefined;
      const refs = [...attachments, ...(parsed?.refs.map((entry) => entry.ref) ?? [])];
      const described = await this.describeImagesIfNeeded(refs, parsed?.text ?? text, settings, apiKey);
      const resolved = await this.resolveAttachments(described, settings);
      const user: UserMessage = {
        id: randomUUID(),
        role: 'user',
        origin,
        text: parsed?.text ?? text,
        attachments: resolved,
        createdAt: Date.now(),
      };
      session.messages.push(user);
      session.updatedAt = Date.now();
      await this.persist(session);
      this.post({ type: 'turnStart', message: user });

      await this.maybeCompact(session, settings, token);
      const messages = await this.buildMessages(session, settings);
      const outcome = this.deps.harness
        ? await this.runHarnessTurn(messages, session, settings, apiKey, token, messageId)
        : await runTurn(messages, this.turnDeps(session, settings, apiKey, token, messageId));
      if (outcome.undoEdits) {
        this.undoByMessage.set(messageId, outcome.undoEdits);
      }

      this.recordAssistant(session, messageId, outcome.steps, outcome.usage, outcome.error, outcome.cancelled);
      await this.persist(session);
      this.post({
        type: 'turnEnd',
        messageId,
        error: outcome.error,
        cancelled: outcome.cancelled,
      });
      await this.maybeTitle(session);
    } catch (err) {
      const cancelled = token.isCancellationRequested;
      const message = err instanceof Error ? err.message : String(err);
      this.logError('turn failed', err);
      this.recordAssistant(session, messageId, [], {}, cancelled ? undefined : message, cancelled);
      await this.persist(session);
      this.post({ type: 'turnEnd', messageId, error: cancelled ? undefined : message, cancelled });
    } finally {
      if (this.token === token) {
        this.token = undefined;
      }
      this.busy = false;
      this.postState();
      void this.drainPendingReports();
    }
  }

  private recordAssistant(
    session: Session,
    messageId: string,
    steps: AssistantStep[],
    usage: Usage,
    error: string | undefined,
    cancelled: boolean
  ): void {
    const assistant: AssistantMessage = {
      id: messageId,
      role: 'assistant',
      steps,
      model: session.model,
      mode: session.mode,
      createdAt: Date.now(),
    };
    if (usage.promptTokens !== undefined || usage.completionTokens !== undefined) {
      assistant.usage = usage;
    }
    if (error) {
      assistant.error = error;
    }
    if (cancelled) {
      assistant.cancelled = true;
    }
    session.messages.push(assistant);
    session.updatedAt = Date.now();
  }

  private turnDeps(
    session: Session,
    settings: AssistantSettings,
    apiKey: string,
    token: TurnToken,
    messageId: string
  ): TurnDeps {
    const mode = session.mode;
    const turnSettings: TurnSettings = {
      baseUrl: settings.baseUrl,
      model: session.model || this.modeDefaultModel(mode, settings),
      thinking: mode === 'agent' ? settings.thinking.agent : settings.thinking.ask,
      temperature: settings.temperature,
      maxTokens: settings.maxTokens,
      timeoutMs: settings.timeoutMs,
      mode,
    };
    const policy: ToolPolicy = {
      allowOutsideWorkspace: settings.allowOutsideWorkspace,
      commandDenylist: settings.commandDenylist,
      commandAsklist: settings.commandAsklist,
      secretPatterns: settings.index.secretPatterns,
    };
    const budget: Budget = {
      maxSteps: settings.maxSteps,
      contextTokens: settings.contextBudgetTokens,
      maxToolResultChars: settings.maxToolResultChars,
    };
    const index = this.deps.index;
    return {
      settings: turnSettings,
      messageId,
      registry: this.deps.registry,
      policy,
      budget,
      apiKey,
      token,
      workspaceFolders: this.workspaceFolders(),
      trusted: vscode.workspace.isTrusted,
      index: index
        ? {
            search: async (query: string, limit?: number) => toHits(await index.search(query, limit)),
          }
        : undefined,
      ui: this.toolUi(),
      log: (message) => this.deps.log.write(message),
      onEvent: (event) => this.onTurnEvent(event),
    };
  }

  /** The turn on the harness: hooks around it and its tools, sub-agents it may hand work to. */
  private async runHarnessTurn(
    messages: ChatMessage[],
    session: Session,
    settings: AssistantSettings,
    apiKey: string,
    token: TurnToken,
    messageId: string
  ) {
    const harness = this.deps.harness;
    if (!harness) {
      throw new Error('harness not configured');
    }
    const loopDeps = this.turnDeps(session, settings, apiKey, token, messageId);
    const base: HarnessDeps = {
      messageId,
      sessionId: session.id,
      cwd: this.workspaceFolders()[0] ?? '',
      settings: loopDeps.settings,
      registry: loopDeps.registry,
      policy: loopDeps.policy,
      budget: loopDeps.budget,
      apiKey,
      token,
      workspaceFolders: loopDeps.workspaceFolders,
      trusted: loopDeps.trusted,
      index: loopDeps.index,
      ui: loopDeps.ui,
      log: (message) => this.deps.log.write(message),
      hooks: harness.hooks,
      onEvent: (event) => this.onHarnessEvent(event),
      skills: harness.skills,
      sessions: harness.sessions,
    };
    // Children run on the same hook-aware runtime, with the agent's own tools, model and budget.
    const runChild: SubagentRun = (args) =>
      harness.runtime.run(
        subagentMessages(args.agent, args.prompt, args.history),
        childDeps(base, args.agent, args)
      );
    const manager = new SubagentManager({
      catalog: harness.catalog,
      runChild,
      hooks: harness.hooks,
      onEvent: (event) => this.onHarnessEvent(event),
      log: (message) => this.deps.log.write(message),
      sessionId: session.id,
      cwd: base.cwd,
      token,
    });
    base.subagents = manager;
    this.turnSubagents = manager;
    manager.onReport((report) => void this.onSubagentReport(report));
    return harness.runtime.run(messages, base);
  }

  /** Harness events: turn events as before, plus hooks and sub-agents as their own messages. */
  private onHarnessEvent(event: HarnessEvent): void {
    switch (event.type) {
      case 'hook':
        this.post({ type: 'hookEvent', event: event.event, status: event.status, detail: event.detail });
        return;
      case 'subagentStart':
        if (!event.wait) {
          this.backgroundAgents.add(event.agentId);
        }
        this.post({
          type: 'subagentStart',
          agentId: event.agentId,
          name: event.name,
          prompt: event.prompt,
          wait: event.wait,
        });
        return;
      case 'subagentEnd':
        this.post({
          type: 'subagentEnd',
          agentId: event.agentId,
          name: event.name,
          report: event.report,
          cancelled: event.cancelled,
          error: event.error,
        });
        return;
      case 'subagentProgress': {
        const inner = event.event;
        if (
          inner.type === 'assistantStart' ||
          inner.type === 'textDelta' ||
          inner.type === 'reasoningDelta' ||
          inner.type === 'toolStart' ||
          inner.type === 'toolEnd'
        ) {
          const mapped: SubagentEvent = { ...inner } as SubagentEvent;
          this.post({ type: 'subagentProgress', agentId: event.agentId, name: event.name, event: mapped });
        } else if (inner.type === 'notice') {
          this.post({ type: 'notice', message: `[${event.name}] ${inner.message}`, level: inner.level });
        } else if (inner.type === 'error') {
          this.post({ type: 'notice', message: `[${event.name}] ${inner.message}`, level: 'error' });
        }
        return;
      }
      default:
        this.onTurnEvent(event);
    }
  }

  /** A background sub-agent finished: the chat resumes with its report as the next user-side message. */
  private async onSubagentReport(report: SubagentReport): Promise<void> {
    if (!this.backgroundAgents.delete(report.agentId)) {
      return;
    }
    if (this.busy) {
      this.pendingReports.push(report);
      return;
    }
    if (report.cancelled || !report.report.trim()) {
      this.post({
        type: 'notice',
        message: report.cancelled
          ? `Sub-agent "${report.name}" was cancelled.`
          : `Sub-agent "${report.name}" finished without a report.`,
        level: 'info',
      });
      return;
    }
    await this.send(`[Sub-agent "${report.name}" finished]\n\n${report.report}`, [], 'subagent');
  }

  private async drainPendingReports(): Promise<void> {
    while (this.pendingReports.length > 0 && !this.busy) {
      const next = this.pendingReports.shift();
      if (next) {
        await this.onSubagentReport(next);
      }
    }
  }

  /** Images become text the (text-only) chat model can read; the picture stays for the UI. */
  private async describeImagesIfNeeded(
    refs: readonly AttachmentRef[],
    context: string,
    settings: AssistantSettings,
    apiKey: string
  ): Promise<AttachmentRef[]> {
    const describe = this.deps.harness?.describeImages;
    const images = refs.filter((ref) => isImageAttachment(ref));
    if (!describe || images.length === 0) {
      return [...refs];
    }
    const inputs: ImageInput[] = images.map((ref) => ({ name: ref.label, dataUrl: ref.content ?? '' }));
    let descriptions: ImageDescription[] = [];
    try {
      descriptions = await describe(inputs, context, { baseUrl: settings.baseUrl, apiKey });
    } catch (err) {
      this.logError('image description failed', err);
    }
    let index = 0;
    return refs.map((ref) => {
      if (!isImageAttachment(ref)) {
        return ref;
      }
      const description = descriptions[index++];
      const text = description
        ? description.error
          ? `[image ${ref.label}: could not be described: ${description.error}]`
          : description.description
        : `[image ${ref.label}: could not be described]`;
      return { ...ref, preview: ref.content, content: text };
    });
  }

  private toolUi(): ToolUi {
    return {
      ask: (question, options) => this.ask(question, options),
      confirm: (message) => this.confirm(message),
      plan: (items) => this.setPlan(items),
      notify: (message, level) => this.post({ type: 'notice', message, level: level ?? 'info' }),
    };
  }

  private ask(question: string, options?: readonly string[]): Promise<string | undefined> {
    const id = randomUUID();
    return new Promise((resolve) => {
      this.questionWaiters.set(id, resolve);
      this.post({ type: 'question', id, question, options: options ? [...options] : undefined });
    });
  }

  private confirm(message: string): Promise<boolean> {
    const id = randomUUID();
    return new Promise((resolve) => {
      this.confirmWaiters.set(id, resolve);
      this.post({ type: 'confirmRequest', id, message });
    });
  }

  private setPlan(items: readonly PlanItem[]): void {
    this.plan = items.map((item) => ({ ...item }));
    this.post({ type: 'plan', items: this.plan });
  }

  private resolveQuestion(id: string, answer: string | undefined): void {
    const waiter = this.questionWaiters.get(id);
    this.questionWaiters.delete(id);
    this.post({ type: 'questionResolved', id });
    waiter?.(answer);
  }

  private resolveConfirm(id: string, ok: boolean): void {
    const waiter = this.confirmWaiters.get(id);
    this.confirmWaiters.delete(id);
    this.post({ type: 'confirmResolved', id });
    waiter?.(ok);
  }

  /**
   * Reverts every edit of one reply as the chat asks, then tells the webview so
   * the card under the reply goes away. The undo is claimed before it runs, so
   * a second request cannot replay it; every path answers with a notice.
   */
  private async undoTurn(messageId: string): Promise<void> {
    if (this.busy) {
      this.post({
        type: 'notice',
        message: 'Wait for the reply to finish before undoing its changes.',
        level: 'warning',
      });
      return;
    }
    const undo = this.undoByMessage.get(messageId);
    this.undoByMessage.delete(messageId);
    if (!undo) {
      this.post({ type: 'changesUndone', messageId });
      this.post({ type: 'notice', message: 'Nothing to undo for that reply.', level: 'warning' });
      return;
    }
    try {
      await undo();
    } catch (err) {
      this.logError('could not undo the reply', err);
      this.post({ type: 'changesUndone', messageId });
      this.post({
        type: 'notice',
        message: `Could not revert the changes: ${err instanceof Error ? err.message : String(err)}`,
        level: 'error',
      });
      return;
    }
    this.post({ type: 'changesUndone', messageId });
    this.post({ type: 'notice', message: 'Reverted the changes of that reply.', level: 'info' });
  }

  private onTurnEvent(event: TurnEvent): void {
    switch (event.type) {
      case 'assistantStart':
        this.post(event);
        break;
      case 'textDelta':
        this.post(event);
        break;
      case 'reasoningDelta':
        this.post(event);
        break;
      case 'toolStart':
        this.post(event);
        break;
      case 'toolEnd':
        this.post({
          type: 'toolEnd',
          messageId: event.messageId,
          stepIndex: event.stepIndex,
          callId: event.callId,
          result: event.result,
          isError: event.isError,
          details: event.details,
        });
        break;
      case 'usage':
        this.post({ type: 'usage', messageId: event.messageId, usage: event.usage });
        break;
      case 'edits':
        this.post({ type: 'changes', messageId: event.messageId, edits: event.edits });
        break;
      case 'notice':
        this.post({ type: 'notice', message: event.message, level: event.level });
        break;
      case 'error':
        this.post({ type: 'notice', message: event.message, level: 'error' });
        break;
      case 'assistantEnd':
        break;
    }
  }

  private async resolveAttachments(
    refs: readonly AttachmentRef[],
    settings: AssistantSettings
  ): Promise<AttachmentRef[]> {
    const out: AttachmentRef[] = [];
    const files: AttachmentRef[] = [];
    for (const ref of refs) {
      if (ref.content !== undefined) {
        out.push(ref);
        continue;
      }
      if (ref.kind === 'file') {
        files.push(ref);
        continue;
      }
      if (ref.kind === 'selection') {
        const editor = vscode.window.activeTextEditor;
        const selection = editor ? selectionAttachment(editor) : undefined;
        out.push({ ...ref, content: selection?.content ?? 'No active editor selection.' });
        continue;
      }
      if (ref.kind === 'diagnostics') {
        const diagnostics = diagnosticsAttachment(ref.path ? vscode.Uri.file(ref.path) : undefined);
        out.push({ ...ref, content: diagnostics?.content ?? 'No diagnostics.' });
        continue;
      }
      if (ref.kind === 'git') {
        const git = await gitDiffAttachment(settings.maxToolResultChars * 3);
        out.push({ ...ref, content: git?.content ?? 'No git changes.' });
        continue;
      }
      out.push(ref);
    }
    if (files.length > 0) {
      out.push(...(await resolveAttachments(files, this.attachmentDeps(settings))).map(clipToRange));
    }
    return out;
  }

  private attachmentDeps(settings: AssistantSettings) {
    return {
      readFile: async (path: string) => vscode.workspace.fs.readFile(vscode.Uri.file(path)),
      stat: async (path: string) => {
        const info = await vscode.workspace.fs.stat(vscode.Uri.file(path));
        return { size: info.size };
      },
      maxChars: settings.maxToolResultChars,
      secretPatterns: settings.index.secretPatterns,
      workspaceFolders: this.workspaceFolders(),
    };
  }

  private async maybeCompact(session: Session, settings: AssistantSettings, token: CancelToken): Promise<void> {
    if (!shouldCompact(toChatMessages(session), settings.contextBudgetTokens)) {
      return;
    }
    const { older } = splitForCompaction(session, KEEP_RECENT_TURNS);
    if (older.length === 0) {
      return;
    }
    await this.fireHook('PreCompact', session);
    const previous = this.compactionSummaries.get(session.id);
    const summary = await this.summarizeMessages(older, previous, settings, token);
    if (summary) {
      this.compactionSummaries.set(session.id, summary);
      this.deps.log.write(`chat: compacted ${older.length} messages`);
    }
  }

  private async compactNow(): Promise<void> {
    await this.ensureLoaded();
    const session = this.session;
    if (session.messages.length === 0) {
      this.post({ type: 'notice', message: 'Nothing to compact yet.', level: 'info' });
      return;
    }
    const { older } = splitForCompaction(session, COMPACT_KEEP_TURNS);
    if (older.length === 0) {
      this.post({ type: 'notice', message: 'Nothing older than the current turn to compact.', level: 'info' });
      return;
    }
    const settings = this.settings();
    const apiKey = await this.deps.apiKey.get();
    if (!apiKey) {
      this.post({
        type: 'notice',
        message: 'No API key. Run "ZAI: Set API Key" and try again.',
        level: 'warning',
      });
      return;
    }
    const token = new TurnToken();
    const previous = this.compactionSummaries.get(session.id);
    const summary = await this.summarizeMessages(older, previous, settings, token);
    if (summary) {
      this.compactionSummaries.set(session.id, summary);
      this.post({
        type: 'notice',
        message: `Compacted ${older.length} messages into a summary.`,
        level: 'info',
      });
    } else {
      this.post({ type: 'notice', message: 'Compaction did not produce a summary.', level: 'warning' });
    }
  }

  private async summarizeMessages(
    older: Parameters<typeof compactionRequest>[0],
    previous: string | undefined,
    settings: AssistantSettings,
    token: CancelToken
  ): Promise<string | undefined> {
    const apiKey = await this.deps.apiKey.get();
    if (!apiKey) {
      return undefined;
    }
    const messages = compactionRequest(older);
    if (previous) {
      messages.unshift({ role: 'user', content: `[Earlier conversation summary]\n${previous}` });
    }
    try {
      const { text } = await requestCompletion(
        {
          baseUrl: settings.baseUrl,
          model: settings.models.fast,
          messages,
          maxTokens: 800,
          temperature: 0.2,
          disableThinking: true,
          timeoutMs: settings.timeoutMs,
        },
        apiKey,
        token
      );
      return text.trim() || undefined;
    } catch (err) {
      if (token.isCancellationRequested) {
        return undefined;
      }
      this.logError('compaction failed', err);
      return undefined;
    }
  }

  private async maybeTitle(session: Session): Promise<void> {
    if (session.title !== 'New chat' || session.messages.length < 2) {
      return;
    }
    const settings = this.settings();
    const apiKey = await this.deps.apiKey.get();
    if (!apiKey) {
      return;
    }
    const firstUser = session.messages.find((message) => message.role === 'user');
    if (!firstUser || firstUser.role !== 'user') {
      return;
    }
    try {
      const { text } = await requestCompletion(
        {
          baseUrl: settings.baseUrl,
          model: settings.models.fast,
          messages: [
            {
              role: 'user',
              content: `Write a title of at most ${MAX_TITLE_CHARS} characters for this conversation. Reply with the title only.\n\n${firstUser.text.slice(0, MAX_TITLE_INPUT_CHARS)}`,
            },
          ],
          maxTokens: 64,
          temperature: 0.2,
          disableThinking: true,
          timeoutMs: settings.timeoutMs,
        },
        apiKey,
        new TurnToken()
      );
      const title = text
        .trim()
        .split('\n')[0]
        .replace(/^["']|["']$/g, '')
        .slice(0, MAX_TITLE_CHARS)
        .trim();
      if (title) {
        session.title = title;
        await this.persist(session);
        this.postState();
      }
    } catch (err) {
      this.logError('could not title the session', err);
    }
  }

  private async handleSlash(text: string): Promise<boolean> {
    const parsed = parseSlash(text);
    if (!parsed) {
      return false;
    }
    const { name, args } = parsed;
    switch (name) {
      case 'new':
      case 'clear':
        await this.newSession();
        return true;
      case 'help':
        await this.ensureCustomPrompts();
        this.post({
          type: 'notice',
          message: formatHelp(this.customPrompts.map((prompt) => prompt.name)),
          level: 'info',
        });
        return true;
      case 'compact':
        await this.compactNow();
        return true;
      case 'index':
        if (args.trim().toLowerCase() === 'rebuild') {
          await this.rebuildIndex();
        } else {
          this.post({ type: 'notice', message: this.describeIndex(), level: 'info' });
        }
        return true;
      case 'model': {
        const model = parseModelArg(args);
        if (!model) {
          this.post({ type: 'notice', message: 'Usage: /model <id>', level: 'warning' });
          return true;
        }
        await this.setModel(model);
        return true;
      }
      case 'mode': {
        const mode = parseModeArg(args);
        if (!mode) {
          this.post({ type: 'notice', message: 'Usage: /mode ask|agent', level: 'warning' });
          return true;
        }
        await this.setMode(mode);
        return true;
      }
      case 'export': {
        const path = await this.exportSession(this.session.id);
        this.post({
          type: 'notice',
          message: path ? `Exported to ${path}` : 'Nothing to export.',
          level: path ? 'info' : 'warning',
        });
        return true;
      }
      case 'review':
        await this.review(args.trim());
        return true;
      default: {
        await this.ensureCustomPrompts();
        const custom = this.customPrompts.find((prompt) => prompt.name === name);
        if (!custom) {
          this.post({
            type: 'notice',
            message: `Unknown command: /${name}. Try /help.`,
            level: 'warning',
          });
          return true;
        }
        const editor = vscode.window.activeTextEditor;
        const expanded = expandPrompt(custom.template, {
          input: args,
          file: editor?.document.uri.fsPath,
          selection: editor ? selectionAttachment(editor)?.content : undefined,
        }).trim();
        await this.runUserTurn(expanded || custom.template, []);
        return true;
      }
    }
  }

  private async review(focus: string): Promise<void> {
    const settings = this.settings();
    const diff = await gitDiffAttachment(settings.maxToolResultChars * 3);
    if (!diff) {
      this.post({ type: 'notice', message: 'No git changes to review.', level: 'warning' });
      return;
    }
    const target = focus || 'the whole diff';
    await this.runUserTurn(
      `Review the current changes. Focus: ${target}. Report bugs, risks and missing tests; be concrete and cite file:line.`,
      [diff]
    );
  }

  private async exportById(id: string): Promise<void> {
    const path = await this.exportSession(id);
    this.post({
      type: 'notice',
      message: path ? `Exported to ${path}` : 'Could not export that chat.',
      level: path ? 'info' : 'warning',
    });
  }

  private async openFile(path: string, line?: number): Promise<void> {
    try {
      const document = await vscode.workspace.openTextDocument(vscode.Uri.file(path));
      const selection =
        line !== undefined && line > 0
          ? new vscode.Range(Math.max(0, line - 1), 0, Math.max(0, line - 1), 0)
          : undefined;
      await vscode.window.showTextDocument(document, { selection, viewColumn: vscode.ViewColumn.Beside });
    } catch (err) {
      this.post({
        type: 'notice',
        message: `Could not open ${path}: ${err instanceof Error ? err.message : String(err)}`,
        level: 'warning',
      });
    }
  }

  private async persist(session: Session): Promise<void> {
    try {
      await this.deps.store.save(session);
      this.upsertSummary(session);
    } catch (err) {
      this.logError('could not save the session', err);
    }
  }

  private upsertSummary(session: Session): void {
    const summary = summarize(session);
    const index = this.summaries.findIndex((candidate) => candidate.id === session.id);
    if (index >= 0) {
      this.summaries[index] = summary;
    } else {
      this.summaries.unshift(summary);
    }
    this.summaries.sort((a, b) => b.updatedAt - a.updatedAt);
    const known = this.sessions.some((candidate) => candidate.id === session.id);
    this.sessions = known
      ? this.sessions.map((candidate) => (candidate.id === session.id ? session : candidate))
      : [session, ...this.sessions];
  }

  private logError(message: string, err: unknown): void {
    const detail = err instanceof Error ? err.message : String(err);
    this.deps.log.write(`chat: ${message}: ${detail}`);
  }
}
