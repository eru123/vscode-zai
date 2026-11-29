#!/usr/bin/env node
/**
 * Spike: measure the local embedding model before deciding to ship it.
 *
 * The model runtime is NOT a dependency of this repo. Install it in a scratch
 * checkout (or with --no-save) to keep package.json untouched:
 *
 *   npm install --no-save @huggingface/transformers onnxruntime-node
 *   node scripts/check-embed.mjs                 # warm model, 50 snippets
 *   node scripts/check-embed.mjs --fresh         # delete the cache, measure the download too
 *   node scripts/check-embed.mjs --json          # machine-readable numbers
 *   node scripts/check-embed.mjs --dtype fp32    # compare against the unquantised model
 *
 * Transformers.js v4 ignores the old `quantized: true` option: on the node
 * device it defaults to fp32 (`onnx/model.onnx`, ~90 MB for MiniLM) unless
 * `dtype` says otherwise. `q8` selects `onnx/model_quantized.onnx` (~23 MB),
 * which is the variant this spike is meant to measure, so that is the default.
 *
 * Prints, honestly and without thresholds of its own: cold start (model load
 * plus first embed, download excluded), download time (with --fresh), embed
 * throughput in chunks/s and files/s, process memory, model cache size, the
 * on-disk size of the two runtime packages (VSIX budget), and a semantic
 * sanity check. Then it compares against the go/no-go criteria:
 *   VSIX <= 40 MB per platform, cold start <= 3 s, >= 50 files/s,
 *   host memory <= 300 MB.
 */
import { existsSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import * as nodePath from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const DEFAULT_MODEL = 'Xenova/all-MiniLM-L6-v2';
const BUDGET = { vsixMb: 40, coldStartMs: 3000, filesPerSecond: 50, memoryMb: 300 };

function parseArgs(argv) {
  const options = {
    model: DEFAULT_MODEL,
    dtype: 'q8',
    cache: nodePath.join(process.env.HOME ?? '.', '.cache', 'zai', 'models'),
    snippets: 50,
    batch: 32,
    chunksPerFile: 4,
    rounds: 3,
    fresh: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      const next = argv[++i];
      if (next === undefined) throw new Error(`${arg} needs a value`);
      return next;
    };
    switch (arg) {
      case '--model':
        options.model = value();
        break;
      case '--dtype':
        options.dtype = value();
        break;
      case '--cache':
        options.cache = nodePath.resolve(value());
        break;
      case '--snippets':
        options.snippets = Number(value());
        break;
      case '--batch':
        options.batch = Number(value());
        break;
      case '--chunks-per-file':
        options.chunksPerFile = Number(value());
        break;
      case '--rounds':
        options.rounds = Number(value());
        break;
      case '--fresh':
        options.fresh = true;
        break;
      case '--json':
        options.json = true;
        break;
      case '--help':
      case '-h':
        console.log('usage: node scripts/check-embed.mjs [--model id] [--dtype q8|fp32] [--cache dir] [--fresh] [--snippets n] [--batch n] [--json]');
        process.exit(0);
      default:
        throw new Error(`unknown argument ${arg}`);
    }
  }
  return options;
}

const say = (options, ...parts) => {
  if (!options.json) console.log(...parts);
};

function mb(bytes) {
  return Math.round((bytes / 1024 / 1024) * 10) / 10;
}

/** Recursively sums file sizes; missing paths count as 0. */
function dirSize(dir) {
  if (!existsSync(dir)) return 0;
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = nodePath.join(dir, entry.name);
    try {
      total += entry.isDirectory() ? dirSize(full) : statSync(full).size;
    } catch {
      // Unreadable entries do not count.
    }
  }
  return total;
}

function packageInfo(name) {
  try {
    const require = createRequire(import.meta.url);
    let manifest;
    try {
      manifest = require.resolve(`${name}/package.json`);
    } catch {
      // transformers v4 does not export "./package.json"; resolve the entry
      // point instead and walk up to the nearest package.json.
      let dir = nodePath.dirname(require.resolve(name));
      while (dir && !existsSync(nodePath.join(dir, 'package.json'))) {
        const parent = nodePath.dirname(dir);
        if (parent === dir) {
          return undefined;
        }
        dir = parent;
      }
      manifest = nodePath.join(dir, 'package.json');
    }
    return {
      version: JSON.parse(readFileSync(manifest, 'utf8')).version,
      dir: nodePath.dirname(manifest),
      bytes: dirSize(nodePath.dirname(manifest)),
    };
  } catch {
    return undefined;
  }
}

