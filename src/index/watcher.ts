import * as nodePath from 'node:path';
import { secretPatternOf } from '../agent/permissions';
import { IgnoreStack } from './gitignore';

/** What the watcher needs to know about a path. */
export interface WatcherStat {
  mtime: number;
  size: number;
  isDirectory: boolean;
}

/** A recursive watcher handed back by `WatcherFs.createFileSystemWatcher`. */
export interface WatcherHandle {
  dispose(): void;
}

/**
 * Everything the watcher needs from the editor, injected so the crawl also
 * runs under plain Node (tests). Paths are absolute file-system paths; the
 * production adapter keeps the original URIs so remote workspaces still work.
 */
export interface WatcherFs {
  /** `vscode.workspace.findFiles(include, exclude)`, as fs paths. */
  findFiles(include: string, exclude: string | undefined, maxResults?: number): Promise<string[]>;
  /** `vscode.workspace.fs.readFile`; `undefined` when the file is unreadable. */
  readFile(fsPath: string): Promise<Uint8Array | undefined>;
  /** `vscode.workspace.fs.stat`; `undefined` when the path is gone. */
  stat(fsPath: string): Promise<WatcherStat | undefined>;
  /** Installs a recursive watcher; absent where nothing changes on disk. */
  createFileSystemWatcher?(
    onEvent: (kind: 'create' | 'change' | 'delete', fsPath: string) => void
  ): WatcherHandle;
}

/**
 * The editor settings that decide what the index sees. Values are read live
 * before every crawl so a settings change takes effect on the next one.
 */
export interface EditorExcludeSettings {
  /** `files.exclude`: glob → `true` | `false` | `{ when }`. */
  filesExclude?: Record<string, unknown> | null;
  /** `search.exclude`, same shape. */
  searchExclude?: Record<string, unknown> | null;
  /** `files.watcherExclude`, same shape. */
  watcherExclude?: Record<string, unknown> | null;
  /** `search.useIgnoreFiles` (default true): whether `.gitignore` is honoured. */
  useIgnoreFiles?: boolean;
}

