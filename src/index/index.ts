import * as vscode from 'vscode';
import * as nodePath from 'node:path';
import type { CodebaseSearch, CodebaseSearchHit } from '../agent/tools';
import type { IndexStatus } from '../chat/types';
import type { Chunk } from './chunk';
import {
  SemanticIndex,
  VectorStore,
  loadVectorStore,
  parseChunkId,
  saveVectorStore,
  type EmbeddingProvider,
} from './embeddings';
import { IndexEngine, type EngineOptions } from './engine';
import { fuseHits } from './hybrid';
import { hintsFrom, type HintPaths, type RelevanceHints } from './relevance';
import { WorkerEmbeddingProvider } from './semantic';
import { loadIndex, saveIndex } from './store';
import {
  WorkspaceWatcher,
  collectExcludePatterns,
  type EditorExcludeSettings,
  type WatcherFs,
} from './watcher';
import { workspaceKey } from './workspaceKey';

export interface CodebaseIndexSettings {
  maxFiles: number;
  exclude: string[];
  secretPatterns: string[];
  maxFileSizeKb: number;
}

/** Opt-in local embedding ranker; off unless `enabled` and `workerScript` are set. */
export interface SemanticDeps {
  enabled: boolean;
  model: string;
  /** Usually `join(context.extensionPath, 'dist', 'embedWorker.js')`. */
  workerScript?: string;
  /** Where the model downloads; defaults to `<storageDir>/models`. */
  cacheDir?: string;
  log?: (message: string) => void;
}

export interface CodebaseIndexDeps {
  /** Usually `context.globalStorageUri`, joined with a folder name. */
  storageDir: string;
  settings: CodebaseIndexSettings;
  semantic?: SemanticDeps;
}

const SAVE_DEBOUNCE_MS = 10_000;
/** Semantic batches wait for the crawl to settle a little before embedding. */
const SEMANTIC_FLUSH_MS = 500;
const SEMANTIC_RETRY_MS = 5000;
const VECTOR_SAVE_DEBOUNCE_MS = 5000;
const MAX_SEMANTIC_FAILURES = 3;

const LANGUAGE_BY_EXTENSION: Record<string, string> = {
  ts: 'typescript',
  tsx: 'typescriptreact',
  mts: 'typescript',
  cts: 'typescript',
  js: 'javascript',
  jsx: 'javascriptreact',
  mjs: 'javascript',
  cjs: 'javascript',
  py: 'python',
  php: 'php',
  go: 'go',
  rs: 'rust',
  java: 'java',
  cs: 'csharp',
  rb: 'ruby',
  kt: 'kotlin',
  swift: 'swift',
  c: 'c',
  h: 'c',
  cpp: 'cpp',
  cc: 'cpp',
  hpp: 'cpp',
  css: 'css',
  scss: 'scss',
  less: 'less',
  html: 'html',
  htm: 'html',
  vue: 'vue',
  svelte: 'svelte',
  json: 'json',
  yaml: 'yaml',
  yml: 'yaml',
  toml: 'toml',
  xml: 'xml',
  sql: 'sql',
  sh: 'shellscript',
  md: 'markdown',
};

/** Best-effort language id from a path; unknown files fall back to plaintext. */
export function languageIdForPath(path: string): string {
  const extension = nodePath.posix.extname(path).slice(1).toLowerCase();
  return LANGUAGE_BY_EXTENSION[extension] ?? 'plaintext';
}

/** Settings whose change means the index must be rebuilt with new excludes. */
const EXCLUDE_SETTINGS = [
  'files.exclude',
  'search.exclude',
  'files.watcherExclude',
  'search.useIgnoreFiles',
  'zaiAutocomplete.index.exclude',
] as const;

/** The editor's exclude settings, read live so every crawl sees the current ones. */
function readEditorExcludeSettings(): EditorExcludeSettings {
  const config = vscode.workspace.getConfiguration();
  return {
    filesExclude: config.get<Record<string, unknown> | null>('files.exclude'),
    searchExclude: config.get<Record<string, unknown> | null>('search.exclude'),
    watcherExclude: config.get<Record<string, unknown> | null>('files.watcherExclude'),
    useIgnoreFiles: config.get<boolean>('search.useIgnoreFiles', true),
  };
}