/** Deterministic, varied code snippets roughly the size of real chunks. */
function makeSnippets(count) {
  const topics = [
    ['parseGitignore', 'Parses gitignore lines into glob rules, keeping negation and anchors.', 'Rule'],
    ['bm25Score', 'Scores a document against a query with BM25 term frequency and inverse document frequency.', 'Score'],
    ['chunkFile', 'Splits a source file into overlapping line windows at symbol boundaries.', 'Window'],
    ['cosineSimilarity', 'Computes the cosine similarity of two dense vectors after unit normalisation.', 'Vector'],
    ['reciprocalRankFuse', 'Fuses several ranked lists with reciprocal rank fusion and a damping constant.', 'Rank'],
    ['watchWorkspace', 'Watches workspace folders and debounces file change events before re-indexing.', 'Watcher'],
    ['secretPatternOf', 'Matches a path against secret file patterns so credentials are never indexed.', 'Pattern'],
    ['streamChat', 'Streams server-sent events from the chat endpoint and reassembles tool calls.', 'Stream'],
    ['extractSymbols', 'Extracts top-level symbols and their line ranges from TypeScript or Python.', 'Symbol'],
    ['saveSnapshot', 'Writes an index snapshot to disk through a temp file and an atomic rename.', 'Snapshot'],
    ['resizeImage', 'Resizes an image with a Lanczos filter and writes a thumbnail.', 'Image'],
    ['parseInvoice', 'Extracts line items and totals from a PDF invoice.', 'Invoice'],
    ['brewCoffee', 'Controls an espresso machine pump and boiler over a serial port.', 'Coffee'],
    ['trainNetwork', 'Runs a forward and backward pass over a convolutional neural network.', 'Gradient'],
  ];
  const snippets = [];
  for (let i = 0; i < count; i++) {
    const [name, doc, noun] = topics[i % topics.length];
    const variable = noun.toLowerCase();
    const lines = [
      `import { readFileSync } from 'node:fs';`,
      `import type { ${noun} } from './types';`,
      '',
      `/** ${doc} */`,
      `export function ${name}${i}(input: string, options: { verbose?: boolean } = {}): ${noun}Result {`,
      `  const lines = input.split(/\\r?\\n);`,
      `  const results: ${noun}Result[] = [];`,
      `  for (let index = 0; index < lines.length; index++) {`,
      `    const line = lines[index];`,
      `    if (!line.trim() || line.startsWith('#')) {`,
      `      continue;`,
      `    }`,
      `    const parts = line.split(/\\s+/);`,
      `    if (parts.length < 2) {`,
      `      throw new Error(\`invalid line \${index + 1}: \${line}\`);`,
      `    }`,
      `    const key = parts[0].toLowerCase();`,
      `    const value = parts.slice(1).join(' ');`,
      `    if (key === 'version' && value !== '1') {`,
      `      throw new Error(\`unsupported version \${value}\`);`,
      `    }`,
      `    results.push({ key, value, line: index + 1, ${variable}: ${variable}Of(key, value) });`,
      `    if (options.verbose) {`,
      `      console.error(\`[\${index + 1}] \${key}=\${value}\`);`,
      `    }`,
      `  }`,
      `  return { results, count: results.length, ${variable} };`,
      `}`,
      '',
      `function ${variable}Of(key: string, value: string): number {`,
      `  let hash = 0;`,
      `  for (const ch of key + value) {`,
      `    hash = (hash * 31 + ch.charCodeAt(0)) | 0;`,
      `  }`,
      `  return Math.abs(hash) % 1000;`,
      `}`,
    ];
    snippets.push({ id: `${name}-${i}`, text: lines.join('\n') });
  }
  return snippets;
}

