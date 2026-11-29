/** A named declaration found in a source file. */
export type SymbolKind =
  | 'function'
  | 'method'
  | 'class'
  | 'interface'
  | 'type'
  | 'const'
  | 'variable'
  | 'struct'
  | 'enum'
  | 'other';

export interface OutlineSymbol {
  name: string;
  kind: SymbolKind;
  /** 1-based line of the declaration. */
  line: number;
  /** 1-based line of the closing brace/last indented line, when known. */
  endLine?: number;
}

/** The name the rest of the index uses for an outline symbol. */
export type Symbol = OutlineSymbol;

export interface SymbolRange {
  symbol: Symbol;
  startLine: number;
  endLine: number;
}

const TS_LANGUAGES = new Set([
  'typescript',
  'typescriptreact',
  'javascript',
  'javascriptreact',
  'ts',
  'tsx',
  'js',
  'jsx',
  'mjs',
  'cjs',
]);

const CONTROL_WORDS = new Set([
  'if',
  'for',
  'while',
  'switch',
  'catch',
  'return',
  'function',
  'do',
  'try',
  'else',
  'new',
  'typeof',
  'await',
  'yield',
  'delete',
  'void',
  'in',
  'of',
  'case',
  'with',
  'throws',
]);

/** Drops line comments and string/template contents so braces are not fooled. */
function stripCode(line: string, hashComments = false): string {
  let out = '';
  let quote: string | undefined;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === quote) {
        quote = undefined;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '/' && line[i + 1] === '/') {
      break;
    }
    if (hashComments && ch === '#') {
      break;
    }
    out += ch;
  }
  return out;
}

/** Finds the line of the brace that closes a block opened on `startLine`. */
function braceEnd(lines: string[], startLine: number): number | undefined {
  let depth = 0;
  let opened = false;
  for (let i = startLine - 1; i < lines.length; i++) {
    for (const ch of stripCode(lines[i])) {
      if (ch === '{') {
        depth++;
        opened = true;
      } else if (ch === '}') {
        depth--;
        if (opened && depth <= 0) {
          return i + 1;
        }
      }
    }
  }
  return opened ? lines.length : undefined;
}

/** Python blocks end where indentation returns to the declaration's level. */
function indentationEnd(lines: string[], startLine: number): number {
  const baseIndent = /^\s*/.exec(lines[startLine - 1])?.[0].length ?? 0;
  let end = startLine;
  for (let i = startLine; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) {
      continue;
    }
    const indent = /^\s*/.exec(line)?.[0].length ?? 0;
    if (indent > baseIndent) {
      end = i + 1;
    } else {
      break;
    }
  }
  return end;
}

function push(
  out: Symbol[],
  lines: string[],
  name: string,
  kind: SymbolKind,
  line: number,
  useBraces: boolean
): void {
  out.push({
    name,
    kind,
    line,
    ...(useBraces ? { endLine: braceEnd(lines, line) } : {}),
  });
}

const TS_CLASS =
  /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/;
const TS_INTERFACE = /^\s*(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)/;
const TS_TYPE = /^\s*(?:export\s+)?type\s+([A-Za-z_$][\w$]*)\s*=/;
const TS_ENUM = /^\s*(?:export\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)/;
const TS_FUNCTION =
  /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/;
