import { parentPort } from 'node:worker_threads';

/**
 * Worker-thread entry for local embeddings, bundled separately to
 * `dist/embedWorker.js`. `@huggingface/transformers` and `onnxruntime-node`
 * stay external and are imported lazily, so the bundle builds and the host
 * starts even when the optional packages are not installed.
 *
 * Protocol over `parentPort`:
 *   parent -> worker  { type: 'init', model, cacheDir }
 *                     { type: 'embed', id, texts }
 *                     { type: 'dispose' }
 *   worker -> parent  { type: 'ready', model, dimensions }
 *                     { type: 'result', id, vectors }
 *                     { type: 'error', id?, message }
 *                     { type: 'progress', stage: 'download' | 'load', loaded?, total? }
 */

export type ParentMessage =
  | { type: 'init'; model: string; cacheDir: string }
  | { type: 'embed'; id: number; texts: string[] }
  | { type: 'dispose' };

export type ProgressStage = 'download' | 'load';

export interface WorkerProgress {
  stage: ProgressStage;
  loaded?: number;
  total?: number;
}

export type WorkerMessage =
  | { type: 'ready'; model: string; dimensions?: number }
  | { type: 'result'; id: number; vectors: number[][] }
  | { type: 'error'; id?: number; message: string }
  | ({ type: 'progress' } & WorkerProgress);

/** Imported through a variable so the module is not resolved at compile time. */
const TRANSFORMERS_PACKAGE = '@huggingface/transformers';

interface ModelOutput {
  data: ArrayLike<number>;
  dims?: number[];
}

type Extractor = (
  texts: string[],
  options: { pooling: 'mean'; normalize: true }
) => Promise<ModelOutput>;

interface TransformesModule {
  env: Record<string, unknown>;
  pipeline(
    task: 'feature-extraction',
    model: string,
    options: {
      /** transformers.js v4 dropped `quantized`; `q8` selects the int8 model file. */
      dtype: 'q8';
      progress_callback?: (event: Record<string, unknown>) => void;
    }
  ): Promise<Extractor>;
}

let extractor: Extractor | undefined;
let initializing: Promise<void> | undefined;
let initError: Error | undefined;
let queue: Promise<void> = Promise.resolve();
let disposed = false;

function post(message: WorkerMessage): void {
  parentPort?.postMessage(message);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function toNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** Progress events from the downloader; unknown statuses are ignored. */
function forwardProgress(event: Record<string, unknown>): void {
  switch (event.status) {
    case 'initiate':
      post({ type: 'progress', stage: 'download' });
      break;
    case 'progress':
      post({
        type: 'progress',
        stage: 'download',
        loaded: toNumber(event.loaded),
        total: toNumber(event.total),
      });
      break;
    case 'done':
    case 'ready':
      post({ type: 'progress', stage: 'load' });
      break;
    default:
      break;
  }
}

async function initialize(model: string, cacheDir: string): Promise<void> {
  post({ type: 'progress', stage: 'download' });
  let module: TransformesModule;
  try {
    module = (await import(/* webpackIgnore: true */ TRANSFORMERS_PACKAGE)) as TransformesModule;
  } catch (error) {
    throw new Error(
      `The semantic index needs the optional package ${TRANSFORMERS_PACKAGE} ` +
        `(with onnxruntime-node), which is not installed: ${errorMessage(error)}`
    );
  }
  const env = module.env;
  env.cacheDir = cacheDir;
  env.allowLocalModels = true;
  env.allowRemoteModels = true;
  const pipeline = await module.pipeline('feature-extraction', model, {
    dtype: 'q8',
    progress_callback: forwardProgress,
  });
  post({ type: 'progress', stage: 'load' });
  // A one-text warm-up fixes the embedding width before the first real job
  // and forces the ONNX session to load while we are still in `init`.
  const warm = await pipeline(['warmup'], { pooling: 'mean', normalize: true });
  const dimensions = outputWidth(warm, 1);
  extractor = pipeline;
  post({
    type: 'ready',
    model,
    ...(dimensions > 0 ? { dimensions } : {}),
  });
}

/** Hidden size of a pooled or un-pooled model output. */
function outputWidth(output: ModelOutput, batch: number): number {
  const dims = output.dims;
  if (dims && dims.length > 0 && dims[dims.length - 1] > 0) {
    return dims[dims.length - 1];
  }
  return Math.floor(output.data.length / Math.max(1, batch));
}

async function embed(id: number, texts: string[]): Promise<void> {
  try {
    if (initError) {
      throw initError;
    }
    if (initializing) {
      await initializing;
    }
    if (initError) {
      throw initError;
    }
    if (!extractor) {
      throw new Error('The embedding worker received work before init.');
    }
    if (texts.length === 0) {
      post({ type: 'result', id, vectors: [] });
      return;
    }
    const output = await extractor(texts, { pooling: 'mean', normalize: true });
    const width = outputWidth(output, texts.length);
    const vectors: number[][] = [];
    for (let i = 0; i < texts.length; i++) {
      const vector: number[] = new Array(width);
      for (let j = 0; j < width; j++) {
        vector[j] = Number(output.data[i * width + j]);
      }
      vectors.push(vector);
    }
    post({ type: 'result', id, vectors });
  } catch (error) {
    post({ type: 'error', id, message: errorMessage(error) });
  }
}

async function shutdown(): Promise<void> {
  await queue;
  disposed = true;
  parentPort?.close();
  process.exit(0);
}

if (parentPort) {
  parentPort.on('message', (message: ParentMessage) => {
    if (disposed || !message || typeof message !== 'object') {
      return;
    }
    switch (message.type) {
      case 'init':
        if (initializing) {
          return;
        }
        // Errors are reported on the port; `initializing` never rejects so
        // queued embeds can wait on it and then see `initError`.
        initializing = initialize(message.model, message.cacheDir).catch((error: unknown) => {
          initError = error instanceof Error ? error : new Error(String(error));
          post({ type: 'error', message: initError.message });
        });
        break;
      case 'embed':
        // Jobs run one at a time; the model is not re-entrant.
        queue = queue.then(() => embed(message.id, message.texts));
        break;
      case 'dispose':
        void shutdown();
        break;
      default:
        break;
    }
  });
}