function cosine(a, b) {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na > 0 && nb > 0 ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const report = { model: options.model, dtype: options.dtype, cacheDir: options.cache, budget: BUDGET };

  let transformers;
  try {
    transformers = await import('@huggingface/transformers');
  } catch (error) {
    console.error(
      'The model runtime is not installed. In a scratch checkout run:\n' +
        '  npm install --no-save @huggingface/transformers onnxruntime-node\n' +
        `(${error instanceof Error ? error.message : String(error)})`
    );
    process.exit(1);
  }
  const packages = {
    '@huggingface/transformers': packageInfo('@huggingface/transformers'),
    'onnxruntime-node': packageInfo('onnxruntime-node'),
  };
  report.packages = Object.fromEntries(
    Object.entries(packages).map(([name, info]) => [
      name,
      info ? { version: info.version, mb: mb(info.bytes) } : null,
    ])
  );
  if (!packages['onnxruntime-node']) {
    say(options, '[WARN] onnxruntime-node is not installed; transformers.js will fall back to the WASM backend, which is slower.');
  }

  const { env } = transformers;
  env.cacheDir = options.cache;
  env.allowLocalModels = true;
  env.allowRemoteModels = true;

  if (options.fresh && existsSync(options.cache)) {
    say(options, `[info] --fresh: removing model cache ${options.cache}`);
    rmSync(options.cache, { recursive: true, force: true });
  }
  const cacheBefore = dirSize(options.cache);
  report.cacheWasWarm = cacheBefore > 0;

  const memoryBefore = process.memoryUsage();
  const t0 = performance.now();
  let downloadStart;
  let downloadEnd;
  const pipe = await transformers.pipeline('feature-extraction', options.model, {
    dtype: options.dtype,
    progress_callback: (event) => {
      if (event.status === 'initiate' && downloadStart === undefined) {
        downloadStart = performance.now();
      }
      if (event.status === 'progress' || event.status === 'done') {
        downloadEnd = performance.now();
      }
    },
  });
  const loaded = performance.now();
  const warm = await pipe(['warmup'], { pooling: 'mean', normalize: true });
  const firstEmbed = performance.now();
  const dimensions = warm.dims[warm.dims.length - 1];
  const memoryLoaded = process.memoryUsage();

  report.dimensions = dimensions;
  report.loadMs = Math.round(loaded - t0);
  report.firstEmbedMs = Math.round(firstEmbed - loaded);
  report.coldStartMs = report.loadMs + report.firstEmbedMs;
  report.downloadMs = downloadStart === undefined ? 0 : Math.round((downloadEnd ?? loaded) - downloadStart);
  report.heapUsedMb = mb(memoryLoaded.heapUsed);
  report.rssMb = mb(memoryLoaded.rss);
  report.heapDeltaMb = mb(memoryLoaded.heapUsed - memoryBefore.heapUsed);
  report.rssDeltaMb = mb(memoryLoaded.rss - memoryBefore.rss);

  const snippets = makeSnippets(options.snippets);
  const rounds = [];
  for (let round = 0; round < options.rounds; round++) {
    const start = performance.now();
    let count = 0;
    for (let i = 0; i < snippets.length; i += options.batch) {
      const batch = snippets.slice(i, i + options.batch).map((item) => item.text);
      await pipe(batch, { pooling: 'mean', normalize: true });
      count += batch.length;
    }
    const ms = performance.now() - start;
    rounds.push({ ms: Math.round(ms), chunksPerSecond: Math.round((count / ms) * 1000) });
  }
  rounds.sort((a, b) => b.chunksPerSecond - a.chunksPerSecond);
  report.rounds = rounds;
  report.chunksPerSecond = rounds[0].chunksPerSecond;
  report.filesPerSecond = Math.round(report.chunksPerSecond / options.chunksPerFile);
  report.avgChunkChars = Math.round(snippets.reduce((sum, item) => sum + item.text.length, 0) / snippets.length);
  report.memoryAfterEmbedding = { heapUsedMb: mb(process.memoryUsage().heapUsed), rssMb: mb(process.memoryUsage().rss) };

  // Single-query latency, the number a search actually waits for.
  const queryStart = performance.now();
  let queryRuns = 0;
  for (let i = 0; i < 5; i++) {
    await pipe(['how do I parse gitignore rules'], { pooling: 'mean', normalize: true });
    queryRuns++;
  }
  report.queryMs = Math.round((performance.now() - queryStart) / queryRuns);

  // Semantic sanity: a natural-language query must find the gitignore snippet.
  const vectors = [];
  for (let i = 0; i < snippets.length; i += options.batch) {
    const batch = snippets.slice(i, i + options.batch);
    const output = await pipe(
      batch.map((item) => item.text),
      { pooling: 'mean', normalize: true }
    );
    for (let j = 0; j < batch.length; j++) {
      vectors.push(Array.from(output.data.slice(j * dimensions, (j + 1) * dimensions)));
    }
  }
  const queryOutput = await pipe(['ignore file patterns for excluding files from a crawl'], {
    pooling: 'mean',
    normalize: true,
  });
  const query = Array.from(queryOutput.data);
  const top = snippets
    .map((item, index) => ({ id: item.id, score: cosine(query, vectors[index]) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, 3);
  const wanted = (id) =>
    id.startsWith('parseGitignore') || id.startsWith('secretPatternOf') || id.startsWith('watchWorkspace');
  // A real model scores a paraphrase well above 0.25; a dead one returns zeros.
  report.sanity = { top, pass: top.some((item) => wanted(item.id) && item.score > 0.25) };

  report.modelCacheMb = mb(dirSize(options.cache));
  report.runtimePackagesMb = mb(
    (packages['@huggingface/transformers']?.bytes ?? 0) + (packages['onnxruntime-node']?.bytes ?? 0)
  );

  // Peak RSS across load AND the embedding rounds; a verdict that only looks
  // at the load-time reading misses ONNX arena growth during inference.
  const peakRssMb = Math.max(report.rssMb, report.memoryAfterEmbedding.rssMb);
  report.peakRssMb = peakRssMb;

  const verdict = {
    vsix: report.runtimePackagesMb <= BUDGET.vsixMb,
    coldStart: report.coldStartMs <= BUDGET.coldStartMs,
    throughput: report.filesPerSecond >= BUDGET.filesPerSecond,
    memory: peakRssMb <= BUDGET.memoryMb && report.heapUsedMb <= BUDGET.memoryMb,
    sanity: report.sanity.pass,
  };
  report.verdict = verdict;

  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    const flag = (ok) => (ok ? 'PASS' : 'FAIL');
    say(options, `model            ${options.model} (${dimensions} dims, ${options.dtype})`);
    say(options, `cache           ${options.cache} was ${report.cacheWasWarm ? 'warm' : 'cold'}; now ${report.modelCacheMb} MB`);
    say(options, `download        ${report.downloadMs} ms${report.cacheWasWarm ? ' (skipped: cached)' : ''}`);
    say(options, `cold start      ${report.coldStartMs} ms (load ${report.loadMs} + first embed ${report.firstEmbedMs})  budget <= ${BUDGET.coldStartMs}  [${flag(verdict.coldStart)}]`);
    say(options, `throughput      ${report.chunksPerSecond} chunks/s = ~${report.filesPerSecond} files/s at ${options.chunksPerFile} chunks/file (${report.avgChunkChars} chars/chunk, batches of ${options.batch})  budget >= ${BUDGET.filesPerSecond} files/s  [${flag(verdict.throughput)}]`);
    say(options, `query latency   ${report.queryMs} ms per search`);
    say(options, `memory          heap ${report.heapUsedMb} MB (+${report.heapDeltaMb}), rss ${report.rssMb} MB (+${report.rssDeltaMb}) after load; after embedding heap ${report.memoryAfterEmbedding.heapUsedMb} MB, rss ${report.memoryAfterEmbedding.rssMb} MB; peak rss ${report.peakRssMb} MB  budget <= ${BUDGET.memoryMb} MB  [${flag(verdict.memory)}]`);
    say(options, `runtime size    @huggingface/transformers ${report.packages['@huggingface/transformers']?.mb ?? '?'} MB + onnxruntime-node ${report.packages['onnxruntime-node']?.mb ?? '?'} MB = ${report.runtimePackagesMb} MB on disk  VSIX budget <= ${BUDGET.vsixMb} MB/platform  [${flag(verdict.vsix)}]`);
    say(options, `sanity          top-3 for "ignore file patterns for excluding files from a crawl": ${top.map((item) => `${item.id} (${item.score.toFixed(3)})`).join(', ')}  [${flag(verdict.sanity)}]`);
    say(options, `rounds          ${rounds.map((round) => `${round.ms} ms / ${round.chunksPerSecond} chunks/s`).join('; ')}`);
    say(options, `RESULT          ${Object.values(verdict).every(Boolean) ? 'GO by these numbers' : 'NO-GO or needs a decision'} (verify on the target machine; the extension runs the model in a worker thread)`);
  }
  process.exit(Object.values(verdict).every(Boolean) ? 0 : 2);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exit(1);
});
