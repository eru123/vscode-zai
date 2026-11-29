import * as nodePath from 'node:path';
import * as nodeFs from 'node:fs/promises';
import * as nodeOs from 'node:os';
import * as vscode from 'vscode';
import { Tool, ToolRegistry } from './agent/tools';
import { ChatPanel } from './chat/chatPanel';
import { ChatService, type ChatObserverAdapter } from './chat/service';
import { GlmInlineCompletionProvider, ProviderState } from './completion/completionProvider';
import { readAssistantSettings, readSettings, SECTION } from './core/config';
import { GlmError, requestCompletion, type CancelToken } from './core/glmClient';
import { Log } from './core/log';
import { ApiKeyStore } from './core/secrets';
import { SessionStore, workspaceStorageKey } from './core/sessionStore';
import { StatusBar } from './core/statusBar';
import { startAddTests, startEditSelection, startExplainSelection, startFixDiagnostic, type ChatLaunch } from './edit/inlineEdit';
import { builtinAgents, loadAgentFolder, mergeCatalogs, StaticAgentCatalog } from './harness/agents';
import type { AgentCatalog, HookRunner } from './harness/contract';
import { loadHookConfigFile, mergeHookConfigs, parseHookConfig, type HookConfig } from './harness/hookConfig';
import { CommandHookRunner } from './harness/hooks';
import { LoopHarnessRuntime } from './harness/runtime';
import { SkillRegistry, type SkillFolder } from './harness/skills';
import { describeImages } from './harness/vision';
import { CodebaseIndex } from './index/index';
import { registerCodeActions, problemsAt } from './integrate/codeActions';
import { QuotaReader } from './integrate/quota';
import { QUOTA_REFRESH_COMMAND, QuotaBar } from './integrate/quotaBar';
import { registerTerminalCommands } from './integrate/terminal';
import { splitUnifiedDiff } from './observe/diff';
import { CodeObserver, type ObserverEvent } from './observe/observer';
import { attachCodeObserver, vscodeObserveSettings } from './observe/vscode';
import { buildCommitMessages, cleanCommitMessage } from './scm/commitMessage';
import { collectChanges, getGitApi, pickRepository } from './scm/gitScm';
import { createAgentTool } from './tools/agent';
import { createCodebaseTool } from './tools/codebase';
import { createReadTools } from './tools/index';
import { createChangeTools } from './tools/interact';
import { McpManager } from './tools/mcp';
import { createRecallTool, createSessionSearch } from './tools/recall';
import { createSkillTool } from './tools/skill';

const MCP_PREFIX = 'mcp_';

/** Tools that report failure through `details.error` are made to throw, which the loop marks as an error. */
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

