import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatDiagnostics, resolveAttachments, type AttachmentResolverDeps } from '../src/chat/contextRefs';
import type { AttachmentRef } from '../src/chat/types';

const encoder = new TextEncoder();

function deps(overrides: Partial<AttachmentResolverDeps> = {}): AttachmentResolverDeps {
  return {
    readFile: async () => encoder.encode('hello world'),
    maxChars: 100,
    secretPatterns: ['.env', '*.pem'],
    workspaceFolders: ['/work'],
    ...overrides,
  };
}

function fileRef(path: string, content?: string): AttachmentRef {
  return { kind: 'file', label: path, path, content };
}

test('file refs are read and keep their label and path', async () => {
  const [ref] = await resolveAttachments([fileRef('/work/src/app.ts')], deps());
  assert.equal(ref.kind, 'file');
  assert.equal(ref.label, '/work/src/app.ts');
  assert.equal(ref.path, '/work/src/app.ts');
  assert.equal(ref.content, 'hello world');
});

test('relative paths resolve against the first workspace folder', async () => {
  const seen: string[] = [];
  const [ref] = await resolveAttachments(
    [fileRef('src/app.ts')],
    deps({
      readFile: async (path) => {
        seen.push(path);
        return encoder.encode(path);
      },
    })
  );
  assert.deepEqual(seen, ['/work/src/app.ts']);
  assert.equal(ref.content, '/work/src/app.ts');
});

test('files that look like secrets are refused without being read', async () => {
  let read = false;
  const [env, pem] = await resolveAttachments(
    [fileRef('/work/.env'), fileRef('/work/certs/server.pem')],
    deps({
      readFile: async () => {
        read = true;
        return encoder.encode('SECRET');
      },
    })
  );
  assert.equal(read, false);
  assert.equal(env.content, 'Refused: this file looks like a secret');
  assert.equal(pem.content, 'Refused: this file looks like a secret');
});

test('long content is capped with a truncation marker', async () => {
  const [ref] = await resolveAttachments(
    [fileRef('/work/big.log')],
    deps({
      maxChars: 10,
      readFile: async () => encoder.encode('abcdefghijklmnopqrstuvwxyz'),
    })
  );
  assert.ok(ref.content);
  assert.ok(ref.content.endsWith('[truncated]'), ref.content);
  assert.ok(ref.content.startsWith('abcdefghij'));
  assert.ok(ref.content.length <= 10 + '\n[truncated]'.length);
});

test('refs that already carry content pass through untouched', async () => {
  let read = false;
  const original: AttachmentRef = { kind: 'selection', label: 'Selection in a.ts:1-1', content: 'x = 1;' };
  const [ref] = await resolveAttachments(
    [original],
    deps({
      readFile: async () => {
        read = true;
        return encoder.encode('nope');
      },
    })
  );
  assert.equal(read, false);
  assert.deepEqual(ref, original);
});

test('unreadable files report the error instead of throwing', async () => {
  const [ref] = await resolveAttachments(
    [fileRef('/work/missing.ts')],
    deps({
      readFile: async () => {
        throw new Error('ENOENT');
      },
    })
  );
  assert.match(ref.content ?? '', /^Error: could not read file: ENOENT$/);
});

test('a stat that reports a huge file refuses it before reading', async () => {
  let read = false;
  const [ref] = await resolveAttachments(
    [fileRef('/work/huge.bin')],
    deps({
      maxChars: 10,
      stat: async () => ({ size: 10_000 }),
      readFile: async () => {
        read = true;
        return encoder.encode('huge');
      },
    })
  );
  assert.equal(read, false);
  assert.equal(ref.content, 'Refused: this file is too large to attach');
});

test('formatDiagnostics renders one line per entry', () => {
  const text = formatDiagnostics([
    { file: 'a.ts', line: 12, character: 5, severity: 'error', message: 'Cannot find name x.', source: 'ts' },
    { file: 'b.ts', line: 3, character: 1, severity: 'warning', message: 'Unused variable.' },
  ]);
  assert.equal(
    text,
    '- a.ts:12:5 [error] Cannot find name x. (ts)\n- b.ts:3:1 [warning] Unused variable.'
  );
  assert.equal(formatDiagnostics([]), 'No diagnostics.');
});
