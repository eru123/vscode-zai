import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as nodePath from 'node:path';
import type { IndexStatus } from '../chat/types';
import type { Chunk } from './chunk';
import { topK, type RankedId } from './hybrid';

/**
 * Host side of the semantic index: the provider protocol a worker (or a fake)
 * implements, stable chunk ids, the vector cache and the SemanticIndex that
 * ties them together. Node-only, never `vscode`, so it runs in plain tests.
 */

export interface EmbeddingProvider {
  readonly model: string;
  /** Known after the first batch at the latest; undefined until then. */
  readonly dimensions: number | undefined;
  embed(texts: string[]): Promise<Float32Array[]>;
  dispose(): Promise<void>;
}

/** Stable id for a chunk: edits that keep the line range keep the id. */
export function chunkId(
  path: string,
  chunk: Pick<Chunk, 'startLine' | 'endLine'>
): string {
  return `${path}:${chunk.startLine}-${chunk.endLine}`;
}

export interface ChunkRef {
  path: string;
  startLine: number;
  endLine: number;
}

/** Inverse of `chunkId`; undefined for anything that is not a chunk id. */
export function parseChunkId(id: string): ChunkRef | undefined {
  const separator = id.lastIndexOf(':');
  if (separator < 0) {
    return undefined;
  }
  const range = id.slice(separator + 1);
  const dash = range.indexOf('-');
  if (dash < 0) {
    return undefined;
  }
  const startLine = Number(range.slice(0, dash));
  const endLine = Number(range.slice(dash + 1));
  if (
    !Number.isInteger(startLine) ||
    !Number.isInteger(endLine) ||
    startLine < 0 ||
    endLine < startLine
  ) {
    return undefined;
  }
  return { path: id.slice(0, separator), startLine, endLine };
}

/** Content hash that lets an unchanged chunk skip the embedder. */
export function chunkHash(text: string): string {
  return createHash('sha1').update(text).digest('hex');
}

export interface VectorEntry {
  hash: string;
  vector: Float32Array;
}

export interface VectorSnapshot {
  version: 1;
  model?: string;
  dimensions?: number;
  vectors: Record<string, { hash: string; vector: number[] }>;
}