const TS_ARROW =
  /^(\s*)(?:export\s+)?(const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/;
const TS_VARIABLE =
  /^(\s*)(?:export\s+)?(const|let|var)\s+([A-Za-z_$][\w$]*)/;
const TS_METHOD =
  /^(\s+)(?:(?:public|private|protected|static|readonly|override|abstract|get|set|async)\s+)*([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\([^)]*\)\s*(?::\s*[^{;=]+)?\{/;
const TS_PROPERTY_ARROW =
  /^(\s+)(?:(?:public|private|protected|static|readonly|override|abstract)\s+)*([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/;

function extractTsLike(text: string): Symbol[] {
  const lines = text.split(/\r?\n/);
  const out: Symbol[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = stripCode(lines[i]);
    const lineNo = i + 1;
    const indented = /^\s/.test(line);

    // Declarations are only top-level; indented lines may be class members.
    if (!indented) {
      let match = TS_ENUM.exec(line);
      if (match) {
        push(out, lines, match[1], 'enum', lineNo, true);
        continue;
      }
      match = TS_CLASS.exec(line);
      if (match) {
        push(out, lines, match[1], 'class', lineNo, true);
        continue;
      }
      match = TS_INTERFACE.exec(line);
      if (match) {
        push(out, lines, match[1], 'interface', lineNo, true);
        continue;
      }
      match = TS_TYPE.exec(line);
      if (match) {
        push(out, lines, match[1], 'type', lineNo, true);
        continue;
      }
      match = TS_FUNCTION.exec(line);
      if (match) {
        push(out, lines, match[1], 'function', lineNo, true);
        continue;
      }
      match = TS_ARROW.exec(line);
      if (match) {
        push(out, lines, match[3], 'function', lineNo, true);
        continue;
      }
      match = TS_VARIABLE.exec(line);
      if (match) {
        push(out, lines, match[3], match[2] === 'const' ? 'const' : 'variable', lineNo, false);
        continue;
      }
      continue;
    }

    let match = TS_METHOD.exec(line);
    if (match && !CONTROL_WORDS.has(match[2])) {
      push(out, lines, match[2], 'method', lineNo, true);
      continue;
    }
    match = TS_PROPERTY_ARROW.exec(line);
    if (match && !CONTROL_WORDS.has(match[2])) {
      push(out, lines, match[2], 'method', lineNo, true);
    }
  }
  return out;
}

const PY_DEF = /^(\s*)(async\s+)?def\s+([A-Za-z_]\w*)\s*\(/;
const PY_CLASS = /^(\s*)class\s+([A-Za-z_]\w*)/;
const PY_CONST = /^(\s*)([A-Z][A-Z0-9_]{1,})\s*(?::[^=]+)?=/;

function extractPython(text: string): Symbol[] {
  const lines = text.split(/\r?\n/);
  const out: Symbol[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = stripCode(lines[i], true);
    const lineNo = i + 1;
    let match = PY_DEF.exec(line);
    if (match) {
      const kind: SymbolKind = match[1] ? 'method' : 'function';
      out.push({ name: match[3], kind, line: lineNo, endLine: indentationEnd(lines, lineNo) });
      continue;
    }
    match = PY_CLASS.exec(line);
    if (match) {
      out.push({ name: match[2], kind: 'class', line: lineNo, endLine: indentationEnd(lines, lineNo) });
      continue;
    }
    match = PY_CONST.exec(line);
    if (match && match[1] === '') {
      out.push({ name: match[2], kind: 'const', line: lineNo, endLine: lineNo });
    }
  }
  return out;
}

const PHP_TYPE =
  /^(\s*)(?:abstract\s+|final\s+)*(class|interface|trait)\s+([A-Za-z_]\w*)/;
const PHP_FUNCTION =
  /^(\s*)(?:(?:public|private|protected|static|abstract|final)\s+)*function\s+&?\s*([A-Za-z_]\w*)\s*\(/;
const PHP_CONST =
  /^(\s*)(?:(?:public|private|protected|static)\s+)?const\s+([A-Za-z_]\w*)/;

function extractPhp(text: string): Symbol[] {
  const lines = text.split(/\r?\n/);
  const out: Symbol[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = stripCode(lines[i], true);
    const lineNo = i + 1;
    let match = PHP_TYPE.exec(line);
    if (match) {
      const kind: SymbolKind = match[2] === 'interface' ? 'interface' : 'class';
      push(out, lines, match[3], kind, lineNo, true);
      continue;
    }
    match = PHP_FUNCTION.exec(line);
    if (match) {
      push(out, lines, match[2], match[1] ? 'method' : 'function', lineNo, true);
      continue;
    }
    match = PHP_CONST.exec(line);
    if (match) {
      push(out, lines, match[2], 'const', lineNo, false);
    }
  }
  return out;
}

const GO_FUNC = /^func\s+(\([^)]*\)\s*)?([A-Za-z_]\w*)\s*\(/;
const GO_STRUCT = /^type\s+([A-Za-z_]\w*)\s+struct\b/;
const GO_INTERFACE = /^type\s+([A-Za-z_]\w*)\s+interface\b/;
const GO_TYPE = /^type\s+([A-Za-z_]\w*)\s+\w/;
const GO_CONST = /^const\s+([A-Za-z_]\w*)\s*(?:[\w[\]*]+\s*)?=/;
const GO_VAR = /^var\s+([A-Za-z_]\w*)\s/;

function extractGo(text: string): Symbol[] {
  const lines = text.split(/\r?\n/);
  const out: Symbol[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = stripCode(lines[i]);
    const lineNo = i + 1;
    let match = GO_STRUCT.exec(line) ?? GO_INTERFACE.exec(line) ?? GO_TYPE.exec(line);
    if (match) {
      const kind: SymbolKind = line.includes('struct')
        ? 'struct'
        : line.includes('interface')
          ? 'interface'
          : 'type';
      push(out, lines, match[1], kind, lineNo, true);
      continue;
    }
    match = GO_FUNC.exec(line);
    if (match) {
      push(out, lines, match[2], match[1] ? 'method' : 'function', lineNo, true);
      continue;
    }
    match = GO_CONST.exec(line) ?? GO_VAR.exec(line);
    if (match) {
      push(out, lines, match[1], line.startsWith('var') ? 'variable' : 'const', lineNo, false);
    }
  }
  return out;
}

const RUST_FN =
  /^(\s*)(?:pub(?:\([^)]*\))?\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+([A-Za-z_]\w*)/;
const RUST_ITEM =
  /^(\s*)(?:pub(?:\([^)]*\))?\s+)?(struct|enum|trait|type|union)\s+([A-Za-z_]\w*)/;
const RUST_IMPL =
  /^(\s*)(?:pub(?:\([^)]*\))?\s+)?impl(?:<[^>]*>)?\s+(?:[\w:]+(?:<[^>]*>)?\s+for\s+)?([A-Za-z_][\w:]*)/;
const RUST_CONST =
  /^(\s*)(?:pub(?:\([^)]*\))?\s+)?(const|static)\s+(?:mut\s+)?([A-Za-z_]\w*)\s*:/;

function extractRust(text: string): Symbol[] {
  const lines = text.split(/\r?\n/);
  const out: Symbol[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = stripCode(lines[i]);
    const lineNo = i + 1;
    let match = RUST_ITEM.exec(line);
    if (match) {
      const kind: SymbolKind =
        match[2] === 'struct'
          ? 'struct'
          : match[2] === 'enum'
            ? 'enum'
            : match[2] === 'trait'
              ? 'interface'
              : 'type';
      push(out, lines, match[3], kind, lineNo, true);
      continue;
    }
    match = RUST_IMPL.exec(line);
    if (match) {
      push(out, lines, match[2], 'other', lineNo, true);
      continue;
    }
    match = RUST_FN.exec(line);
    if (match) {
      push(out, lines, match[2], match[1] ? 'method' : 'function', lineNo, true);
      continue;
    }
    match = RUST_CONST.exec(line);
    if (match && match[1] === '') {
      push(out, lines, match[3], match[2] === 'const' ? 'const' : 'variable', lineNo, false);
    }
  }
  return out;
}

const JAVA_TYPE =
  /^(\s*)(?:(?:public|private|protected|static|final|abstract|sealed|partial|internal)\s+)*(class|interface|enum|record|struct)\s+([A-Za-z_]\w*)/;
const JAVA_METHOD =
  /^(\s+).*?\b([A-Za-z_]\w*)\s*\([^;]*\)\s*(?:throws\s+[\w.,\s]+)?\s*\{/;

function extractJavaLike(text: string): Symbol[] {
  const lines = text.split(/\r?\n/);
  const out: Symbol[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = stripCode(lines[i]);
    const lineNo = i + 1;
    let match = JAVA_TYPE.exec(line);
    if (match) {
      const kind: SymbolKind =
        match[2] === 'interface' ? 'interface' : match[2] === 'enum' ? 'enum' : 'class';
      push(out, lines, match[3], kind, lineNo, true);
      continue;
    }
    match = JAVA_METHOD.exec(line);
    const firstWord = line.trim().split(/[^A-Za-z0-9_$]/)[0];
    if (match && !CONTROL_WORDS.has(match[2]) && !CONTROL_WORDS.has(firstWord)) {
      push(out, lines, match[2], 'method', lineNo, true);
    }
  }
  return out;
}

/** Extracts top-level declarations with conservative, line-based regexes. */
export function extractSymbols(text: string, languageId: string): Symbol[] {
  const id = languageId.toLowerCase();
  let symbols: Symbol[];
  if (TS_LANGUAGES.has(id)) {
    symbols = extractTsLike(text);
  } else if (id === 'python' || id === 'py') {
    symbols = extractPython(text);
  } else if (id === 'php') {
    symbols = extractPhp(text);
  } else if (id === 'go') {
    symbols = extractGo(text);
  } else if (id === 'rust' || id === 'rs') {
    symbols = extractRust(text);
  } else if (id === 'java' || id === 'csharp' || id === 'c#' || id === 'cs') {
    symbols = extractJavaLike(text);
  } else {
    return [];
  }
  return symbols.sort((a, b) => a.line - b.line);
}

/** Spans of the top-level (non-method) symbols, covering the whole file. */
export function symbolRanges(symbols: readonly Symbol[], lineCount: number): SymbolRange[] {
  const topLevel = symbols
    .filter((symbol) => symbol.kind !== 'method')
    .sort((a, b) => a.line - b.line);
  const ranges: SymbolRange[] = [];
  for (let i = 0; i < topLevel.length; i++) {
    const symbol = topLevel[i];
    const next = topLevel[i + 1];
    const cap = next ? next.line - 1 : Math.max(lineCount, symbol.line);
    const end = Math.min(symbol.endLine ?? cap, cap);
    ranges.push({ symbol, startLine: symbol.line, endLine: Math.max(symbol.line, end) });
  }
  return ranges;
}
