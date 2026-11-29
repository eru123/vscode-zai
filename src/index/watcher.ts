import * as vscode from 'vscode';
import * as nodePath from 'node:path';
import { secretPatternOf } from '../agent/permissions';
import { IgnoreStack } from './gitignore';

export interface WatcherDeps {
  folders: readonly vscode.Uri[];
  /** Extra `files.exclude`-style globs. */
  exclude: string[];
  maxFileSizeKb?: number;
  /** Files that are never read, on top of the ignore files. */
  secretPatterns?: readonly string[];
  /** Lets the caller skip re-reading a file it already holds at the same mtime/size. */
  isFresh?: (path: string, stat: { mtime: number; size: number }) => boolean;
  onUpsert(path: string, text: string, stat: { mtime: number; size: number }): Promise<void>;
  onRemove(path: string): void;
}

export interface WatcherCrawlResult {
  files: number;
  /** Workspace-relative paths the crawl saw (fresh, changed and unreadable alike). */
  paths: string[];
  /** False when the crawl was cut short (disposed); callers must not prune then. */
  complete: boolean;
}

/** Directories that never contain useful source for the index. */
const BUILTIN_EXCLUDES = [
  '**/node_modules/**',
  '**/.git/**',
  '**/dist/**',
  '**/out/**',
  '**/build/**',
  '**/.venv/**',
  '**/vendor/**',
  '**/coverage/**',
];

const DEBOUNCE_MS = 300;
const READ_CONCURRENCY = 32;

async function mapLimit<T>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<void>
): Promise<void> {
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = next++;
      if (index >= items.length) {
        return;
      }
      await fn(items[index]);
    }
  };
  const workers = Array.from({ length: Math.min(limit, items.length) }, () => worker());
  await Promise.all(workers);
}

/**
 * Crawls the workspace once, then keeps the index fresh with a file-system
 * watcher. This is the only index module that touches `vscode`.
 */
export class WorkspaceWatcher {
  private readonly deps: WatcherDeps;
  private readonly maxFileSizeKb: number;
  private readonly secretPatterns: readonly string[];
  private readonly decoder = new TextDecoder('utf-8');
  private readonly timers = new Map<string, NodeJS.Timeout>();

  private stack = new IgnoreStack();
  private watcher?: vscode.FileSystemWatcher;
  private readonly cancellation = new vscode.CancellationTokenSource();
  private disposed = false;

  constructor(deps: WatcherDeps) {
    this.deps = deps;
    this.maxFileSizeKb = deps.maxFileSizeKb ?? 1024;
    this.secretPatterns = deps.secretPatterns ?? [];
  }

  private excludePattern(): string | undefined {
    const patterns = [...BUILTIN_EXCLUDES, ...this.deps.exclude].filter(
      (pattern) => pattern && !/[{},]/.test(pattern)
    );
    return patterns.length ? `{${patterns.join(',')}}` : undefined;
  }

