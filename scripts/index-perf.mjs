#!/usr/bin/env node
/**
 * index-perf: throughput and memory of the codebase index on a real checkout.
 *
 * Everything is read-only: the repository is only ever `readdir`/`stat`/`read`.
 * The walk mirrors `WorkspaceWatcher`: `node_modules`, `.git`, `dist`, `out`,
 * `build` are never entered, the built-in excludes and `.gitignore`/`.zaiignore`
 * (root, plus nested files up to depth 2) go through `IgnoreStack`, and every
 * surviving file is fed to `IndexEngine.addFile` so chunking, outline
 * extraction and BM25 run exactly as they do in the extension.
 *
 * Usage:
 *   node scripts/index-perf.mjs                      # all candidate repos, one child each
 *   node scripts/index-perf.mjs --repo /apps/cch     # a single repo in this process
 *   node scripts/index-perf.mjs --repo /apps/cch --profile
 *
 * Options:
 *   --repo <path>       repository to crawl (repeatable; default: the candidates below)
 *   --out <dir>         tsc output dir (default out/perf)
 *   --skip-build        reuse <out>/src/index/engine.js if present
 *   --max-files <n>     engine cap, i.e. index.maxFiles (default 200000, the schema max,
 *                       so eviction never hides throughput)
 *   --max-size-kb <n>   skip larger files like the watcher does (default 1024)
 *   --queries <n>       BM25 searches to time (default 20)
 *   --profile           time read/outline/chunk/bm25 stages separately
 *   --json              machine-readable output (used by the parent run)
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = nodePath.dirname(fileURLToPath(import.meta.url));
const ROOT = nodePath.resolve(HERE, '..');
const CANDIDATES = ['/apps/cch', '/apps/fin', '/apps/interseptx'];

/** Never entered while walking; mirrors the watcher's built-in excludes. */
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'out', 'build']);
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
const SECRET_PATTERNS = [
  '.env',
  '.env.*',
  '*.pem',
  '*.key',
  '*.p12',
  '*.pfx',
  'id_rsa*',
  'id_ed25519*',
  '.npmrc',
  '.netrc',
  'credentials',
  '*.kdbx',
];
/** Same map as `languageIdForPath` in src/index/index.ts (that module needs vscode). */
const LANGUAGE_BY_EXTENSION = {
  ts: 'typescript', tsx: 'typescriptreact', mts: 'typescript', cts: 'typescript',
  js: 'javascript', jsx: 'javascriptreact', mjs: 'javascript', cjs: 'javascript',
  py: 'python', php: 'php', go: 'go', rs: 'rust', java: 'java', cs: 'csharp',
  rb: 'ruby', kt: 'kotlin', swift: 'swift', c: 'c', h: 'c', cpp: 'cpp', cc: 'cpp',
  hpp: 'cpp', css: 'css', scss: 'scss', less: 'less', html: 'html', htm: 'html',
  vue: 'vue', svelte: 'svelte', json: 'json', yaml: 'yaml', yml: 'yaml', toml: 'toml',
  xml: 'xml', sql: 'sql', sh: 'shellscript', md: 'markdown',
};
/** Realistic codebase_search queries: one to three identifiers. */
const QUERIES = [
  'parse gitignore', 'workspace folder', 'configuration change', 'cancel token',
  'file watcher', 'search index', 'language id', 'chunk file', 'extract symbols',
  'secret pattern', 'read file', 'error message', 'tool result', 'session store',
  'embedding model', 'relevance hints', 'snapshot save', 'permission policy',
  'stream sse', 'terminal command',
];

function parseArgs(argv) {
  const args = {
    repos: [],
    out: 'out/perf',
    skipBuild: false,
    maxFiles: 200_000,
    maxSizeKb: 1024,
    queries: 20,
    profile: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => argv[++i];
    switch (arg) {
      case '--repo': args.repos.push(nodePath.resolve(next())); break;
      case '--out': args.out = next(); break;
      case '--skip-build': args.skipBuild = true; break;
      case '--max-files': args.maxFiles = Number(next()); break;
      case '--max-size-kb': args.maxSizeKb = Number(next()); break;
      case '--queries': args.queries = Number(next()); break;
      case '--profile': args.profile = true; break;
      case '--json': args.json = true; break;
      default: throw new Error(`unknown argument: ${arg}`);
    }
  }
  return args;
}

