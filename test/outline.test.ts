import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractSymbols, symbolRanges } from '../src/index/outline';

const TS_FILE = [
  'export class Foo {',
  '  constructor() {}',
  '  bar(): number { return 1; }',
  '  baz = (x: number) => x + 1;',
  '}',
  '',
  'export function qux(): void {}',
  'export const handler = async (req: Request) => {',
  '  return req;',
  '};',
  'const LIMIT = 10;',
  'let counter = 0;',
  'export type Shape = { size: number };',
  'export enum Color { Red }',
].join('\n');

test('TypeScript: class, methods, functions, const, arrow, type, enum', () => {
  const symbols = extractSymbols(TS_FILE, 'typescript');
  assert.deepEqual(
    symbols.map((symbol) => [symbol.name, symbol.kind, symbol.line]),
    [
      ['Foo', 'class', 1],
      ['constructor', 'method', 2],
      ['bar', 'method', 3],
      ['baz', 'method', 4],
      ['qux', 'function', 7],
      ['handler', 'function', 8],
      ['LIMIT', 'const', 11],
      ['counter', 'variable', 12],
      ['Shape', 'type', 13],
      ['Color', 'enum', 14],
    ]
  );
  assert.equal(symbols[0].endLine, 5);
  assert.equal(symbols[4].endLine, 7);
  assert.equal(symbols[5].endLine, 10);
});

test('Python: def, async def, class, method and UPPER_CONST', () => {
  const text = [
    'import os',
    '',
    'def load(path):',
    '    return path',
    '',
    'async def fetch(url):',
    '    return url',
    '',
    'class Service:',
    '    def run(self):',
    '        return 1',
    '',
    'MAX_SIZE = 10',
  ].join('\n');
  const symbols = extractSymbols(text, 'python');
  assert.deepEqual(
    symbols.map((symbol) => [symbol.name, symbol.kind, symbol.line]),
    [
      ['load', 'function', 3],
      ['fetch', 'function', 6],
      ['Service', 'class', 9],
      ['run', 'method', 10],
      ['MAX_SIZE', 'const', 13],
    ]
  );
  assert.equal(symbols[0].endLine, 4);
  assert.equal(symbols[2].endLine, 11);
});

test('PHP: class, method and function', () => {
  const text = [
    '<?php',
    'namespace App;',
    'final class Foo',
    '{',
    '    public function bar(): int',
    '    {',
    '        return 1;',
    '    }',
    '}',
    'function helper($x) {',
    '    return $x;',
    '}',
  ].join('\n');
  const symbols = extractSymbols(text, 'php');
  assert.deepEqual(
    symbols.map((symbol) => [symbol.name, symbol.kind, symbol.line]),
    [
      ['Foo', 'class', 3],
      ['bar', 'method', 5],
      ['helper', 'function', 10],
    ]
  );
  assert.equal(symbols[0].endLine, 9);
  assert.equal(symbols[1].endLine, 8);
});

test('Go: struct, method, function, const', () => {
  const text = [
    'package main',
    '',
    'type Server struct {',
    '\tAddr string',
    '}',
    '',
    'func (s *Server) Start() error {',
    '\treturn nil',
    '}',
    '',
    'func NewServer() *Server {',
    '\treturn &Server{}',
    '}',
    '',
    'const DefaultAddr = ":8080"',
  ].join('\n');
  const symbols = extractSymbols(text, 'go');
  assert.deepEqual(
    symbols.map((symbol) => [symbol.name, symbol.kind, symbol.line]),
    [
      ['Server', 'struct', 3],
      ['Start', 'method', 7],
      ['NewServer', 'function', 11],
      ['DefaultAddr', 'const', 15],
    ]
  );
});

test('Rust and Java/C# extract their basic declarations', () => {
  const rust = extractSymbols(
    [
      'pub struct Config { name: String }',
      'impl Config {',
      '    fn new() -> Self { Self { name: String::new() } }',
      '}',
      'fn main() { let x = 1; }',
    ].join('\n'),
    'rust'
  );
  assert.deepEqual(
    rust.map((symbol) => [symbol.name, symbol.kind]),
    [
      ['Config', 'struct'],
      ['Config', 'other'],
      ['new', 'method'],
      ['main', 'function'],
    ]
  );

  const java = extractSymbols(
    [
      'public class App {',
      '    private int count;',
      '',
      '    public int getCount() {',
      '        return count;',
      '    }',
      '}',
    ].join('\n'),
    'java'
  );
  assert.deepEqual(
    java.map((symbol) => [symbol.name, symbol.kind, symbol.line]),
    [
      ['App', 'class', 1],
      ['getCount', 'method', 4],
    ]
  );
});

test('unknown languages return no symbols', () => {
  assert.deepEqual(extractSymbols('whatever', 'brainfuck'), []);
  assert.deepEqual(extractSymbols('', 'typescript'), []);
});

test('symbolRanges covers top-level symbols only', () => {
  const symbols = extractSymbols(TS_FILE, 'typescript');
  const ranges = symbolRanges(symbols, 14);
  assert.deepEqual(
    ranges.map((range) => [range.symbol.name, range.startLine, range.endLine]),
    [
      ['Foo', 1, 5],
      ['qux', 7, 7],
      ['handler', 8, 10],
      ['LIMIT', 11, 11],
      ['counter', 12, 12],
      ['Shape', 13, 13],
      ['Color', 14, 14],
    ]
  );
});