/**
 * The editor's file system and search behind `WatcherFs`. URIs from
 * `findFiles` and the file watcher are remembered so remote (non-file)
 * workspaces are read through their own provider rather than `file://`.
 */
function createEditorFs(): WatcherFs {
  const uris = new Map<string, vscode.Uri>();
  const resolve = (fsPath: string): vscode.Uri => uris.get(fsPath) ?? vscode.Uri.file(fsPath);
  const remember = (uri: vscode.Uri): string => {
    uris.set(uri.fsPath, uri);
    return uri.fsPath;
  };
  return {
    async findFiles(include, exclude, maxResults) {
      return (await vscode.workspace.findFiles(include, exclude, maxResults)).map(remember);
    },
    async readFile(fsPath) {
      try {
        return await vscode.workspace.fs.readFile(resolve(fsPath));
      } catch {
        return undefined;
      }
    },
    async stat(fsPath) {
      try {
        const stat = await vscode.workspace.fs.stat(resolve(fsPath));
        return {
          mtime: stat.mtime,
          size: stat.size,
          isDirectory: (stat.type & vscode.FileType.Directory) !== 0,
        };
      } catch {
        return undefined;
      }
    },
    createFileSystemWatcher(onEvent) {
      const watcher = vscode.workspace.createFileSystemWatcher('**/*', false, false, false);
      const subscriptions = [
        watcher.onDidCreate((uri) => onEvent('create', remember(uri))),
        watcher.onDidChange((uri) => onEvent('change', remember(uri))),
        watcher.onDidDelete((uri) => onEvent('delete', remember(uri))),
      ];
      return {
        dispose: () => {
          for (const subscription of subscriptions) {
            subscription.dispose();
          }
          watcher.dispose();
        },
      };
    },
  };
}

/**
 * Wires the watcher, engine and store together. The snapshot is loaded before
 * the crawl so searches work immediately; the crawl then reconciles mtimes.
 */
export class CodebaseIndex implements CodebaseSearch {
  private readonly storageDir: string;
  private readonly settings: CodebaseIndexSettings;
  private readonly semanticDeps: SemanticDeps | undefined;
  private readonly listeners = new Set<(status: IndexStatus) => void>();

  private engine: IndexEngine;
  private watcher?: WorkspaceWatcher;
  private folders: readonly vscode.Uri[] = [];
  private key = '';
  private lastProgressAt = 0;
  /** The crawl in flight, so starts and rebuilds never overlap. */
  private crawling: Promise<void> | undefined;
  private hints?: RelevanceHints;
  private current: IndexStatus = { state: 'idle', files: 0, chunks: 0, semantic: false };
  private saveTimer?: NodeJS.Timeout;
  private settingsSubscription?: vscode.Disposable;
  private disposed = false;

  // Semantic layer; undefined until the worker reports ready.
  private semantic?: SemanticIndex;
  private semanticProvider?: EmbeddingProvider;
  private semanticStarting = false;
  private readonly semanticDirty = new Map<string, readonly Chunk[]>();
  private semanticTimer?: NodeJS.Timeout;
  private semanticFlushing = false;
  private semanticFailures = 0;
  private vectorsTimer?: NodeJS.Timeout;

  constructor(deps: CodebaseIndexDeps) {
    this.storageDir = deps.storageDir;
    this.settings = deps.settings;
    this.semanticDeps = deps.semantic;
    this.engine = new IndexEngine(this.engineOptions());
    // The editor's excludes live outside `settings`; a change to them means
    // the engine's ignore stack and the crawl are both stale.
    this.settingsSubscription = vscode.workspace.onDidChangeConfiguration((event) => {
      // Before `start()` there is nothing to rebuild; `start()` reads the settings itself.
      if (this.disposed || this.folders.length === 0) {
        return;
      }
      if (!EXCLUDE_SETTINGS.some((key) => event.affectsConfiguration(key))) {
        return;
      }
      void this.rebuild().catch((error) =>
        this.semanticDeps?.log?.(
          `index rebuild after a settings change failed: ${
            error instanceof Error ? error.message : String(error)
          }`
        )
      );
    });
  }

  /** `index.exclude` merged with whatever the editor excludes (`files.exclude`, `search.exclude`, ...). */
  private mergedExcludes(): string[] {
    return collectExcludePatterns(readEditorExcludeSettings(), this.settings.exclude);
  }

