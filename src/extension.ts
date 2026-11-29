import * as nodePath from 'node:path';
import * as vscode from 'vscode';
import { Tool, ToolRegistry } from './agent/tools';
import { ChatPanel } from './chat/chatPanel';
import { ChatService } from './chat/service';
import { GlmInlineCompletionProvider, ProviderState } from './completion/completionProvider';
import { readAssistantSettings, readSettings, SECTION } from './core/config';
import { GlmError, requestCompletion } from './core/glmClient';
import { Log } from './core/log';
import { ApiKeyStore } from './core/secrets';
import { SessionStore, workspaceStorageKey } from './core/sessionStore';
import { StatusBar } from './core/statusBar';
import { startAddTests, startEditSelection, startExplainSelection, startFixDiagnostic, type ChatLaunch } from './edit/inlineEdit';
import { CodebaseIndex } from './index/index';
import { registerCodeActions, problemsAt } from './integrate/codeActions';
import { QuotaReader } from './integrate/quota';
import { QUOTA_REFRESH_COMMAND, QuotaBar } from './integrate/quotaBar';
import { registerTerminalCommands } from './integrate/terminal';
import { buildCommitMessages, cleanCommitMessage } from './scm/commitMessage';
import { collectChanges, getGitApi, pickRepository } from './scm/gitScm';
import { createCodebaseTool } from './tools/codebase';
import { createReadTools } from './tools/index';
import { createChangeTools } from './tools/interact';
import { McpManager } from './tools/mcp';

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

export function activate(context: vscode.ExtensionContext): void {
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
  const chat = new ChatService({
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
        }
      : undefined,
  });

  const chatPanel = new ChatPanel(context.extensionUri, log);
  chat.attach(chatPanel);
  chatPanel.setHandler((message) => chat.handle(message));

  let indexStarted = false;
  const startBackgroundWork = () => {
    if (index && !indexStarted) {
      indexStarted = true;
      index.start(folderUris()).catch((err) => log.write(`index start failed: ${String(err)}`));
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
    context.subscriptions.push({ dispose: stopStatus });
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
