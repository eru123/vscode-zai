import { secretPatternOf } from '../agent/permissions';
import type { CodebaseSearchHit } from '../agent/tools';
import type { IndexStatus } from '../chat/types';
import { Bm25Index, tokenize } from './bm25';
import { chunkFile, type Chunk } from './chunk';
import { IgnoreStack } from './gitignore';
import { extractSymbols, type Symbol } from './outline';
import { boostHits, type RelevanceHints } from './relevance';
import type { IndexSnapshot, IndexSnapshotFile } from './store';

/** What the engine keeps for one indexed file. */
export interface FileEntry {
  mtime: number;
  size: number;
  languageId: string;
  chunks: Chunk[];
  symbols: Symbol[];
}

export interface EngineOptions {
  maxFiles: number;
  /** Glob patterns relative to the workspace root (`files.exclude` syntax). */
  exclude: string[];
  /** Secret patterns, matched with `secretPatternOf`. */
  secretPatterns: string[];
  workspaceKey?: string;
}

export interface FileMeta {
  mtime: number;
  size: number;
  languageId: string;
}

function normalizePath(path: string): string {
  let value = path.replace(/\\/g, '/').trim();
  while (value.startsWith('./')) {
    value = value.slice(2);
  }
  while (value.startsWith('/')) {
    value = value.slice(1);
  }
  value = value.replace(/\/{2,}/g, '/');
  while (value.endsWith('/')) {
    value = value.slice(0, -1);
  }
  return value;
}

function isBinary(text: string): boolean {
  if (!text) {
    return false;
  }
  if (text.includes('\0')) {
    return true;
  }
  const sample = text.slice(0, 4096);
  let control = 0;
  for (const ch of sample) {
    const code = ch.charCodeAt(0);
    if (code < 32 && code !== 9 && code !== 10 && code !== 13) {
      control++;
    }
  }
  return sample.length > 0 && control / sample.length > 0.1;
}

/**
 * The pure heart of the codebase index: files in, BM25 hits out. A semantic
 * ranker can later merge by chunk id (`path#index`) alongside this.
 */
export class IndexEngine {
  readonly files = new Map<string, FileEntry>();
  workspaceKey: string;

  private readonly maxFiles: number;
  private readonly secretPatterns: readonly string[];
  private readonly ignores: IgnoreStack;
  private readonly bm25 = new Bm25Index();
  private order: string[] = [];

  constructor(opts: EngineOptions) {
    this.maxFiles = opts.maxFiles;
    this.secretPatterns = opts.secretPatterns;
    this.workspaceKey = opts.workspaceKey ?? '';
    this.ignores = new IgnoreStack();
    this.ignores.add(opts.exclude, '.', 'glob');
  }

  private isExcluded(path: string): boolean {
    if (this.ignores.ignores(path, false)) {
      return true;
    }
    return secretPatternOf(path, this.secretPatterns) !== undefined;
  }

  private indexChunks(path: string, chunks: readonly Chunk[]): void {
    for (let i = 0; i < chunks.length; i++) {
      const tokens = [...tokenize(path), ...tokenize(chunks[i].text)];
      this.bm25.add(`${path}#${i}`, tokens);
    }
  }

  /**
   * Adds or replaces a file. Ignored, secret, binary and over-limit files are
   * skipped; when the cap is reached the oldest-added file is evicted.
   */
  addFile(path: string, text: string, meta: FileMeta): void {
    const rel = normalizePath(path);
    if (!rel || this.maxFiles <= 0) {
      return;
    }
    if (this.isExcluded(rel) || isBinary(text)) {
      this.removeFile(rel);
      return;
    }
    const symbols = extractSymbols(text, meta.languageId);
    const chunks = chunkFile(text, meta.languageId);
    this.removeFile(rel);
    this.files.set(rel, {
      mtime: meta.mtime,
      size: meta.size,
      languageId: meta.languageId,
      chunks,
      symbols,
    });
    this.order.push(rel);
    this.indexChunks(rel, chunks);
    this.evictOverflow();
  }

