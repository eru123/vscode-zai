import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chunkFile } from '../src/index/chunk';

function twoFunctionFile(): { text: string; lineCount: number } {
  const lines: string[] = ['import x from "x";', ''];
  lines.push('export function alpha(): void {');
  for (let i = 0; i < 24; i++) {
    lines.push('  const a = 1;');
  }
  lines.push('}', '');
  lines.push('export function beta(): void {');
  for (let i = 0; i < 24; i++) {
    lines.push('  const b = 2;');
  }
  lines.push('}');
  return { text: lines.join('\n'), lineCount: lines.length };
}

test('chunks split at top-level symbol boundaries for TypeScript', () => {
  const { text } = twoFunctionFile();
  const chunks = chunkFile(text, 'typescript');
  assert.equal(chunks.length, 2);
  assert.equal(chunks[0].startLine, 1);
  assert.equal(chunks[0].endLine, 28);
  assert.equal(chunks[0].symbol, 'alpha');
  assert.equal(chunks[1].startLine, 30);
  assert.equal(chunks[1].endLine, 55);
  assert.equal(chunks[1].symbol, 'beta');
  assert.match(chunks[0].text, /export function alpha/);
  assert.match(chunks[1].text, /export function beta/);
});

test('long symbol spans become overlapping windows that keep the symbol', () => {
  const lines: string[] = ['export function big(): void {'];
  for (let i = 0; i < 500; i++) {
    lines.push('  const x = 1;');
  }
  lines.push('}');
  const chunks = chunkFile(lines.join('\n'), 'typescript', {
    maxLines: 100,
    overlap: 20,
  });
  assert.ok(chunks.length > 1);
  assert.equal(chunks[0].startLine, 1);
  assert.equal(chunks[0].endLine, 100);
  assert.equal(chunks[1].startLine, 81);
  assert.equal(chunks[1].endLine, 180);
  assert.ok(chunks.every((chunk) => chunk.symbol === 'big'));
});

test('unknown languages fall back to fixed windows with overlap', () => {
  const lines = Array.from({ length: 500 }, (_, i) => `line ${i + 1}`);
  const chunks = chunkFile(lines.join('\n'), 'plaintext', { maxLines: 100, overlap: 20 });
  assert.equal(chunks[0].startLine, 1);
  assert.equal(chunks[0].endLine, 100);
  assert.equal(chunks[1].startLine, 81);
  assert.equal(chunks[1].endLine, 180);
  assert.equal(chunks[chunks.length - 1].endLine, 500);
  assert.ok(chunks.every((chunk) => chunk.symbol === undefined));
});

test('empty and whitespace-only files produce no chunks', () => {
  assert.deepEqual(chunkFile('', 'typescript'), []);
  assert.deepEqual(chunkFile('   \n\t\n', 'typescript'), []);
});

test('maxChunks caps the number of chunks', () => {
  const lines = Array.from({ length: 1000 }, (_, i) => `line ${i + 1}`);
  const chunks = chunkFile(lines.join('\n'), 'plaintext', {
    maxLines: 50,
    overlap: 10,
    maxChunks: 3,
  });
  assert.equal(chunks.length, 3);
  assert.ok(chunks.every((chunk) => chunk.endLine - chunk.startLine + 1 <= 50));
});

test('chunks never exceed maxLines and cover the whole file', () => {
  const { text, lineCount } = twoFunctionFile();
  const chunks = chunkFile(text, 'typescript', { maxLines: 40, overlap: 5 });
  assert.equal(chunks[0].startLine, 1);
  assert.equal(chunks[chunks.length - 1].endLine, lineCount);
  assert.ok(chunks.every((chunk) => chunk.endLine - chunk.startLine + 1 <= 40));
});
