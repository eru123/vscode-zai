#!/usr/bin/env node
/**
 * End-to-end runner: launches a real VS Code extension host with this extension
 * loaded (`@vscode/test-electron`), opens a throwaway workspace and runs the
 * suite in e2e/suite/index.ts (compiled to out/e2e/suite/index.js).
 *
 * The Z.AI key comes from ZAI_API_KEY, or from /tmp/zai-key, and is handed to the
 * extension host through the environment only (ApiKeyStore's ZAI_API_KEY fallback). It is
 * never written anywhere and never printed.
 *
 * Usage: npm run test:e2e   (or: node e2e/runTests.mjs after npm run compile)
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as nodePath from 'node:path';
import { fileURLToPath } from 'node:url';
import { runTests, TestRunFailedError } from '@vscode/test-electron';

const here = nodePath.dirname(fileURLToPath(import.meta.url));
const repo = nodePath.resolve(here, '..');
const KEY_FILE = '/tmp/zai-key';
/** Hard stop for the whole run; the suite has its own per-turn timeouts. */
const RUN_TIMEOUT_MS = 15 * 60_000;

// A Linux box with no display cannot start Electron; xvfb-run stands in for one.
if (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
  const wrapped = spawnSync('xvfb-run', ['-a', process.execPath, fileURLToPath(import.meta.url)], {
    stdio: 'inherit',
  });
  process.exit(wrapped.status ?? 1);
}

function readKey() {
  // The environment wins; the file is a convenience for machines that keep the
  // key out of the shell profile.
  const fromEnv = (process.env.ZAI_API_KEY ?? '').trim();
  if (fromEnv) {
    return fromEnv;
  }
  if (!existsSync(KEY_FILE)) {
    throw new Error(`Set ZAI_API_KEY or create ${KEY_FILE} with the key.`);
  }
  const key = readFileSync(KEY_FILE, 'utf8').trim();
  if (!key) {
    throw new Error(`The key file ${KEY_FILE} is empty.`);
  }
  return key;
}

/** A small workspace with something worth reading and indexing. */
function createWorkspace() {
  const dir = mkdtempSync(nodePath.join(tmpdir(), 'zai-e2e-workspace-'));
  writeFileSync(
    nodePath.join(dir, 'README.md'),
    [
      '# zai-e2e fixture',
      '',
      'A tiny workspace for the ZAI extension end-to-end test.',
      'The app lives in `src/app.ts` and exposes `greet()` and `add()`.',
      '',
    ].join('\n')
  );
  mkdirSync(nodePath.join(dir, 'src'));
  writeFileSync(
    nodePath.join(dir, 'src', 'app.ts'),
    [
      '// The app entry point of the zai-e2e fixture.',
      '',
      '/** Greets someone by name. */',
      'export function greet(name: string): string {',
      '  return `Hello, ${name}!`;',
      '}',
      '',
      '/** Adds two numbers. */',
      'export function add(a: number, b: number): number {',
      '  return a + b;',
      '}',
      '',
    ].join('\n')
  );
  writeFileSync(
    nodePath.join(dir, 'package.json'),
    `${JSON.stringify({ name: 'zai-e2e-fixture', version: '0.0.0', private: true }, null, 2)}\n`
  );
  return dir;
}

const startedAt = Date.now();
let workspaceDir;
let watchdog;
try {
  workspaceDir = createWorkspace();
  console.log(`[e2e] repo:      ${repo}`);
  console.log(`[e2e] workspace: ${workspaceDir}`);
  console.log('[e2e] launching VS Code (the first run downloads it, 1-2 min)...');

  const run = runTests({
    extensionDevelopmentPath: repo,
    extensionTestsPath: nodePath.join(repo, 'out', 'e2e', 'suite'),
    launchArgs: [
      workspaceDir,
      '--disable-extensions',
      '--skip-welcome',
      '--skip-release-notes',
      // On macOS/Linux the main process merges the login shell's environment
      // OVER its own ({...process.env, ...shellEnv}), so a ZAI_API_KEY in
      // ~/.profile would silently replace the one passed here. This skips that.
      '--force-disable-user-env',
    ],
    extensionTestsEnv: {
      ZAI_API_KEY: readKey(),
      ZAI_E2E_WORKSPACE: workspaceDir,
    },
  });
  watchdog = setTimeout(() => {
    console.error(`[e2e] the run exceeded ${RUN_TIMEOUT_MS / 1000}s; giving up`);
    process.exit(2);
  }, RUN_TIMEOUT_MS);
  const code = await run;
  clearTimeout(watchdog);
  const seconds = ((Date.now() - startedAt) / 1000).toFixed(0);
  console.log(`[e2e] ${code === 0 ? 'PASSED' : `FAILED (exit code ${code})`} in ${seconds}s`);
  process.exitCode = code === 0 ? 0 : 1;
} catch (error) {
  clearTimeout(watchdog);
  if (error instanceof TestRunFailedError) {
    console.error(`[e2e] FAILED: ${error.message} (the suite's own report is above)`);
  } else {
    console.error('[e2e] FAILED:', error instanceof Error ? error.message : String(error));
  }
  process.exitCode = 1;
} finally {
  if (workspaceDir) {
    rmSync(workspaceDir, { recursive: true, force: true });
  }
}