  /** Resolves a URI to a path relative to the workspace folder containing it. */
  private relativePath(uri: vscode.Uri): string | undefined {
    for (const folder of this.deps.folders) {
      const rel = nodePath.relative(folder.fsPath, uri.fsPath);
      if (rel === '') {
        return '';
      }
      if (!nodePath.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${nodePath.sep}`)) {
        return rel.split(nodePath.sep).join('/');
      }
    }
    return uri.fsPath.split(nodePath.sep).join('/');
  }

  private async readText(uri: vscode.Uri): Promise<string | undefined> {
    try {
      const bytes = await vscode.workspace.fs.readFile(uri);
      return this.decoder.decode(bytes);
    } catch {
      return undefined;
    }
  }

  private async loadIgnoreFiles(): Promise<void> {
    const stack = new IgnoreStack();
    stack.add(this.deps.exclude, '.', 'glob');
    for (const folder of this.deps.folders) {
      const gitignore = await this.readText(vscode.Uri.joinPath(folder, '.gitignore'));
      if (gitignore) {
        stack.add(gitignore.split(/\r?\n/), '.');
      }
      const zaiignore = await this.readText(vscode.Uri.joinPath(folder, '.zaiignore'));
      if (zaiignore) {
        stack.add(zaiignore.split(/\r?\n/), '.');
      }
    }
    let nested: vscode.Uri[] = [];
    try {
      nested = await vscode.workspace.findFiles(
        '**/.gitignore',
        this.excludePattern(),
        undefined,
        this.cancellation.token
      );
    } catch {
      nested = [];
    }
    for (const uri of nested) {
      const rel = this.relativePath(uri);
      if (!rel || rel.split('/').length > 2) {
        continue;
      }
      const base = rel.split('/').slice(0, -1).join('/');
      if (!base) {
        continue;
      }
      const text = await this.readText(uri);
      if (text) {
        stack.add(text.split(/\r?\n/), base);
      }
    }
    this.stack = stack;
  }

  private async crawlOne(uri: vscode.Uri, paths: Set<string>): Promise<void> {
    if (this.disposed) {
      return;
    }
    const rel = this.relativePath(uri);
    if (!rel || paths.has(rel)) {
      return;
    }
    if (this.stack.ignores(rel)) {
      return;
    }
    if (secretPatternOf(rel, this.secretPatterns) !== undefined) {
      return;
    }
    let stat: vscode.FileStat;
    try {
      stat = await vscode.workspace.fs.stat(uri);
    } catch {
      return;
    }
    if ((stat.type & vscode.FileType.Directory) !== 0) {
      return;
    }
    if (stat.size > this.maxFileSizeKb * 1024) {
      return;
    }
    if (this.deps.isFresh?.(rel, { mtime: stat.mtime, size: stat.size })) {
      paths.add(rel);
      return;
    }
    const text = await this.readText(uri);
    if (text === undefined) {
      return;
    }
    paths.add(rel);
    await this.deps.onUpsert(rel, text, { mtime: stat.mtime, size: stat.size });
  }

  /** Crawls every workspace file once and installs the change watcher. */
  async start(): Promise<WatcherCrawlResult> {
    this.disposed = false;
    await this.loadIgnoreFiles();
    const uris = await vscode.workspace.findFiles(
      '**/*',
      this.excludePattern(),
      undefined,
      this.cancellation.token
    );
    const paths = new Set<string>();
    await mapLimit(uris, READ_CONCURRENCY, (uri) => this.crawlOne(uri, paths));
    this.installWatcher();
    return { files: paths.size, paths: [...paths], complete: !this.disposed };
  }

  private installWatcher(): void {
    this.watcher?.dispose();
    this.watcher = vscode.workspace.createFileSystemWatcher('**/*', false, false, false);
    this.watcher.onDidCreate((uri) => this.schedule(uri));
    this.watcher.onDidChange((uri) => this.schedule(uri));
    this.watcher.onDidDelete((uri) => this.handleDelete(uri));
  }

  private isIgnoreFile(rel: string): boolean {
    return (
      rel === '.gitignore' ||
      rel === '.zaiignore' ||
      rel.endsWith('/.gitignore') ||
      rel.endsWith('/.zaiignore')
    );
  }

  private schedule(uri: vscode.Uri): void {
    const rel = this.relativePath(uri);
    if (!rel) {
      return;
    }
    if (this.isIgnoreFile(rel)) {
      void this.loadIgnoreFiles();
    }
    const existing = this.timers.get(rel);
    if (existing) {
      clearTimeout(existing);
    }
    this.timers.set(
      rel,
      setTimeout(() => {
        this.timers.delete(rel);
        void this.refresh(uri);
      }, DEBOUNCE_MS)
    );
  }

  private async refresh(uri: vscode.Uri): Promise<void> {
    if (this.disposed) {
      return;
    }
    const rel = this.relativePath(uri);
    if (!rel) {
      return;
    }
    if (this.stack.ignores(rel) || secretPatternOf(rel, this.secretPatterns) !== undefined) {
      this.deps.onRemove(rel);
      return;
    }
    let stat: vscode.FileStat;
    try {
      stat = await vscode.workspace.fs.stat(uri);
    } catch {
      this.deps.onRemove(rel);
      return;
    }
    if ((stat.type & vscode.FileType.Directory) !== 0) {
      return;
    }
    if (stat.size > this.maxFileSizeKb * 1024) {
      return;
    }
    const text = await this.readText(uri);
    if (text === undefined) {
      return;
    }
    await this.deps.onUpsert(rel, text, { mtime: stat.mtime, size: stat.size });
  }

  private handleDelete(uri: vscode.Uri): void {
    const rel = this.relativePath(uri);
    if (!rel) {
      return;
    }
    const timer = this.timers.get(rel);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(rel);
    }
    if (this.isIgnoreFile(rel)) {
      void this.loadIgnoreFiles();
    }
    this.deps.onRemove(rel);
  }

  dispose(): void {
    this.disposed = true;
    this.watcher?.dispose();
    this.watcher = undefined;
    this.cancellation.dispose();
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
  }
}
