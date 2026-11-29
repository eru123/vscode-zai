import { existsSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import type { EmbeddingProvider } from './embeddings';
import type { ParentMessage, WorkerMessage, WorkerProgress } from './embedWorker';

/**
 * The EmbeddingProvider the index talks to. It owns a worker thread that
 * runs the local model (see embedWorker.ts) but the transport is injectable,
 * so `embed()` can be tested against a fake channel without a worker.
 * Node-only: no `vscode` import here.
 */

/** How long a single embed batch may take before the call is abandoned. */
export const DEFAULT_EMBED_TIMEOUT_MS = 120_000;

/** How long `init` may stay silent (download or load) before giving up. */
export const DEFAULT_INIT_TIMEOUT_MS = 10 * 60_000;

/** Grace period after `dispose` before the worker is terminated outright. */
export const DISPOSE_GRACE_MS = 3_000;

export interface WorkerChannel {
  send(message: ParentMessage): void;
  onMessage(callback: (message: WorkerMessage) => void): void;
  /** Embedding width when it is known up front; a `ready` message overrides it. */
  dimensions?: number;
  terminate?(): void;
  embedTimeoutMs?: number;
}

export interface CreateWorkerOptions {
  workerScript: string;
  model: string;
  cacheDir: string;
  log: (message: string) => void;
  onProgress?: (progress: WorkerProgress) => void;
  /** Idle timeout for `init`; every progress event restarts it. */
  timeoutMs?: number;
  embedTimeoutMs?: number;
}

interface Pending {
  resolve: (vectors: Float32Array[]) => void;
  reject: (error: Error) => void;
}

export class WorkerEmbeddingProvider implements EmbeddingProvider {
  readonly model: string;

  private readonly channel: WorkerChannel;
  private readonly embedTimeoutMs: number;
  private dimensionsValue: number | undefined;
  private nextId = 0;
  private readonly pending = new Map<number, Pending>();
  private exited: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(deps: WorkerChannel & { model: string }) {
    this.model = deps.model;
    this.channel = deps;
    this.embedTimeoutMs = deps.embedTimeoutMs ?? DEFAULT_EMBED_TIMEOUT_MS;
    this.dimensionsValue = deps.dimensions;
    deps.onMessage((message) => this.handle(message));
  }

  get dimensions(): number | undefined {
    return this.dimensionsValue;
  }

  embed(texts: string[]): Promise<Float32Array[]> {
    if (this.disposed) {
      return Promise.reject(new Error('The embedding worker is disposed.'));
    }
    if (texts.length === 0) {
      return Promise.resolve([]);
    }
    return new Promise<Float32Array[]>((resolve, reject) => {
      const id = ++this.nextId;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Embedding batch timed out after ${this.embedTimeoutMs} ms.`));
      }, this.embedTimeoutMs);
      this.pending.set(id, {
        resolve: (vectors) => {
          clearTimeout(timer);
          resolve(vectors);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      try {
        this.channel.send({ type: 'embed', id, texts });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  /** Posts `dispose`, then resolves when the worker exits (terminating it after a grace period). */
  dispose(): Promise<void> {
    if (this.disposed) {
      return this.exited;
    }
    this.disposed = true;
    this.failAll(new Error('The embedding worker was disposed.'));
    try {
      this.channel.send({ type: 'dispose' });
    } catch {
      // Already gone; the exit promise below still settles.
    }
    let settled = false;
    const exit = this.exited.then(() => {
      settled = true;
    });
    const grace = setTimeout(() => {
      if (!settled) {
        this.channel.terminate?.();
      }
    }, DISPOSE_GRACE_MS);
    grace.unref?.();
    void exit.then(() => clearTimeout(grace));
    return exit;
  }

  /** Lets `create()` observe the worker's exit so `dispose()` can wait for it. */
  private onExit(exit: Promise<void>): void {
    this.exited = exit;
  }

  private handle(message: WorkerMessage): void {
    switch (message.type) {
      case 'ready':
        if (typeof message.dimensions === 'number') {
          this.dimensionsValue = message.dimensions;
        }
        break;
      case 'result': {
        const pending = this.pending.get(message.id);
        if (!pending) {
          break;
        }
        this.pending.delete(message.id);
        const vectors = message.vectors.map((vector) => Float32Array.from(vector));
        if (this.dimensionsValue === undefined && vectors[0]) {
          this.dimensionsValue = vectors[0].length;
        }
        pending.resolve(vectors);
        break;
      }
      case 'error':
        if (message.id !== undefined) {
          const pending = this.pending.get(message.id);
          if (pending) {
            this.pending.delete(message.id);
            pending.reject(new Error(message.message));
          }
        } else {
          // An init failure or a crash: nothing in flight can succeed.
          this.disposed = true;
          this.failAll(new Error(message.message));
        }
        break;
      default:
        break;
    }
  }

  /** The worker died; every pending and future call fails fast. */
  private crash(error: Error): void {
    this.disposed = true;
    this.failAll(error);
  }

  private failAll(error: Error): void {
    for (const pending of this.pending.values()) {
      pending.reject(error);
    }
    this.pending.clear();
  }

  /**
   * Forks the worker, sends `init` and waits for `ready`. Any failure is
   * logged once and yields undefined so the caller can carry on lexically.
   */
  static async create(opts: CreateWorkerOptions): Promise<WorkerEmbeddingProvider | undefined> {
    if (!existsSync(opts.workerScript)) {
      opts.log(
        `semantic index: worker script not found at ${opts.workerScript}; ` +
          'semantic search stays off (build it with the embedWorker esbuild entry)'
      );
      return undefined;
    }
    const worker = new Worker(opts.workerScript);
    const provider = new WorkerEmbeddingProvider({
      model: opts.model,
      send: (message) => worker.postMessage(message),
      onMessage: (callback) => worker.on('message', callback),
      terminate: () => {
        void worker.terminate();
      },
      embedTimeoutMs: opts.embedTimeoutMs,
    });
    const exited = new Promise<void>((resolve) => {
      worker.on('exit', (code) => {
        if (code !== 0) {
          provider.crash(new Error(`The embedding worker exited with code ${code}.`));
        }
        resolve();
      });
    });
    provider.onExit(exited);
    worker.on('error', (error) => provider.crash(error));

    const ready = new Promise<void>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      const disarm = (): void => {
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
      };
      // The idle clock restarts on every progress event, so a slow but
      // moving download never trips it.
      const arm = (): void => {
        disarm();
        const timeoutMs = opts.timeoutMs ?? DEFAULT_INIT_TIMEOUT_MS;
        timer = setTimeout(() => {
          reject(new Error(`initialising the embedding model timed out after ${timeoutMs} ms`));
        }, timeoutMs);
      };
      arm();
      worker.on('message', (message: WorkerMessage) => {
        switch (message.type) {
          case 'progress':
            opts.onProgress?.({
              stage: message.stage,
              loaded: message.loaded,
              total: message.total,
            });
            arm();
            break;
          case 'ready':
            disarm();
            resolve();
            break;
          case 'error':
            disarm();
            reject(new Error(message.message));
            break;
          default:
            break;
        }
      });
      exited.then(() => {
        disarm();
        reject(new Error('The embedding worker exited before it was ready.'));
      });
    });

    worker.postMessage({ type: 'init', model: opts.model, cacheDir: opts.cacheDir });
    try {
      await ready;
    } catch (error) {
      opts.log(
        `semantic index: ${error instanceof Error ? error.message : String(error)}; ` +
          'semantic search stays off for this session'
      );
      // Terminate first: a worker stuck in a download would never honour dispose.
      void worker.terminate();
      void provider.dispose();
      return undefined;
    }
    return provider;
  }
}