function round(value: number): number {
  return Math.round(value * 1e5) / 1e5;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * In-memory vector cache keyed by chunk id, with a per-file index so a file
 * can be re-indexed or dropped without scanning every vector.
 */
export class VectorStore {
  dimensions: number | undefined;
  model: string | undefined;

  private readonly vectors = new Map<string, VectorEntry>();
  private readonly byFile = new Map<string, Set<string>>();

  constructor(dimensions?: number, model?: string) {
    this.dimensions = dimensions;
    this.model = model;
  }

  get size(): number {
    return this.vectors.size;
  }

  get(id: string): VectorEntry | undefined {
    return this.vectors.get(id);
  }

  /** Stores a vector; vectors of a different dimension than the store are refused. */
  set(id: string, hash: string, vector: Float32Array): boolean {
    if (this.dimensions === undefined) {
      this.dimensions = vector.length;
    } else if (vector.length !== this.dimensions) {
      return false;
    }
    this.delete(id);
    this.vectors.set(id, { hash, vector });
    const file = fileOf(id);
    let ids = this.byFile.get(file);
    if (!ids) {
      ids = new Set();
      this.byFile.set(file, ids);
    }
    ids.add(id);
    return true;
  }

  delete(id: string): boolean {
    const removed = this.vectors.delete(id);
    if (removed) {
      const file = fileOf(id);
      const ids = this.byFile.get(file);
      ids?.delete(id);
      if (ids && ids.size === 0) {
        this.byFile.delete(file);
      }
    }
    return removed;
  }

  /** Drops every chunk of a file; returns how many went. */
  deleteFile(path: string): number {
    const ids = this.byFile.get(path);
    if (!ids) {
      return 0;
    }
    const count = ids.size;
    for (const id of ids) {
      this.vectors.delete(id);
    }
    this.byFile.delete(path);
    return count;
  }

  reset(dimensions?: number, model?: string): void {
    this.vectors.clear();
    this.byFile.clear();
    this.dimensions = dimensions;
    this.model = model;
  }

  ids(): string[] {
    return [...this.vectors.keys()];
  }

  idsIn(path: string): string[] {
    return [...(this.byFile.get(path) ?? [])];
  }

  files(): string[] {
    return [...this.byFile.keys()];
  }

  all(): { id: string; vector: Float32Array }[] {
    const out: { id: string; vector: Float32Array }[] = [];
    for (const [id, entry] of this.vectors) {
      out.push({ id, vector: entry.vector });
    }
    return out;
  }

  /** Same as `all()` without materialising the list. */
  *entries(): Iterable<{ id: string; vector: Float32Array }> {
    for (const [id, entry] of this.vectors) {
      yield { id, vector: entry.vector };
    }
  }

  /** JSON-friendly form; vectors are rounded to 5 decimals to keep the file small. */
  toSnapshot(): VectorSnapshot {
    const vectors: VectorSnapshot['vectors'] = {};
    for (const [id, entry] of this.vectors) {
      vectors[id] = {
        hash: entry.hash,
        vector: Array.from(entry.vector, round),
      };
    }
    return {
      version: 1,
      model: this.model,
      dimensions: this.dimensions,
      vectors,
    };
  }

  /** Rebuilds a store from persisted JSON; null when the input is corrupt. */
  static fromSnapshot(value: unknown): VectorStore | null {
    if (!isRecord(value) || !isRecord(value.vectors)) {
      return null;
    }
    if (value.version !== undefined && value.version !== 1) {
      return null;
    }
    const dimensions =
      value.dimensions === undefined ? undefined : value.dimensions;
    if (
      dimensions !== undefined &&
      (typeof dimensions !== 'number' || !Number.isInteger(dimensions) || dimensions <= 0)
    ) {
      return null;
    }
    if (value.model !== undefined && typeof value.model !== 'string') {
      return null;
    }
    const store = new VectorStore(dimensions, value.model);
    for (const [id, entry] of Object.entries(value.vectors)) {
      if (
        !isRecord(entry) ||
        typeof entry.hash !== 'string' ||
        !Array.isArray(entry.vector) ||
        !parseChunkId(id) ||
        (dimensions !== undefined && entry.vector.length !== dimensions) ||
        !entry.vector.every((n) => typeof n === 'number' && Number.isFinite(n))
      ) {
        return null;
      }
      store.set(id, entry.hash, Float32Array.from(entry.vector));
    }
    return store;
  }
}

/** The file a chunk id belongs to; ids are parsed from the last `:`. */
function fileOf(id: string): string {
  const separator = id.lastIndexOf(':');
  return separator < 0 ? id : id.slice(0, separator);
}

const VECTORS_FILE = 'vectors.json';
let tempCounter = 0;

/** Persists a store as `<dir>/vectors.json`, creating `dir` when needed. */
export async function saveVectorStore(dir: string, store: VectorStore): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
  const target = nodePath.join(dir, VECTORS_FILE);
  const temp = `${target}.${process.pid}.${tempCounter++}.tmp`;
  const text = JSON.stringify(store.toSnapshot());
  await fs.writeFile(temp, text, 'utf8');
  try {
    await fs.rename(temp, target);
  } catch {
    await fs.writeFile(target, text, 'utf8');
    await fs.rm(temp, { force: true });
  }
}

/** Loads a store, or null when the file is missing, unreadable or corrupt. */
export async function loadVectorStore(dir: string): Promise<VectorStore | null> {
  let text: string;
  try {
    text = await fs.readFile(nodePath.join(dir, VECTORS_FILE), 'utf8');
  } catch {
    return null;
  }
  try {
    return VectorStore.fromSnapshot(JSON.parse(text));
  } catch {
    return null;
  }
}

export interface SemanticIndexDeps {
  provider: EmbeddingProvider | undefined;
  store: VectorStore;
  /** Called when the index flips between ready and not ready. */
  onStatus?: (status: IndexStatus) => void;
}