export interface WatcherDeps {
  /** Workspace folders, as absolute paths. */
  folders: readonly string[];
  fs: WatcherFs;
  /** The extension's own `index.exclude` globs (`files.exclude` syntax). */
  exclude: readonly string[];
  /** Reads the editor's exclude settings; consulted before every crawl. */
  editorExcludes?: () => EditorExcludeSettings | null | undefined;
  /**
   * Subscribes to exclude-setting changes. Each notification re-crawls with
   * freshly read settings; the handler resolves once that crawl finished.
   */
  onDidChangeSettings?: (
    handler: () => Promise<WatcherCrawlResult>
  ) => { dispose(): void };
  maxFileSizeKb?: number;
  /** The most paths one crawl lists; the search stops there. Defaults to 20,000. */
  maxList?: number;
  /** A crawl gives up listing and reading after this long and keeps what it has. */
  crawlDeadlineMs?: number;
  /** Files that are never read, on top of the ignore files. */
  secretPatterns?: readonly string[];
  /** Lets the caller skip re-reading a file it already holds at the same mtime/size. */
  isFresh?: (path: string, stat: { mtime: number; size: number }) => boolean;
  onUpsert(path: string, text: string, stat: { mtime: number; size: number }): Promise<void>;
  onRemove(path: string): void;
  /** Crawl progress: files visited so far out of every file found. */
  onProgress?: (done: number, total: number) => void;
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
/** Files read at once during a crawl. Kept small: the crawl is background work on a machine that is busy. */
const READ_CONCURRENCY = 4;
/** Default cap on the paths one crawl lists. */
const DEFAULT_MAX_LIST = 20_000;
/** Default time budget for one crawl. */
const DEFAULT_CRAWL_DEADLINE_MS = 90_000;
/** A pathological glob must not explode into thousands of patterns. */
const MAX_BRACE_EXPANSIONS = 64;

/** Index of the `}` closing the `{` at `start`, or -1 when unbalanced. */
function closingBrace(pattern: string, start: number): number {
  let depth = 0;
  for (let i = start; i < pattern.length; i++) {
    if (pattern[i] === '{') {
      depth++;
    } else if (pattern[i] === '}') {
      depth--;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}

/** Splits `a,b,c` on commas that are not inside a nested brace group. */
function splitAlternatives(body: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  for (const ch of body) {
    if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
    }
    if (ch === ',' && depth === 0) {
      parts.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  parts.push(current);
  return parts;
}

/**
 * Expands the `{a,b}` groups of a VS Code glob into plain patterns: a group
 * under any directory (`**` + `/` + `{out,dist}`) yields one pattern per
 * alternative. Nested groups expand recursively; a pattern without a balanced
 * group comes back unchanged.
 */
export function expandBraces(pattern: string): string[] {
  const start = pattern.indexOf('{');
  if (start < 0) {
    return [pattern];
  }
  const end = closingBrace(pattern, start);
  if (end < 0) {
    return [pattern];
  }
  const prefix = pattern.slice(0, start);
  const suffix = pattern.slice(end + 1);
  const out: string[] = [];
  for (const alternative of splitAlternatives(pattern.slice(start + 1, end))) {
    for (const expanded of expandBraces(`${prefix}${alternative}${suffix}`)) {
      out.push(expanded);
      if (out.length >= MAX_BRACE_EXPANSIONS) {
        return out;
      }
    }
  }
  return out.length > 0 ? out : [pattern];
}

/**
 * The union of the editor's exclude globs and the extension's own ones, in
 * `files.exclude` syntax the `IgnoreStack` understands.
 *
 * Merge rules, in order:
 *  1. `files.exclude`, then `search.exclude`, then `files.watcherExclude`, then
 *     `extra` (`index.exclude`). Only entries whose value is truthy apply;
 *     `false` means the user turned that default off. A `{ when }` value counts
 *     as on (its condition cannot be evaluated here).
 *  2. `{a,b}` groups expand into one pattern per alternative.
 *  3. Every pattern is added twice: as written, and with `/**` appended, so a
 *     directory pattern also excludes its contents.
 *  4. Duplicates (after trimming) are dropped; the first occurrence wins, so
 *     a later `!negation` in `index.exclude` still overrides the editor's globs.
 */
export function collectExcludePatterns(
  settings: EditorExcludeSettings | null | undefined,
  extra: readonly string[] = []
): string[] {
  const patterns: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string): void => {
    const pattern = raw.trim();
    if (!pattern) {
      return;
    }
    for (const expanded of expandBraces(pattern)) {
      // `/**` alone would exclude everything; an empty expansion is noise.
      // A negation names files to keep, so it gets no `/**` sibling.
      const forms =
        expanded.endsWith('/**') || expanded === '' || expanded.startsWith('!')
          ? [expanded]
          : [expanded, `${expanded}/**`];
      for (const form of forms) {
        if (!form || form === '/**' || seen.has(form)) {
          continue;
        }
        seen.add(form);
        patterns.push(form);
      }
    }
  };
  if (settings) {
    for (const source of [settings.filesExclude, settings.searchExclude, settings.watcherExclude]) {
      if (!source || typeof source !== 'object') {
        continue;
      }
      for (const [glob, value] of Object.entries(source)) {
        if (!value) {
          continue;
        }
        add(glob);
      }
    }
  }
  for (const pattern of extra) {
    if (typeof pattern === 'string') {
      add(pattern);
    }
  }
  return patterns;
}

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
 * watcher. The editor is reached only through `WatcherFs`, so the crawl is
 * unit-tested with in-memory adapters.
 */
export class WorkspaceWatcher {
  private readonly deps: WatcherDeps;
  private readonly maxFileSizeKb: number;
  private readonly maxList: number;
  private readonly crawlDeadlineMs: number;
  private crawlDeadline = 0;
  /** The last crawl's listing, reused when an ignore file changes. */
  private listed: string[] = [];
  private readonly secretPatterns: readonly string[];
  private readonly decoder = new TextDecoder('utf-8');
  private readonly timers = new Map<string, NodeJS.Timeout>();

  private stack = new IgnoreStack();
  /** Editor + extension excludes, recomputed before each crawl. */
  private excludePatterns: readonly string[] = [];
  private watcher?: WatcherHandle;
  private settingsSubscription?: { dispose(): void };
  private disposed = false;

  constructor(deps: WatcherDeps) {
    this.deps = deps;
    this.maxFileSizeKb = deps.maxFileSizeKb ?? 1024;
    this.secretPatterns = deps.secretPatterns ?? [];
    this.maxList = deps.maxList ?? DEFAULT_MAX_LIST;
    this.crawlDeadlineMs = deps.crawlDeadlineMs ?? DEFAULT_CRAWL_DEADLINE_MS;
  }

  private editorSettings(): EditorExcludeSettings | null | undefined {
    return this.deps.editorExcludes?.();
  }

  /** Re-reads the editor settings; a crawl always starts with this. */
  private refreshExcludes(): void {
    this.excludePatterns = collectExcludePatterns(this.editorSettings(), this.deps.exclude);
  }

  /** The `findFiles` exclude: one brace group the editor understands. */
  private excludePattern(): string | undefined {
    const patterns = [...BUILTIN_EXCLUDES, ...this.excludePatterns].filter(
      (pattern) => pattern && !/[{},]/.test(pattern)
    );
    return patterns.length ? `{${patterns.join(',')}}` : undefined;
  }

  /** Resolves a path relative to the workspace folder containing it. */
  private relativePath(fsPath: string): string | undefined {
    for (const folder of this.deps.folders) {
      const rel = nodePath.relative(folder, fsPath);
      if (rel === '') {
        return '';
      }
      if (!nodePath.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${nodePath.sep}`)) {
        return rel.split(nodePath.sep).join('/');
      }
    }
    return fsPath.split(nodePath.sep).join('/');
  }

  private async readText(fsPath: string): Promise<string | undefined> {
    try {
      const bytes = await this.deps.fs.readFile(fsPath);
      return bytes === undefined ? undefined : this.decoder.decode(bytes);
    } catch {
      return undefined;
    }
  }

  /** `search.useIgnoreFiles` (default true) governs `.gitignore`; `.zaiignore` always applies. */
  private useIgnoreFiles(): boolean {
    return this.editorSettings()?.useIgnoreFiles ?? true;
  }

  private async loadIgnoreFiles(candidates: readonly string[] = this.listed): Promise<void> {
    const stack = new IgnoreStack();
    // The built-ins go in the stack too, so a live change under `dist/` or
    // `build/` is dropped exactly like the crawl would have dropped the file.
    // They come first so a later `!` in the editor or index excludes still wins.
    stack.add([...BUILTIN_EXCLUDES, ...this.excludePatterns], '.', 'glob');
    const useGitignore = this.useIgnoreFiles();
    for (const folder of this.deps.folders) {
      if (useGitignore) {
        const gitignore = await this.readText(nodePath.join(folder, '.gitignore'));
        if (gitignore) {
          stack.add(gitignore.split(/\r?\n/), '.');
        }
      }
      const zaiignore = await this.readText(nodePath.join(folder, '.zaiignore'));
      if (zaiignore) {
        stack.add(zaiignore.split(/\r?\n/), '.');
      }
    }
    // Nested ignore files come from the crawl's own listing, up to depth 2,
    // like the editor does for search; no second search for them.
    const wanted = useGitignore ? new Set(['.gitignore', '.zaiignore']) : new Set(['.zaiignore']);
    for (const fsPath of candidates) {
      const rel = this.relativePath(fsPath);
      if (!rel || !wanted.has(nodePath.basename(rel))) {
        continue;
      }
      if (rel.split('/').length > 2) {
        continue;
      }
      const base = rel.split('/').slice(0, -1).join('/');
      if (!base) {
        continue;
      }
      const text = await this.readText(fsPath);
      if (text) {
        stack.add(text.split(/\r?\n/), base);
      }
    }
    this.stack = stack;
  }

  private async crawlOne(fsPath: string, paths: Set<string>): Promise<void> {
    if (this.disposed) {
      return;
    }
    const rel = this.relativePath(fsPath);
    if (!rel || paths.has(rel)) {
      return;
    }
    if (this.stack.ignores(rel)) {
      return;
    }
    if (secretPatternOf(rel, this.secretPatterns) !== undefined) {
      return;
    }
    let stat: WatcherStat | undefined;
    try {
      stat = await this.deps.fs.stat(fsPath);
    } catch {
      return;
    }
    if (!stat || stat.isDirectory) {
      return;
    }
    if (stat.size > this.maxFileSizeKb * 1024) {
      return;
    }
    if (this.deps.isFresh?.(rel, { mtime: stat.mtime, size: stat.size })) {
      paths.add(rel);
      return;
    }
    const text = await this.readText(fsPath);
    if (text === undefined) {
      return;
    }
    paths.add(rel);
    await this.deps.onUpsert(rel, text, { mtime: stat.mtime, size: stat.size });
  }

  /** Lists every workspace file and reads the ones the caller does not hold. */
  async crawl(): Promise<WatcherCrawlResult> {
    this.refreshExcludes();
    // One enumeration serves everything: the crawl itself and the nested
    // ignore files, which are picked out of the same list instead of searched for again.
    this.crawlDeadline = Date.now() + this.crawlDeadlineMs;
    const paths = await this.deps.fs.findFiles('**/*', this.excludePattern(), this.maxList);
    this.listed = paths;
    await this.loadIgnoreFiles(paths);
    const seen = new Set<string>();
    let done = 0;
    const report = this.deps.onProgress;
    let expired = false;
    await mapLimit(paths, READ_CONCURRENCY, async (fsPath) => {
      if (this.disposed || Date.now() > this.crawlDeadline) {
        expired = true;
        return;
      }
      await this.crawlOne(fsPath, seen);
      done += 1;
      if (report && (done % 50 === 0 || done === paths.length)) {
        report(done, paths.length);
      }
    });
    return { files: seen.size, paths: [...seen], complete: !this.disposed && !expired && paths.length < this.maxList };
  }

  /** Crawls every workspace file once and installs the change watcher. */
  async start(): Promise<WatcherCrawlResult> {
    this.disposed = false;
    const result = await this.crawl();
    this.installWatcher();
    this.subscribeSettings();
    return result;
  }

  /**
   * Re-crawls with freshly read settings and ignore files. Used when the
   * editor's exclude settings change; the result is what a fresh `start()`
   * would see, minus reinstalling the file-system watcher.
   */
  async recrawl(): Promise<WatcherCrawlResult> {
    if (this.disposed) {
      return { files: 0, paths: [], complete: false };
    }
    return this.crawl();
  }

  private installWatcher(): void {
    this.watcher?.dispose();
    this.watcher = undefined;
    const create = this.deps.fs.createFileSystemWatcher;
    if (!create) {
      return;
    }
    this.watcher = create.call(this.deps.fs, (kind, fsPath) => {
      if (kind === 'delete') {
        this.handleDelete(fsPath);
      } else {
        this.schedule(fsPath);
      }
    });
  }

  private subscribeSettings(): void {
    this.settingsSubscription?.dispose();
    this.settingsSubscription = undefined;
    const subscribe = this.deps.onDidChangeSettings;
    if (!subscribe) {
      return;
    }
    this.settingsSubscription = subscribe(() => this.recrawl());
  }

  private isIgnoreFile(rel: string): boolean {
    return (
      rel === '.gitignore' ||
      rel === '.zaiignore' ||
      rel.endsWith('/.gitignore') ||
      rel.endsWith('/.zaiignore')
    );
  }

  private schedule(fsPath: string): void {
    const rel = this.relativePath(fsPath);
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
        void this.refresh(fsPath);
      }, DEBOUNCE_MS)
    );
  }

  private async refresh(fsPath: string): Promise<void> {
    if (this.disposed) {
      return;
    }
    const rel = this.relativePath(fsPath);
    if (!rel) {
      return;
    }
    if (this.stack.ignores(rel) || secretPatternOf(rel, this.secretPatterns) !== undefined) {
      this.deps.onRemove(rel);
      return;
    }
    let stat: WatcherStat | undefined;
    try {
      stat = await this.deps.fs.stat(fsPath);
    } catch {
      this.deps.onRemove(rel);
      return;
    }
    if (!stat) {
      this.deps.onRemove(rel);
      return;
    }
    if (stat.isDirectory) {
      return;
    }
    if (stat.size > this.maxFileSizeKb * 1024) {
      return;
    }
    const text = await this.readText(fsPath);
    if (text === undefined) {
      return;
    }
    await this.deps.onUpsert(rel, text, { mtime: stat.mtime, size: stat.size });
  }

  private handleDelete(fsPath: string): void {
    const rel = this.relativePath(fsPath);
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
    this.settingsSubscription?.dispose();
    this.settingsSubscription = undefined;
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
  }
}