/** Builds the index modules into `outDir`; falls back to the index closure only. */
function ensureBuilt(outDir, skipBuild) {
  const marker = nodePath.join(ROOT, outDir, 'src', 'index', 'engine.js');
  if (skipBuild && fs.existsSync(marker)) {
    return 'reused';
  }
  const tsc = nodePath.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
  const flags = ['--module', 'commonjs', '--target', 'ES2022', '--lib', 'ES2022', '--strict',
    '--noImplicitAny', '--noUnusedLocals', '--esModuleInterop', '--skipLibCheck',
    '--forceConsistentCasingInFileNames', '--rootDir', '.', '--outDir', outDir];
  // The whole project first, so the measurement uses the same build as `npm test`.
  const full = spawnSync(process.execPath, [tsc, '-p', '.', ...flags], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  if (full.status === 0) {
    return 'project';
  }
  // Unrelated in-flight edits elsewhere in the tree must not block a measurement.
  const closure = spawnSync(process.execPath, [tsc, ...flags, 'src/index/engine.ts'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  if (closure.status !== 0) {
    process.stderr.write(full.stderr);
    process.stderr.write(closure.stderr);
    throw new Error('tsc failed');
  }
  return 'closure';
}

async function loadModules(outDir) {
  const base = pathToFileURL(nodePath.join(ROOT, outDir, 'src', 'index')).href;
  const [engine, chunk, outline, bm25, gitignore, permissions] = await Promise.all([
    import(`${base}/engine.js`),
    import(`${base}/chunk.js`),
    import(`${base}/outline.js`),
    import(`${base}/bm25.js`),
    import(`${base}/gitignore.js`),
    import(pathToFileURL(nodePath.join(ROOT, outDir, 'src', 'agent', 'permissions.js')).href),
  ]);
  return { engine, chunk, outline, bm25, gitignore, permissions };
}

function languageIdForPath(path) {
  const ext = nodePath.posix.extname(path).slice(1).toLowerCase();
  return LANGUAGE_BY_EXTENSION[ext] ?? 'plaintext';
}

/** Samples RSS while indexing; `peak()` reports the high-water mark in bytes. */
function startRssSampler(intervalMs = 25) {
  let peak = process.memoryUsage().rss;
  const timer = setInterval(() => {
    const rss = process.memoryUsage().rss;
    if (rss > peak) {
      peak = rss;
    }
  }, intervalMs);
  timer.unref();
  return { peak: () => Math.max(peak, process.memoryUsage().rss), stop: () => clearInterval(timer) };
}

async function mapLimit(items, limit, fn) {
  let next = 0;
  const worker = async () => {
    for (;;) {
      const index = next++;
      if (index >= items.length) {
        return;
      }
      await fn(items[index], index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

/**
 * Walks `root` read-only and returns the workspace-relative files the index
 * would see: ignore files are layered as they are met (root first, then
 * nested `.gitignore`/`.zaiignore` up to depth 2, like the watcher).
 */
function collectFiles(root, mods, maxSizeKb) {
  const { gitignore: { IgnoreStack }, permissions: { secretPatternOf } } = mods;
  const stack = new IgnoreStack();
  stack.add(BUILTIN_EXCLUDES, '.', 'glob');
  const readIgnore = (rel) => {
    try {
      return fs.readFileSync(nodePath.join(root, rel), 'utf8');
    } catch {
      return undefined;
    }
  };
  for (const name of ['.gitignore', '.zaiignore']) {
    const text = readIgnore(name);
    if (text) {
      stack.add(text.split(/\r?\n/), '.');
    }
  }
  const files = [];
  let skippedIgnore = 0;
  let skippedSecret = 0;
  let skippedSize = 0;
  let skippedType = 0;
  const visit = (dir, rel, depth) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    // A first-level directory's ignore files apply before its contents are
    // visited (the watcher loads them up front the same way, depth <= 2).
    if (depth === 1) {
      for (const name of ['.gitignore', '.zaiignore']) {
        if (!entries.some((entry) => entry.name === name)) {
          continue;
        }
        const text = readIgnore(`${rel}/${name}`);
        if (text) {
          stack.add(text.split(/\r?\n/), rel);
        }
      }
    }
    for (const entry of entries) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) {
          continue;
        }
        if (stack.ignores(childRel, true)) {
          continue;
        }
        visit(nodePath.join(root, childRel), childRel, depth + 1);
        continue;
      }
      if (!entry.isFile() && !entry.isSymbolicLink()) {
        continue;
      }
      if (stack.ignores(childRel, false)) {
        skippedIgnore++;
        continue;
      }
      if (secretPatternOf(childRel, SECRET_PATTERNS) !== undefined) {
        skippedSecret++;
        continue;
      }
      let stat;
      try {
        stat = fs.statSync(nodePath.join(root, childRel));
      } catch {
        continue;
      }
      if (stat.size > maxSizeKb * 1024) {
        skippedSize++;
        continue;
      }
      const language = languageIdForPath(childRel);
      if (language === 'plaintext') {
        skippedType++;
      }
      files.push({ rel: childRel, size: stat.size, mtime: stat.mtimeMs, language });
    }
  };
  visit(root, '', 0);
  return { files, skippedIgnore, skippedSecret, skippedSize, skippedType };
}

function percentile(sorted, p) {
  if (sorted.length === 0) {
    return 0;
  }
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
}

function fmtMs(value) {
  return value >= 100 ? value.toFixed(0) : value.toFixed(1);
}

async function measureRepo(repo, mods, args) {
  const { IndexEngine } = mods.engine;
  const t0 = performance.now();
  const collected = collectFiles(repo, mods, args.maxSizeKb);
  const walkMs = performance.now() - t0;
  const { files } = collected;

  const engine = new IndexEngine({
    maxFiles: args.maxFiles,
    exclude: BUILTIN_EXCLUDES,
    secretPatterns: SECRET_PATTERNS,
    workspaceKey: 'perf',
  });
  const sampler = startRssSampler();
  const rssBefore = process.memoryUsage().rss;
  const heapBefore = process.memoryUsage().heapUsed;
  let indexMs = 0;
  let readBytes = 0;
  const tIndex0 = performance.now();
  await mapLimit(files, 32, async (file) => {
    let text;
    try {
      text = await fs.promises.readFile(nodePath.join(repo, file.rel), 'utf8');
    } catch {
      return;
    }
    readBytes += Buffer.byteLength(text, 'utf8');
    // addFile is synchronous, so its accumulated duration is real event-loop time.
    const r1 = performance.now();
    engine.addFile(file.rel, text, { mtime: file.mtime, size: file.size, languageId: file.language });
    indexMs += performance.now() - r1;
  });
  const indexWallMs = performance.now() - tIndex0;
  const status = engine.status();
  const rssAfterIndex = sampler.peak();
  const heapAfter = process.memoryUsage().heapUsed;

  // BM25 latency over a fixed query set, like codebase_search would issue.
  const latencies = [];
  for (let i = 0; i < args.queries; i++) {
    const query = QUERIES[i % QUERIES.length];
    const s0 = performance.now();
    engine.search(query, 8);
    latencies.push(performance.now() - s0);
  }
  const sorted = [...latencies].sort((a, b) => a - b);
  const avg = latencies.reduce((sum, value) => sum + value, 0) / Math.max(1, latencies.length);
  sampler.stop();

  // Chunk distribution: tells whether a per-file cap would change anything.
  let maxChunks = 0;
  let over20 = 0;
  let over40 = 0;
  for (const entry of engine.files.values()) {
    const count = entry.chunks.length;
    if (count > maxChunks) {
      maxChunks = count;
    }
    if (count > 20) {
      over20++;
    }
    if (count > 40) {
      over40++;
    }
  }
  // What saving the snapshot costs: the extension does this right after a crawl.
  const s0 = performance.now();
  const snapshot = JSON.stringify(engine.toSnapshot());
  const snapshotMs = performance.now() - s0;

  const result = {
    repo,
    maxFiles: args.maxFiles,
    seen: files.length,
    indexed: status.files,
    chunks: status.chunks,
    skipped: {
      ignore: collected.skippedIgnore,
      secret: collected.skippedSecret,
      size: collected.skippedSize,
      plaintext: collected.skippedType,
    },
    readMb: readBytes / 1048576,
    walkMs,
    // Reads overlap 32-way; their wall time is whatever the synchronous
    // indexing left idle. Per-file latencies summed would be meaningless.
    readWallMs: Math.max(0, indexWallMs - indexMs),
    indexMs,
    totalMs: walkMs + indexWallMs,
    filesPerSec: status.files / ((walkMs + indexWallMs) / 1000),
    rssBeforeMb: rssBefore / 1048576,
    peakRssMb: rssAfterIndex / 1048576,
    heapGrowthMb: (heapAfter - heapBefore) / 1048576,
    mbPer1kFiles: status.files > 0 ? ((heapAfter - heapBefore) / 1048576) / (status.files / 1000) : 0,
    search: { count: latencies.length, avgMs: avg, p95Ms: percentile(sorted, 95), maxMs: sorted[sorted.length - 1] ?? 0 },
    chunksPerFile: { max: maxChunks, over20, over40 },
    snapshot: { ms: snapshotMs, mb: Buffer.byteLength(snapshot, 'utf8') / 1048576 },
  };

  if (args.profile) {
    result.stages = profileStages(repo, files, mods);
  }
  return result;
}

/** Times each stage on its own, over the same files, with the engine out of the way. */
function profileStages(repo, files, mods) {
  const { extractSymbols } = mods.outline;
  const { chunkFile } = mods.chunk;
  const { Bm25Index, tokenize } = mods.bm25;
  const sample = files.slice(0, Math.min(files.length, 3000));
  const totals = { read: 0, outline: 0, chunk: 0, bm25: 0, tokens: 0, chunks: 0, bytes: 0 };
  const bm25 = new Bm25Index();
  for (const file of sample) {
    const r0 = performance.now();
    let text;
    try {
      text = fs.readFileSync(nodePath.join(repo, file.rel), 'utf8');
    } catch {
      continue;
    }
    totals.bytes += text.length;
    const r1 = performance.now();
    extractSymbols(text, file.language);
    const r2 = performance.now();
    const chunks = chunkFile(text, file.language);
    const r3 = performance.now();
    for (let i = 0; i < chunks.length; i++) {
      const tokens = [...tokenize(file.rel), ...tokenize(chunks[i].text)];
      totals.tokens += tokens.length;
      totals.chunks++;
      bm25.add(`${file.rel}#${i}`, tokens);
    }
    const r4 = performance.now();
    totals.read += r1 - r0;
    totals.outline += r2 - r1;
    totals.chunk += r3 - r2;
    totals.bm25 += r4 - r3;
  }
  const total = totals.read + totals.outline + totals.chunk + totals.bm25;
  const pct = (value) => (total > 0 ? ((value / total) * 100).toFixed(0) : '0');
  return {
    files: sample.length,
    readMs: totals.read,
    outlineMs: totals.outline,
    chunkMs: totals.chunk,
    bm25Ms: totals.bm25,
    readPct: pct(totals.read),
    outlinePct: pct(totals.outline),
    chunkPct: pct(totals.chunk),
    bm25Pct: pct(totals.bm25),
    chunks: totals.chunks,
    tokens: totals.tokens,
    chars: totals.bytes,
    /** chunkFile re-runs extractSymbols internally; this is that hidden cost. */
    hiddenOutlinePctOfChunk: pct(totals.outline),
  };
}

function printRepo(result) {
  const lines = [
    `== ${result.repo}`,
    `  files seen / indexed     ${result.seen} / ${result.indexed}`,
    `  chunks                   ${result.chunks}`,
    `  skipped ignore/secret/size   ${result.skipped.ignore}/${result.skipped.secret}/${result.skipped.size}   (plaintext among indexed: ${result.skipped.plaintext})`,
    `  read                     ${result.readMb.toFixed(1)} MB in ${fmtMs(result.readWallMs)} ms wall (32 concurrent)`,
    `  index (addFile, sync)    ${fmtMs(result.indexMs)} ms`,
    `  total crawl+index        ${(result.totalMs / 1000).toFixed(2)} s  (${result.filesPerSec.toFixed(0)} files/s)`,
    `  peak RSS                 ${result.peakRssMb.toFixed(0)} MB (start ${result.rssBeforeMb.toFixed(0)} MB); heap +${result.heapGrowthMb.toFixed(0)} MB = ${result.mbPer1kFiles.toFixed(1)} MB per 1k files`,
    `  search x${result.search.count}               avg ${fmtMs(result.search.avgMs)} ms / p95 ${fmtMs(result.search.p95Ms)} ms / max ${fmtMs(result.search.maxMs)} ms`,
    `  chunks per file           max ${result.chunksPerFile.max}; files over 20: ${result.chunksPerFile.over20}, over 40: ${result.chunksPerFile.over40}`,
    `  snapshot JSON.stringify   ${fmtMs(result.snapshot.ms)} ms, ${result.snapshot.mb.toFixed(1)} MB`,
  ];
  if (result.stages) {
    const s = result.stages;
    lines.push(
      `  stages (${s.files} files)      read ${fmtMs(s.readMs)} ms (${s.readPct}%), outline ${fmtMs(s.outlineMs)} ms (${s.outlinePct}%), chunk ${fmtMs(s.chunkMs)} ms (${s.chunkPct}%), bm25 ${fmtMs(s.bm25Ms)} ms (${s.bm25Pct}%)`,
      `                            ${s.chunks} chunks, ${s.tokens} tokens from ${(s.chars / 1048576).toFixed(1)} M chars; chunkFile repeats outline extraction (+${s.outlinePct}%)`
    );
  }
  console.log(lines.join('\n'));
}

function printSummary(results) {
  const header = ['repo', 'files', 'chunks', 'total s', 'files/s', 'peak MB', 'MB/1k files', 'search avg ms', 'p95 ms'];
  const rows = results.map((r) => [
    r.repo,
    String(r.indexed),
    String(r.chunks),
    (r.totalMs / 1000).toFixed(2),
    r.filesPerSec.toFixed(0),
    r.peakRssMb.toFixed(0),
    r.mbPer1kFiles.toFixed(1),
    fmtMs(r.search.avgMs),
    fmtMs(r.search.p95Ms),
  ]);
  const widths = header.map((_, i) => Math.max(header[i].length, ...rows.map((row) => row[i].length)));
  const line = (cells) => cells.map((cell, i) => cell.padEnd(widths[i])).join('  ');
  console.log('\n' + line(header));
  console.log(line(widths.map((w) => '-'.repeat(w))));
  for (const row of rows) {
    console.log(line(row));
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.repos.length === 0) {
    // Parent: one child per repository so peak RSS is measured in isolation.
    const repos = CANDIDATES.filter((repo) => fs.existsSync(repo));
    const results = [];
    const how = ensureBuilt(args.out, args.skipBuild);
    console.log(`# build: ${how} (${args.out})`);
    for (const repo of repos) {
      const child = spawnSync(process.execPath, [
        fileURLToPath(import.meta.url),
        '--repo', repo,
        '--out', args.out,
        '--skip-build',
        '--max-files', String(args.maxFiles),
        '--max-size-kb', String(args.maxSizeKb),
        '--queries', String(args.queries),
        '--json',
        ...(args.profile ? ['--profile'] : []),
      ], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
      if (child.status !== 0) {
        console.log(`== ${repo}\n  FAILED: ${child.stderr.trim().split('\n').pop() ?? child.status}`);
        continue;
      }
      const result = JSON.parse(child.stdout);
      results.push(result);
      printRepo(result);
    }
    printSummary(results);
    return;
  }
  const how = ensureBuilt(args.out, args.skipBuild);
  const mods = await loadModules(args.out);
  const result = await measureRepo(args.repos[0], mods, args);
  if (args.json) {
    process.stdout.write(JSON.stringify(result));
  } else {
    console.log(`# build: ${how} (${args.out})`);
    printRepo(result);
    printSummary([result]);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack : String(error));
  process.exit(1);
});