export interface IndexChunksResult {
  embedded: number;
  reused: number;
}

/** Texts per embed call; 32 keeps a batch well under the model's input limits. */
export const EMBED_BATCH_SIZE = 32;

/**
 * Keeps the vector store in step with the engine's chunks and answers
 * queries with cosine top-k. Without a provider it is inert: nothing is
 * embedded and `ready` stays false.
 */
export class SemanticIndex {
  private readonly provider: EmbeddingProvider | undefined;
  /** Exposed so the owner can persist it. */
  readonly store: VectorStore;
  private readonly onStatus?: (status: IndexStatus) => void;
  private announced = false;

  constructor(deps: SemanticIndexDeps) {
    this.provider = deps.provider;
    this.store = deps.store;
    this.onStatus = deps.onStatus;
    const provider = deps.provider;
    if (provider) {
      // Vectors from another model (or of another width) are meaningless here.
      const otherModel = this.store.model !== undefined && this.store.model !== provider.model;
      const otherWidth =
        this.store.dimensions !== undefined &&
        provider.dimensions !== undefined &&
        this.store.dimensions !== provider.dimensions;
      if (otherModel || otherWidth) {
        this.store.reset(provider.dimensions, provider.model);
      } else {
        this.store.model = provider.model;
        if (this.store.dimensions === undefined) {
          this.store.dimensions = provider.dimensions;
        }
      }
    }
    this.announced = this.ready;
  }

  /** True once a provider exists and at least one chunk is embedded. */
  get ready(): boolean {
    return this.provider !== undefined && this.store.size > 0;
  }

  /** Embeds only the chunks whose text changed, in batches; the rest are reused. */
  async indexChunks(
    file: string,
    chunks: readonly Chunk[]
  ): Promise<IndexChunksResult> {
    const provider = this.provider;
    if (!provider) {
      return { embedded: 0, reused: 0 };
    }
    const current = new Set<string>();
    const pending: { id: string; hash: string; text: string }[] = [];
    let reused = 0;
    for (const chunk of chunks) {
      const id = chunkId(file, chunk);
      current.add(id);
      const hash = chunkHash(chunk.text);
      if (this.store.get(id)?.hash === hash) {
        reused++;
      } else {
        pending.push({ id, hash, text: chunk.text });
      }
    }
    // A chunk whose line range moved leaves an orphan under its old id.
    for (const id of this.store.idsIn(file)) {
      if (!current.has(id)) {
        this.store.delete(id);
      }
    }
    let embedded = 0;
    for (let i = 0; i < pending.length; i += EMBED_BATCH_SIZE) {
      const batch = pending.slice(i, i + EMBED_BATCH_SIZE);
      const vectors = await provider.embed(batch.map((item) => item.text));
      for (let j = 0; j < batch.length; j++) {
        const vector = vectors[j];
        if (vector && vector.length > 0 && this.store.set(batch[j].id, batch[j].hash, vector)) {
          embedded++;
        }
      }
    }
    this.announce();
    return { embedded, reused };
  }

  removeFile(file: string): void {
    if (this.store.deleteFile(file) > 0) {
      this.announce();
    }
  }

  /** Drops every file `keep` rejects; returns how many files went. */
  prune(keep: (path: string) => boolean): number {
    let removed = 0;
    for (const path of this.store.files()) {
      if (!keep(path)) {
        removed += this.store.deleteFile(path);
      }
    }
    if (removed > 0) {
      this.announce();
    }
    return removed;
  }

  /** Embeds the query and ranks every stored chunk against it. */
  async search(query: string, k: number): Promise<RankedId[]> {
    if (!this.ready || !this.provider) {
      return [];
    }
    const [vector] = await this.provider.embed([query]);
    if (!vector || vector.length === 0) {
      return [];
    }
    return topK(this.store.entries(), vector, k);
  }

  private announce(): void {
    const ready = this.ready;
    if (ready === this.announced) {
      return;
    }
    this.announced = ready;
    this.onStatus?.({ state: 'ready', semantic: ready });
  }
}