  private engineOptions(): EngineOptions {
    return {
      maxFiles: this.settings.maxFiles,
      exclude: this.mergedExcludes(),
      secretPatterns: this.settings.secretPatterns,
      workspaceKey: this.key,
    };
  }

  /** Loads the persisted snapshot, then crawls to catch up. */
  async start(folders: readonly vscode.Uri[]): Promise<void> {
    // A second start while one runs just waits for it.
    if (this.crawling) {
      await this.crawling;
      return;
    }
    this.folders = folders;
    this.key = workspaceKey(folders.map((folder) => folder.fsPath));
    this.engine = new IndexEngine(this.engineOptions());
    // Beside the crawl: downloading the model must not delay lexical search.
    void this.startSemantic().catch((error) =>
      this.semanticDeps?.log?.(
        `semantic index failed to start: ${error instanceof Error ? error.message : String(error)}`
      )
    );

    const snapshot = await loadIndex(this.storageDir);
    if (snapshot && snapshot.workspaceKey === this.key) {
      this.engine.sync(snapshot);
      this.setStatus(this.engineStatus());
    } else {
      this.setStatus({
        state: 'indexing',
        files: 0,
        chunks: 0,
        semantic: this.semantic?.ready ?? false,
      });
    }
    await this.crawl();
  }

  private engineStatus(): IndexStatus {
    return { ...this.engine.status(), semantic: this.semantic?.ready ?? false };
  }

  /** Crawl progress for the chat's progress bar, throttled so it posts a few times a second at most. */
  private reportCrawlProgress(done: number, total: number): void {
    const now = Date.now();
    if (done < total && now - this.lastProgressAt < 400) {
      return;
    }
    this.lastProgressAt = now;
    this.setStatus({ ...this.engineStatus(), state: 'indexing', indexed: done, total });
  }

  /** Creates the worker-backed provider and wires the SemanticIndex to it. */
  private async startSemantic(): Promise<void> {
    const deps = this.semanticDeps;
    if (
      !deps?.enabled ||
      !deps.workerScript ||
      this.semanticProvider ||
      this.semanticStarting ||
      this.disposed
    ) {
      return;
    }
    this.semanticStarting = true;
    try {
      const provider = await WorkerEmbeddingProvider.create({
        workerScript: deps.workerScript,
        model: deps.model,
        cacheDir: deps.cacheDir ?? nodePath.join(this.storageDir, 'models'),
        log: deps.log ?? (() => {}),
      });
      if (!provider) {
        return;
      }
      if (this.disposed) {
        await provider.dispose();
        return;
      }
      this.semanticProvider = provider;
      this.semantic = new SemanticIndex({
        provider,
        store: (await loadVectorStore(this.storageDir)) ?? new VectorStore(),
        onStatus: (status) =>
          this.setStatus({ ...this.engineStatus(), semantic: status.semantic }),
      });
      this.setStatus(this.engineStatus());
      // A warm start never re-reads unchanged files, so feed what the engine
      // already holds; unchanged chunks are reused by hash.
      for (const [path, entry] of this.engine.files) {
        this.semanticDirty.set(path, entry.chunks);
      }
      this.scheduleSemanticFlush();
    } finally {
      this.semanticStarting = false;
    }
  }

  private async crawl(): Promise<void> {
    if (this.crawling) {
      return this.crawling;
    }
    this.crawling = this.crawlNow().finally(() => {
      this.crawling = undefined;
    });
    return this.crawling;
  }