  /** Drops a file and its chunks from the index. */
  removeFile(path: string): void {
    const rel = normalizePath(path);
    const entry = this.files.get(rel);
    if (!entry) {
      return;
    }
    for (let i = 0; i < entry.chunks.length; i++) {
      this.bm25.remove(`${rel}#${i}`);
    }
    this.files.delete(rel);
    this.order = this.order.filter((item) => item !== rel);
  }

  /** Replaces the index with a snapshot from disk. */
  sync(snapshot: IndexSnapshot): void {
    this.clear();
    if (snapshot.workspaceKey) {
      this.workspaceKey = snapshot.workspaceKey;
    }
    for (const [path, file] of Object.entries(snapshot.files)) {
      const rel = normalizePath(path);
      if (!rel) {
        continue;
      }
      const entry: FileEntry = {
        mtime: file.mtime,
        size: file.size,
        languageId: file.languageId,
        chunks: file.chunks.map((chunk) => ({ ...chunk })),
        symbols: file.symbols.map((symbol) => ({ ...symbol })),
      };
      this.files.set(rel, entry);
      this.order.push(rel);
      this.indexChunks(rel, entry.chunks);
    }
    this.evictOverflow();
  }

  private clear(): void {
    const ids = this.chunkIds();
    this.files.clear();
    this.order = [];
    for (const id of ids) {
      this.bm25.remove(id);
    }
  }

  private chunkIds(): string[] {
    const ids: string[] = [];
    for (const [path, entry] of this.files) {
      for (let i = 0; i < entry.chunks.length; i++) {
        ids.push(`${path}#${i}`);
      }
    }
    return ids;
  }

  private evictOverflow(): void {
    while (this.order.length > this.maxFiles && this.order.length > 0) {
      this.removeFile(this.order[0]);
    }
  }

  /**
   * BM25 over chunks, keeping only the best chunk per file. Hits are already
   * limited to `limit` files before hints are applied.
   */
  search(query: string, limit: number, hints?: RelevanceHints): CodebaseSearchHit[] {
    const tokens = tokenize(query);
    const capped = Math.max(0, Math.floor(limit));
    if (tokens.length === 0 || capped === 0) {
      return [];
    }
    const candidates = Math.max(capped * 10, 50);
    const ranked = this.bm25.search(tokens, candidates);
    const best = new Map<string, { chunk: Chunk; score: number }>();
    for (const { id, score } of ranked) {
      const separator = id.lastIndexOf('#');
      if (separator < 0) {
        continue;
      }
      const path = id.slice(0, separator);
      if (best.has(path)) {
        continue;
      }
      const entry = this.files.get(path);
      const chunk = entry?.chunks[Number(id.slice(separator + 1))];
      if (!chunk) {
        continue;
      }
      best.set(path, { chunk, score });
      if (best.size >= capped) {
        break;
      }
    }
    let hits: CodebaseSearchHit[] = [...best].map(([path, { chunk, score }]) => ({
      path,
      score,
      lines: { start: chunk.startLine, end: chunk.endLine },
      snippet: chunk.text.trimStart().slice(0, 300),
    }));
    if (hints) {
      hits = boostHits(hits, hints);
    }
    hits.sort((a, b) => b.score - a.score || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    return hits.slice(0, capped);
  }

  /** Current counts; `ready` as soon as one file is indexed. */
  status(): IndexStatus {
    let chunks = 0;
    for (const entry of this.files.values()) {
      chunks += entry.chunks.length;
    }
    return {
      state: this.files.size > 0 ? 'ready' : 'idle',
      files: this.files.size,
      chunks,
      semantic: false,
    };
  }

  /** A compact snapshot: chunk text only, never whole files. */
  toSnapshot(): IndexSnapshot {
    const files: Record<string, IndexSnapshotFile> = {};
    for (const [path, entry] of this.files) {
      files[path] = {
        mtime: entry.mtime,
        size: entry.size,
        languageId: entry.languageId,
        chunks: entry.chunks,
        symbols: entry.symbols,
      };
    }
    return {
      version: 1,
      workspaceKey: this.workspaceKey,
      createdAt: Date.now(),
      files,
    };
  }
}