function folderUris(): vscode.Uri[] {
  return vscode.workspace.workspaceFolders?.map((folder) => folder.uri) ?? [];
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const log = new Log('ZAI');
  const statusBar = new StatusBar();
  const keys = new ApiKeyStore(context.secrets, log);
  let settings = readAssistantSettings();

  const refreshUi = () => {
    const completion = readSettings();
    statusBar.setEnabled(completion.enabled);
    statusBar.setVisible(completion.showStatusBar);
  };

  const setState = (state: ProviderState, detail?: string) => {
    statusBar.setState(state, detail);
    if (state === 'error' && detail) {
      log.write(detail);
    }
  };

  // --- inline completion and commit messages, as before ---

  const provider = new GlmInlineCompletionProvider({
    getSettings: readSettings,
    getApiKey: () => keys.get(),
    log: (message) => log.write(message),
    onState: setState,
  });

  const registration = vscode.languages.registerInlineCompletionItemProvider(
    [{ language: '*' }],
    provider
  );

  // --- harness: hooks, sub-agents, skills, recall, vision ---

  const folderPaths = folderUris().map((uri) => uri.fsPath);
  const readFile = (path: string) => nodeFs.readFile(path, 'utf8');

  // Hooks come from .zai/hooks.json in every folder and from the `hooks` setting.
  // The runner is rebuilt in place, so the service always talks to the current one.
  const noHooks: HookRunner = { run: async () => ({ block: false }) };
  let currentHooks: HookRunner = noHooks;
  const hooks: HookRunner = { run: (event, input, token) => currentHooks.run(event, input, token) };
  const reloadHooks = async (): Promise<void> => {
    const configs: HookConfig[] = [];
    for (const folder of folderPaths) {
      const loaded = await loadHookConfigFile(nodePath.join(folder, '.zai', 'hooks.json'), readFile);
      if (loaded) {
        configs.push(loaded.config);
        for (const error of loaded.errors) {
          log.write(`hooks.json: ${error}`);
        }
      }
    }
    const fromSettings = parseHookConfig(
      vscode.workspace.getConfiguration(SECTION).get<unknown>('hooks')
    );
    for (const error of fromSettings.errors) {
      log.write(`hooks setting: ${error}`);
    }
    currentHooks = new CommandHookRunner({
      configs: [mergeHookConfigs(...configs, fromSettings.config)],
      workspaceFolders: folderPaths,
      sessionId: '',
      onStatus: (event, status, detail) =>
        chatPanel.post({ type: 'hookEvent', event, status, detail }),
    });
  };
  void reloadHooks();
  const hooksWatcher = vscode.workspace.createFileSystemWatcher('**/.zai/hooks.json');
  hooksWatcher.onDidChange(() => void reloadHooks());
  hooksWatcher.onDidCreate(() => void reloadHooks());
  hooksWatcher.onDidDelete(() => void reloadHooks());

  // Sub-agents: the project's .zai/agents/*.md first, then the built-ins.
  const projectAgents = mergeCatalogs(
    ...(await Promise.all(folderPaths.map((folder) => loadAgentFolder(folder, readFile))))
  );
  const catalog: AgentCatalog = mergeCatalogs(projectAgents, new StaticAgentCatalog(builtinAgents()));

  // Skills: the project's .zai/skills and the user's ~/.agents/skills, read-only.
  const skillFolders: SkillFolder[] = folderPaths.map((folder) => ({
    label: 'project',
    dir: nodePath.join(folder, '.zai', 'skills'),
  }));
  skillFolders.push({ label: 'user', dir: nodePath.join(nodeOs.homedir(), '.agents', 'skills') });
  const skills = await SkillRegistry.discover(skillFolders, {
    readFile,
    listDir: (dir) => nodeFs.readdir(dir),
  });
  log.write(`skills: ${skills.list().length} available`);

  // --- tools ---
  // Read tools, the codebase index tool, and the change tools (edits, commands,
  // commits, plan, questions). MCP servers add theirs when they connect.

  const registry = new ToolRegistry();
  for (const tool of createReadTools({ web: { enabled: settings.webSearch } })) {
    registry.register(tool);
  }
  registry.register(createCodebaseTool());
  for (const tool of createChangeTools()) {
    registry.register(failOnDetailsError(tool));
  }
  // The harness's tools: sub-agents, skills, and recall over past sessions.
  registry.register(createAgentTool({ listAgents: () => catalog.list() }));
  registry.register(failOnDetailsError(createSkillTool()));
  registry.register(failOnDetailsError(createRecallTool()));

  // --- codebase index ---
  // The semantic ranker needs an optional local model runtime that is not
  // bundled; when it is not installed the index stays lexical and says so once.

  const semanticRuntime = (() => {
    try {
      require.resolve('@huggingface/transformers');
      return true;
    } catch {
      return false;
    }
  })();
  if (settings.index.embeddings && !semanticRuntime) {
    log.write(
      'semantic index off: install @huggingface/transformers and onnxruntime-node to enable it (see README)'
    );
  }

  const index = settings.index.enabled
    ? new CodebaseIndex({
        storageDir: nodePath.join(context.globalStorageUri.fsPath, 'codebase-index'),
        settings: settings.index,
        semantic: {
          enabled: settings.index.embeddings && semanticRuntime,
          model: settings.index.embeddingModel,
          workerScript: nodePath.join(context.extensionPath, 'dist', 'embedWorker.js'),
          cacheDir: nodePath.join(context.globalStorageUri.fsPath, 'models'),
          log: (message) => log.write(message),
        },
      })
    : undefined;
  if (index) {
    context.subscriptions.push(index);
  }

  // --- quota ---

  const quotaReader = new QuotaReader({
    apiKey: () => keys.get(),
    baseUrl: settings.baseUrl,
    log: (message) => log.write(message),
  });
  const quotaBar = new QuotaBar(quotaReader);
  quotaBar.setVisible(readSettings().showStatusBar);

  // --- chat ---

  const store = new SessionStore(
    nodePath.join(
      context.globalStorageUri.fsPath,
      'sessions',
      workspaceStorageKey(folderUris().map((uri) => uri.fsPath))
    )
  );
  let observer: CodeObserver | undefined;
  let watchingCount = 0;
  const observerAdapter: ChatObserverAdapter | undefined = {
    isEnabled: () => observer?.isEnabled() ?? false,
    watching: () => watchingCount,
    offersList: () => observer?.offersList() ?? [],
    setEnabled: (enabled) => observer?.setEnabled(enabled),
    dismiss: (id) => observer?.dismiss(id),
    dismissAll: () => observer?.dismissAll(),
  };
  const chat: ChatService = new ChatService({
    settings: readAssistantSettings,
    apiKey: keys,
    log,
    registry,
    store,
    storageUri: context.globalStorageUri,
    quota: { read: (fresh) => quotaReader.read(fresh) },
    index: index
      ? {
          status: () => index.status(),
          search: (query, limit) => index.search(query, limit),
          rebuild: () => index.rebuild(),
          setHints: (hints) => index.setHints({ open: [...hints] }),
          filePaths: () => index.filePaths(),
        }
      : undefined,
    harness: {
      runtime: new LoopHarnessRuntime(),
      hooks,
      catalog,
      skills,
      sessions: createSessionSearch(() => store.load(), {
        excludeId: () => chat.current.id,
      }),
      describeImages: (images, prompt, deps) => describeImages(images, prompt, deps),
    },
    observer: observerAdapter,
  });

  const chatPanel = new ChatPanel(context.extensionUri, log);
  chat.attach(chatPanel);
  chatPanel.setHandler((message) => chat.handle(message));

  // --- background observer ---
  // Watches edits, saves and diagnostics, asks the fast model whether there is
  // something worth offering, and surfaces it as an offer (and, rarely, a toast).

  const errorsFor = (path: string): { line: number; message: string; source?: string }[] =>
    vscode.languages
      .getDiagnostics(vscode.Uri.file(path))
      .filter((diagnostic) => diagnostic.severity === vscode.DiagnosticSeverity.Error)
      .slice(0, 20)
      .map((diagnostic) => ({
        line: diagnostic.range.start.line + 1,
        message: diagnostic.message,
        source: diagnostic.source,
      }));
  const gitDiffSection = async (path: string): Promise<string | undefined> => {
    const git = await getGitApi();
    const repo = git ? pickRepository(git) : undefined;
    if (!repo) {
      return undefined;
    }
    const full = await repo.diff(false);
    if (!full.trim()) {
      return undefined;
    }
    const relative = nodePath.relative(repo.rootUri.fsPath, path).split(nodePath.sep).join('/');
    const section = splitUnifiedDiff(full).find(
      (candidate) => candidate.path === relative || candidate.path === nodePath.basename(relative)
    );
    return section?.text;
  };
  const workingTreeDiff = async () => {
    const git = await getGitApi();
    const repo = git ? pickRepository(git) : undefined;
    if (!repo) {
      return undefined;
    }
    const diff = await repo.diff(false);
    return diff.trim() ? { repo: repo.rootUri.fsPath, diff } : undefined;
  };
  const observeSettings = () => vscodeObserveSettings();
  observer = new CodeObserver({
    settings: observeSettings,
    complete: async (messages, model, token) => {
      const key = await keys.get();
      if (!key) {
        throw new Error('no API key');
      }
      const current = readAssistantSettings();
      const { text } = await requestCompletion(
        {
          baseUrl: current.baseUrl,
          model,
          messages,
          maxTokens: 400,
          temperature: 0.2,
          disableThinking: true,
          timeoutMs: 30_000,
        },
        key,
        token as CancelToken
      );
      return text;
    },
    diagnosticsFor: (path) => errorsFor(path).map((error) => `${path}:${error.line}: ${error.message}`),
    gitDiffFor: gitDiffSection,
    workingTreeDiff,
    quota: async () => {
      const quota = await quotaReader.read(false);
      return {
        maxPercentage: quota.windows.length
          ? Math.max(...quota.windows.map((window) => window.percentage ?? 0))
          : undefined,
      };
    },
    onEvent: (event) => onObserverEvent(event),
    log: (message) => log.write(`observe: ${message}`),
  });
  const onObserverEvent = (event: ObserverEvent): void => {
    switch (event.type) {
      case 'offer': {
        chatPanel.post({ type: 'offer', offer: event.offer });
        chat.postState();
        const current = observeSettings();
        if (
          current.notify &&
          event.offer.confidence >= current.popupConfidence &&
          !chatPanel.isVisible()
        ) {
          void vscode.window
            .showInformationMessage(`ZAI: ${event.offer.title}`, 'Review', 'Dismiss')
            .then((choice) => {
              if (choice === 'Review') {
                void vscode.commands.executeCommand(`${ChatPanel.viewType}.focus`);
              } else if (choice === 'Dismiss') {
                observer?.dismiss(event.offer.id);
              }
            });
        }
        return;
      }
      case 'offerRemoved':
        chatPanel.post({ type: 'offerRemoved', id: event.id });
        return;
      case 'offersReset':
        chatPanel.post({ type: 'offersReset', offers: event.offers });
        chat.postState();
        return;
      case 'status':
        watchingCount = event.watching;
        chatPanel.post({ type: 'watchStatus', enabled: event.enabled, watching: event.watching });
        chat.postState();
        return;
      case 'reviewed':
        log.write(`observe: reviewed ${event.path}${event.offered ? ' (offered)' : ''}`);
        return;
    }
  };
  attachCodeObserver(observer, context, {
    onDidSaveTextDocument: (callback) => vscode.workspace.onDidSaveTextDocument(callback),
    onDidChangeTextDocument: (callback) => vscode.workspace.onDidChangeTextDocument(callback),
    onDidChangeDiagnostics: (callback) =>
      vscode.languages.onDidChangeDiagnostics((event) => callback(event.uris.map((uri) => uri.fsPath))),
    diagnosticsFor: errorsFor,
    workingTreeDiff,
    gitDiffFor: gitDiffSection,
  });

  // The index crawls once the chat has been open for a moment, never in the
  // middle of a first exchange on a slow machine: the crawl is background work.
  const INDEX_DELAY_MS = 15_000;
  let indexTimer: ReturnType<typeof setTimeout> | undefined;
  let indexStarted = false;
  const startIndex = () => {
    if (!index || indexStarted) {
      return;
    }
    indexStarted = true;
    index.start(folderUris()).catch((err) => log.write(`index start failed: ${String(err)}`));
  };
  const startBackgroundWork = () => {
    if (index && !indexStarted && !indexTimer) {
      indexTimer = setTimeout(() => {
        indexTimer = undefined;
        startIndex();
      }, INDEX_DELAY_MS);
    }
    void connectMcp();
  };
  chatPanel.onVisible(() => {
    void chat.open();
    startBackgroundWork();
  });
  if (index) {
    const stopStatus = index.onStatus((status) =>
      chatPanel.post({ type: 'indexStatus', status })
    );
    context.subscriptions.push({
      dispose: () => {
        stopStatus();
        if (indexTimer) {
          clearTimeout(indexTimer);
        }
      },
    });
  }

  // --- MCP servers (user-configured) ---

  let mcp: McpManager | undefined;
  async function connectMcp(): Promise<void> {
    const config = readAssistantSettings().mcpServers;
    if (Object.keys(config).length === 0) {
      return;
    }
    mcp?.dispose();
    registry.removePrefix(MCP_PREFIX);
    mcp = new McpManager({ config, log: (message) => log.write(message) });
    const { tools, errors } = await mcp.connectAll();
    for (const tool of tools) {
      registry.register(tool);
    }
    for (const error of errors) {
      log.write(`mcp ${error.server}: ${error.message}`);
    }
    if (errors.length > 0) {
      vscode.window.showWarningMessage(
        `ZAI: ${errors.length} MCP server(s) failed to connect. See the ZAI output channel.`
      );
    }
  }

  // --- commands ---

  const openChat = vscode.commands.registerCommand('zai.chat.open', () =>
    vscode.commands.executeCommand(`${ChatPanel.viewType}.focus`)
  );
  // The same chat, in an editor tab beside the code.
  const openChatEditor = vscode.commands.registerCommand('zai.chat.openEditor', () =>
    chatPanel.openEditorPanel()
  );

  const launch: ChatLaunch = {
    open: ({ text, mode, attachments }) => {
      void vscode.commands.executeCommand(`${ChatPanel.viewType}.focus`);
      void chat.setMode(mode).then(() => chat.send(text, attachments));
    },
  };

  const editSelection = vscode.commands.registerCommand('zai.edit.selection', async () => {
    if (!vscode.window.activeTextEditor) {
      vscode.window.showWarningMessage('ZAI: open a file and select the code to change first.');
      return;
    }
    const instruction = await vscode.window.showInputBox({
      prompt: 'How should ZAI change the selection?',
      placeHolder: 'e.g. add a retry with backoff',
      ignoreFocusOut: true,
    });
    if (instruction) {
      startEditSelection(launch, instruction);
    }
  });

  const explainSelection = vscode.commands.registerCommand('zai.explain.selection', () => {
    if (!vscode.window.activeTextEditor) {
      vscode.window.showWarningMessage('ZAI: open a file and select the code to explain first.');
      return;
    }
    startExplainSelection(launch);
  });

  const addTests = vscode.commands.registerCommand('zai.addTests.selection', () => {
    if (!vscode.window.activeTextEditor) {
      vscode.window.showWarningMessage('ZAI: open a file and select the code to test first.');
      return;
    }
    startAddTests(launch);
  });

  const fixDiagnostic = vscode.commands.registerCommand('zai.fix.diagnostic', () => {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      vscode.window.showWarningMessage('ZAI: put the cursor on a problem first.');
      return;
    }
    const diagnostics = vscode.languages.getDiagnostics(editor.document.uri);
    const diagnostic =
      problemsAt(diagnostics, editor.selection)[0] ??
      diagnostics.find((candidate) => candidate.range.contains(editor.selection.active));
    if (!diagnostic) {
      vscode.window.showInformationMessage('ZAI: no problem at the cursor.');
      return;
    }
    startFixDiagnostic(launch, diagnostic);
  });

  const rebuildIndex = vscode.commands.registerCommand('zai.index.rebuild', async () => {
    if (index && !indexStarted) {
      if (indexTimer) {
        clearTimeout(indexTimer);
        indexTimer = undefined;
      }
      startIndex();
    }
    if (!index) {
      vscode.window.showInformationMessage(
        'ZAI: the codebase index is off (zaiAutocomplete.index.enabled).'
      );
      return;
    }
    await index.rebuild();
    vscode.window.showInformationMessage(
      `ZAI: index rebuilt, ${index.status().files ?? 0} files.`
    );
  });

  const refreshQuota = vscode.commands.registerCommand(QUOTA_REFRESH_COMMAND, () =>
    Promise.all([quotaBar.refresh(), chat.refreshQuota()]).then(() => undefined)
  );

  const toggleWatch = vscode.commands.registerCommand('zai.observe.toggle', () => {
    observer?.setEnabled(!observer.isEnabled());
  });

  const reviewNow = vscode.commands.registerCommand('zai.observe.reviewNow', async () => {
    if (!observer) {
      return;
    }
    const editor = vscode.window.activeTextEditor;
    if (editor) {
      await observer.reviewDocument(editor.document.uri.fsPath, editor.document.languageId);
    }
    await observer.sweep();
    vscode.window.showInformationMessage(
      'ZAI: reviewed your changes. Suggestions appear in the chat.'
    );
  });

  const clearOffers = vscode.commands.registerCommand('zai.observe.clear', () => {
    observer?.dismissAll();
  });

  const exportChat = vscode.commands.registerCommand('zai.session.export', async () => {
    const path = await chat.exportSession(chat.current.id);
    if (!path) {
      return;
    }
    const open = await vscode.window.showInformationMessage(`ZAI: chat exported to ${path}`, 'Open');
    if (open) {
      await vscode.window.showTextDocument(vscode.Uri.file(path));
    }
  });

  const setApiKey = vscode.commands.registerCommand(
    'zaiAutocomplete.setApiKey',
    async () => {
      const key = await vscode.window.showInputBox({
        prompt:
          'Paste your Z.AI API key. It is stored in VS Code secret storage, never in settings or files.',
        password: true,
        ignoreFocusOut: true,
        placeHolder: 'sk-...',
      });
      if (!key) {
        return;
      }
      await keys.set(key);
      statusBar.setState('idle');
      vscode.window.showInformationMessage('ZAI: API key saved.');
      void chat.open();
      void quotaBar.refresh();
      void connectMcp();
    }
  );

  const clearApiKey = vscode.commands.registerCommand(
    'zaiAutocomplete.clearApiKey',
    async () => {
      await keys.clear();
      statusBar.setState('noKey');
      vscode.window.showInformationMessage('ZAI: API key cleared.');
      chat.postState();
    }
  );

  const toggle = vscode.commands.registerCommand(
    'zaiAutocomplete.toggle',
    async () => {
      const current = readSettings().enabled;
      await vscode.workspace
        .getConfiguration(SECTION)
        .update('enabled', !current, vscode.ConfigurationTarget.Global);
      const completion = readSettings();
      statusBar.setEnabled(completion.enabled);
      vscode.window.setStatusBarMessage(
        `GLM suggestions ${completion.enabled ? 'enabled' : 'disabled'}`,
        3000
      );
    }
  );

  const trigger = vscode.commands.registerCommand(
    'zaiAutocomplete.trigger',
    async () => {
      try {
        await vscode.commands.executeCommand('editor.action.inlineSuggest.trigger');
      } catch {
        vscode.window.showWarningMessage(
          'Inline suggestions cannot be triggered in this editor.'
        );
      }
    }
  );

  const showLogs = vscode.commands.registerCommand(
    'zaiAutocomplete.showLogs',
    () => log.show()
  );

  let commitBusy = false;
  const generateCommitMessage = vscode.commands.registerCommand(
    'zaiAutocomplete.generateCommitMessage',
    async () => {
      if (commitBusy) {
        return;
      }
      const completion = readSettings();
      const apiKey = await keys.get();
      if (!apiKey) {
        vscode.window.showInformationMessage(
          'ZAI: set an API key first with the "ZAI: Set API Key" command.'
        );
        return;
      }
      const git = await getGitApi();
      const repo = git ? pickRepository(git) : undefined;
      if (!repo) {
        vscode.window.showInformationMessage('ZAI: no git repository found.');
        return;
      }

      commitBusy = true;
      try {
        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.SourceControl,
            title: 'GLM: writing commit message',
            cancellable: true,
          },
          async (_progress, token) => {
            const changes = await collectChanges(repo, completion.maxCommitDiffChars);
            if (!changes) {
              vscode.window.showInformationMessage(
                'No staged or unstaged changes to describe.'
              );
              return;
            }
            const { text } = await requestCompletion(
              {
                baseUrl: completion.baseUrl,
                model: completion.commitModel.trim() || completion.model,
                messages: buildCommitMessages(changes),
                maxTokens: completion.maxTokens,
                temperature: completion.temperature,
                disableThinking: completion.disableThinking,
                timeoutMs: completion.timeoutMs,
              },
              apiKey,
              token
            );
            const message = cleanCommitMessage(text);
            if (!message) {
              vscode.window.showWarningMessage('GLM returned an empty commit message.');
              return;
            }
            repo.inputBox.value = message;
          }
        );
      } catch (err) {
        const message = err instanceof GlmError ? err.message : String(err);
        log.write(`commit message error: ${message}`);
        vscode.window.showErrorMessage(`ZAI: ${message}`);
      } finally {
        commitBusy = false;
      }
    }
  );

  // --- integration points ---

  const chatView = vscode.window.registerWebviewViewProvider(ChatPanel.viewType, chatPanel);
  const codeActions = registerCodeActions(launch);
  const terminalCommands = registerTerminalCommands(launch);

  const configWatcher = vscode.workspace.onDidChangeConfiguration((e) => {
    if (e.affectsConfiguration(SECTION)) {
      settings = readAssistantSettings();
      refreshUi();
      quotaBar.setVisible(readSettings().showStatusBar);
      if (e.affectsConfiguration('zaiAutocomplete.mcp.servers')) {
        void connectMcp();
      }
      if (e.affectsConfiguration('zaiAutocomplete.hooks')) {
        void reloadHooks();
      }
      if (e.affectsConfiguration('zaiAutocomplete.baseUrl')) {
        void quotaBar.refresh();
      }
    }
  });

  const quotaTimer = setInterval(() => void quotaBar.refresh(), 10 * 60 * 1000);

  const folderWatcher = vscode.workspace.onDidChangeWorkspaceFolders(() => {
    if (index && indexStarted) {
      index.start(folderUris()).catch((err) => log.write(`index restart failed: ${String(err)}`));
    }
    vscode.window.showInformationMessage(
      'ZAI: workspace folders changed. Reload the window to switch chat sessions.'
    );
  });

  context.subscriptions.push(
    registration,
    chatView,
    openChat,
    openChatEditor,
    editSelection,
    explainSelection,
    addTests,
    fixDiagnostic,
    rebuildIndex,
    refreshQuota,
    toggleWatch,
    reviewNow,
    clearOffers,
    exportChat,
    setApiKey,
    clearApiKey,
    toggle,
    trigger,
    showLogs,
    generateCommitMessage,
    codeActions,
    ...terminalCommands,
    configWatcher,
    folderWatcher,
    { dispose: () => clearInterval(quotaTimer) },
    { dispose: () => mcp?.dispose() },
    hooksWatcher,
    chat,
    quotaBar,
    statusBar,
    log
  );

  refreshUi();
  void quotaBar.refresh();
  log.write('ZAI active');
}

export function deactivate(): void {
  // nothing to tear down beyond registered disposables
}