  private async crawlNow(): Promise<void> {
    const engine = this.engine;
    this.watcher?.dispose();
    const watcher = new WorkspaceWatcher({
      folders: this.folders.map((folder) => folder.fsPath),
      fs: createEditorFs(),
      exclude: this.settings.exclude,
      editorExcludes: readEditorExcludeSettings,
      maxFileSizeKb: this.settings.maxFileSizeKb,
      maxList: this.settings.maxFiles * 2,
      secretPatterns: this.settings.secretPatterns,
      isFresh: (path, stat) => {
        const entry = engine.files.get(path);
        return entry !== undefined && entry.mtime === stat.mtime && entry.size === stat.size;
      },
      onUpsert: async (path, text, stat) => {
        engine.addFile(path, text, { ...stat, languageId: languageIdForPath(path) });
        // The engine skips excluded, binary and oversized files; mirror that.
        const entry = engine.files.get(path);
        if (entry) {
          this.markSemanticDirty(path, entry.chunks);
        } else {
          this.semantic?.removeFile(path);
        }
        this.scheduleSave();
      },
      onRemove: (path) => {
        engine.removeFile(path);
        this.semanticDirty.delete(path);
        this.semantic?.removeFile(path);
        this.scheduleSave();
      },
      onProgress: (done, total) => this.reportCrawlProgress(done, total),
    });
    this.watcher = watcher;
    try {
      const crawled = await watcher.start();
      if (crawled.complete) {
        const alive = new Set(crawled.paths);
        for (const path of [...engine.files.keys()]) {
          if (!alive.has(path)) {
            engine.removeFile(path);
          }
        }
        this.semantic?.prune((path) => alive.has(path));
      }
      this.setStatus(this.engineStatus());
      await this.saveNow();
    } catch (error) {
      this.setStatus({
        ...this.engineStatus(),
        state: 'error',
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private setStatus(next: IndexStatus): void {
    const previous = this.current;
    if (
      previous.state === next.state &&
      previous.files === next.files &&
      previous.chunks === next.chunks &&
      previous.semantic === next.semantic &&
      previous.message === next.message
    ) {
      return;
    }
    this.current = next;
    for (const listener of this.listeners) {
      try {
        listener(next);
      } catch {
        // A broken listener must not break indexing.
      }
    }
  }

  async search(query: string, limit = 8): Promise<CodebaseSearchHit[]> {
    const lexical = this.engine.search(query, limit, this.hints);
    const semantic = this.semantic;
    if (!semantic?.ready) {
      return lexical;
    }
    let ranked;
    try {
      ranked = await semantic.search(query, limit * 3);
    } catch (error) {
      this.semanticFailed(error);
      return lexical;
    }
    this.semanticFailures = 0;
    if (ranked.length === 0) {
      return lexical;
    }
    return fuseHits(lexical, ranked, { limit, resolve: (id) => this.hitForChunk(id) });
  }

  /** A hit for a chunk id the lexical search did not return. */
  private hitForChunk(id: string): CodebaseSearchHit | undefined {
    const ref = parseChunkId(id);
    const chunk = ref
      ? this.engine
          .files.get(ref.path)
          ?.chunks.find((item) => item.startLine === ref.startLine && item.endLine === ref.endLine)
      : undefined;
    if (!ref || !chunk) {
      return undefined;
    }
    return {
      path: ref.path,
      score: 0,
      lines: { start: chunk.startLine, end: chunk.endLine },
      snippet: chunk.text.trimStart().slice(0, 300),
    };
  }

  /** Workspace-relative paths the index holds, for the workspace map in the system prompt. */
  filePaths(): string[] {
    return [...this.engine.files.keys()];
  }

  status(): IndexStatus {
    return { ...this.current, semantic: this.semantic?.ready ?? false };
  }

  onStatus(callback: (status: IndexStatus) => void): () => void {
    this.listeners.add(callback);
    return () => {
      this.listeners.delete(callback);
    };
  }

  /** Drops the in-memory index and crawls again; vectors stay valid by hash. */
  async rebuild(): Promise<void> {
    if (this.crawling) {
      await this.crawling;
    }
    this.engine = new IndexEngine(this.engineOptions());
    this.setStatus({
      state: 'indexing',
      files: 0,
      chunks: 0,
      semantic: this.semantic?.ready ?? false,
    });
    await this.crawl();
  }

  /** Relevance hints are paths, workspace-relative or absolute. */
  setHints(hints: HintPaths): void {
    this.hints = hintsFrom(hints);
  }

  private scheduleSave(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
    }
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined;
      void this.saveNow();
    }, SAVE_DEBOUNCE_MS);
  }

  private async saveNow(): Promise<void> {
    try {
      await saveIndex(this.storageDir, this.engine.toSnapshot());
    } catch (error) {
      this.setStatus({
        ...this.current,
        message: `Failed to save the codebase index: ${
          error instanceof Error ? error.message : String(error)
        }`,
      });
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = undefined;
    }
    if (this.semanticTimer) {
      clearTimeout(this.semanticTimer);
      this.semanticTimer = undefined;
    }
    if (this.vectorsTimer) {
      clearTimeout(this.vectorsTimer);
      this.vectorsTimer = undefined;
    }
    this.watcher?.dispose();
    this.watcher = undefined;
    this.settingsSubscription?.dispose();
    this.settingsSubscription = undefined;
    this.listeners.clear();
    this.semanticDirty.clear();
    const semantic = this.semantic;
    const provider = this.semanticProvider;
    this.semantic = undefined;
    this.semanticProvider = undefined;
    void provider?.dispose();
    void this.saveNow();
    if (semantic) {
      void saveVectorStore(this.storageDir, semantic.store).catch((error) =>
        this.semanticDeps?.log?.(
          `Failed to save the semantic index: ${error instanceof Error ? error.message : String(error)}`
        )
      );
    }
  }

  // --- semantic feeding ---

  private markSemanticDirty(path: string, chunks: readonly Chunk[]): void {
    // Before the worker is ready there is nothing to feed; startSemantic()
    // queues everything the engine holds once it is.
    if (!this.semantic) {
      return;
    }
    this.semanticDirty.set(path, chunks);
    this.scheduleSemanticFlush();
  }

  private scheduleSemanticFlush(delayMs = SEMANTIC_FLUSH_MS): void {
    if (
      this.semanticTimer ||
      this.semanticFlushing ||
      !this.semantic ||
      this.semanticFailures >= MAX_SEMANTIC_FAILURES
    ) {
      return;
    }
    this.semanticTimer = setTimeout(() => {
      this.semanticTimer = undefined;
      void this.flushSemantic();
    }, delayMs);
  }

  /** Embeds whatever changed, in file-sized batches, until the queue is dry. */
  private async flushSemantic(): Promise<void> {
    const semantic = this.semantic;
    if (!semantic) {
      return;
    }
    this.semanticFlushing = true;
    try {
      while (this.semanticDirty.size > 0 && semantic === this.semantic) {
        const batch = [...this.semanticDirty];
        this.semanticDirty.clear();
        let embedded = 0;
        try {
          for (const [path, chunks] of batch) {
            embedded += (await semantic.indexChunks(path, chunks)).embedded;
          }
        } catch (error) {
          // Put the batch back so a transient failure retries after a pause.
          for (const [path, chunks] of batch) {
            if (!this.semanticDirty.has(path)) {
              this.semanticDirty.set(path, chunks);
            }
          }
          this.semanticFailed(error);
          return;
        }
        if (embedded > 0) {
          this.semanticFailures = 0;
          this.scheduleVectorSave();
        }
      }
    } finally {
      this.semanticFlushing = false;
      this.scheduleSemanticFlush(this.semanticFailures > 0 ? SEMANTIC_RETRY_MS : SEMANTIC_FLUSH_MS);
    }
  }

  /** Counts a failure; the ranker is switched off after a few in a row. */
  private semanticFailed(error: unknown): void {
    this.semanticFailures++;
    const message = error instanceof Error ? error.message : String(error);
    if (this.semanticFailures < MAX_SEMANTIC_FAILURES) {
      this.semanticDeps?.log?.(`semantic index: ${message}`);
      return;
    }
    this.semanticDeps?.log?.(`semantic index off after ${this.semanticFailures} failures: ${message}`);
    this.semanticDirty.clear();
    const provider = this.semanticProvider;
    this.semantic = undefined;
    this.semanticProvider = undefined;
    this.setStatus(this.engineStatus());
    void provider?.dispose();
  }

  private scheduleVectorSave(): void {
    if (this.vectorsTimer) {
      clearTimeout(this.vectorsTimer);
    }
    this.vectorsTimer = setTimeout(() => {
      this.vectorsTimer = undefined;
      void this.saveVectorsNow();
    }, VECTOR_SAVE_DEBOUNCE_MS);
  }

  private async saveVectorsNow(): Promise<void> {
    const store = this.semantic?.store;
    if (!store) {
      return;
    }
    try {
      await saveVectorStore(this.storageDir, store);
    } catch (error) {
      this.semanticDeps?.log?.(
        `Failed to save the semantic index: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }
}
