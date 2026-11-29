import { globToRegExp } from '../agent/permissions';

/** One parsed .gitignore line, before it is compiled into a matcher. */
export interface GitignoreRule {
  /** The pattern with `!`, leading `/` and trailing `/` removed. */
  readonly pattern: string;
  /** `!pattern`: re-includes instead of ignoring. */
  readonly negated: boolean;
  /** Relative to the ignore file's directory rather than any depth. */
  readonly anchored: boolean;
  /** `pattern/`: only matches directories (and their descendants). */
  readonly dirOnly: boolean;
}

/** Removes trailing whitespace unless the last space is backslash-escaped. */
function stripTrailingSpaces(line: string): string {
  let end = line.length;
  while (end > 0 && (line[end - 1] === ' ' || line[end - 1] === '\t')) {
    let backslashes = 0;
    for (let i = end - 2; i >= 0 && line[i] === '\\'; i--) {
      backslashes++;
    }
    if (backslashes % 2 === 1) {
      break;
    }
    end--;
  }
  return line.slice(0, end);
}

/**
 * Parses gitignore syntax: comments, negation, anchors, directory-only
 * patterns, `*`, `?`, `**` and character classes.
 */
export function parseGitignore(text: string): GitignoreRule[] {
  const rules: GitignoreRule[] = [];
  for (const raw of text.split(/\r?\n/)) {
    let line = stripTrailingSpaces(raw);
    if (!line.trim() || line.trimStart().startsWith('#')) {
      continue;
    }
    // `\#` and `\ ` start a literal instead of a comment/trailing space.
    line = line.replace(/\\([ #])/g, '$1');
    let negated = false;
    if (line.startsWith('!')) {
      negated = true;
      line = line.slice(1);
    } else if (line.startsWith('\\!')) {
      // `\!foo` names a file called `!foo`; it is not a negation.
      line = line.slice(1);
    }
    let dirOnly = false;
    if (line.length > 1 && line.endsWith('/')) {
      dirOnly = true;
      line = line.slice(0, -1);
    }
    let anchored = false;
    if (line.startsWith('/')) {
      anchored = true;
      line = line.slice(1);
    }
    if (!line) {
      continue;
    }
    // A separator at the start or middle anchors the pattern to the file.
    if (line.includes('/')) {
      anchored = true;
    }
    rules.push({ pattern: line, negated, anchored, dirOnly });
  }
  return rules;
}

function escapeRegexChar(ch: string): string {
  return ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function findClassEnd(pattern: string, start: number): number {
  let i = start + 1;
  if (pattern[i] === '!' || pattern[i] === '^') {
    i++;
  }
  // A `]` in first position is a literal member, as in git.
  if (pattern[i] === ']') {
    i++;
  }
  for (; i < pattern.length; i++) {
    if (pattern[i] === ']') {
      return i;
    }
  }
  return -1;
}

/** Translates one gitignore pattern into a regex source (without anchors). */
function patternToSource(pattern: string): string {
  let source = '';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '\\') {
      const next = pattern[i + 1];
      if (next !== undefined) {
        source += escapeRegexChar(next);
        i++;
      } else {
        source += '\\\\';
      }
      continue;
    }
    if (ch === '*') {
      let end = i;
      while (end < pattern.length && pattern[end] === '*') {
        end++;
      }
      const run = end - i;
      if (run >= 2) {
        if (pattern[end] === '/') {
          // Leading `**/` or `a/**/b`: zero or more directories.
          source += '(?:.*/)?';
          i = end;
        } else {
          // Trailing `/**` or a bare `**`: anything, across separators.
          source += '.*';
          i = end - 1;
        }
      } else {
        source += '[^/]*';
        i = end - 1;
      }
      continue;
    }
    if (ch === '?') {
      source += '[^/]';
      continue;
    }
    if (ch === '[') {
      const close = findClassEnd(pattern, i);
      if (close !== -1) {
        let body = pattern.slice(i + 1, close);
        if (body.startsWith('!')) {
          body = `^${body.slice(1)}`;
        }
        source += `[${body}]`;
        i = close;
        continue;
      }
      source += '\\[';
      continue;
    }
    source += escapeRegexChar(ch);
  }
  return source;
}

interface CompiledRule {
  readonly regex: RegExp;
  readonly negated: boolean;
  readonly dirOnly: boolean;
}

function compileRule(rule: GitignoreRule): CompiledRule | undefined {
  try {
    let source = patternToSource(rule.pattern);
    if (!rule.anchored) {
      source = `(?:.*/)?${source}`;
    }
    return {
      regex: new RegExp(`^${source}$`),
      negated: rule.negated,
      dirOnly: rule.dirOnly,
    };
  } catch {
    // A pattern git would reject is simply ignored.
    return undefined;
  }
}

function normalizeRelPath(path: string): string {
  let value = path.replace(/\\/g, '/');
  while (value.startsWith('./')) {
    value = value.slice(2);
  }
  if (value === '.') {
    return '';
  }
  value = value.replace(/\/{2,}/g, '/');
  while (value.startsWith('/')) {
    value = value.slice(1);
  }
  while (value.endsWith('/')) {
    value = value.slice(0, -1);
  }
  return value;
}

function relativeToBase(baseDir: string, path: string): string | undefined {
  const base = normalizeRelPath(baseDir);
  const target = normalizeRelPath(path);
  if (!base) {
    return target || undefined;
  }
  if (target === base) {
    return '';
  }
  if (target.startsWith(`${base}/`)) {
    return target.slice(base.length + 1);
  }
  return undefined;
}

/** Tests a rule against a path, and against each ancestor as a directory. */
function matchesRule(
  rule: CompiledRule,
  relPath: string,
  isDir: boolean
): boolean {
  const test = (candidate: string, dir: boolean): boolean => {
    if (rule.dirOnly && !dir) {
      return false;
    }
    return rule.regex.test(candidate);
  };
  if (test(relPath, isDir)) {
    return true;
  }
  const parts = relPath.split('/');
  for (let i = 1; i < parts.length; i++) {
    if (test(parts.slice(0, i).join('/'), true)) {
      return true;
    }
  }
  return false;
}

/** Matches one set of gitignore rules; the last matching rule decides. */
export class IgnoreMatcher {
  private readonly rules: CompiledRule[] = [];

  constructor(rules: readonly GitignoreRule[]) {
    // Reversed so the first match found is the last rule in the file.
    for (let i = rules.length - 1; i >= 0; i--) {
      const compiled = compileRule(rules[i]);
      if (compiled) {
        this.rules.push(compiled);
      }
    }
  }

  /** `true` = ignored, `false` = explicitly re-included, `undefined` = no opinion. */
  decision(path: string, isDir = false): boolean | undefined {
    const rel = normalizeRelPath(path);
    if (!rel) {
      return undefined;
    }
    for (const rule of this.rules) {
      if (matchesRule(rule, rel, isDir)) {
        return !rule.negated;
      }
    }
    return undefined;
  }

  ignores(path: string, isDir = false): boolean {
    return this.decision(path, isDir) === true;
  }
}

/** Builds a matcher from already parsed rules. */
export function createMatcher(rules: readonly GitignoreRule[]): IgnoreMatcher {
  return new IgnoreMatcher(rules);
}

/** VS Code-style glob patterns (`files.exclude`), not gitignore syntax. */
class GlobMatcher {
  private readonly rules: CompiledRule[] = [];

  constructor(patterns: readonly string[]) {
    for (let i = patterns.length - 1; i >= 0; i--) {
      let pattern = patterns[i].trim();
      if (!pattern) {
        continue;
      }
      let negated = false;
      if (pattern.startsWith('!')) {
        negated = true;
        pattern = pattern.slice(1);
      }
      let dirOnly = false;
      if (pattern.length > 1 && pattern.endsWith('/')) {
        dirOnly = true;
        pattern = pattern.slice(0, -1);
      }
      if (!pattern) {
        continue;
      }
      try {
        this.rules.push({ regex: globToRegExp(pattern), negated, dirOnly });
      } catch {
        // An invalid glob contributes nothing.
      }
    }
  }

  decision(path: string, isDir = false): boolean | undefined {
    const rel = normalizeRelPath(path);
    if (!rel) {
      return undefined;
    }
    for (const rule of this.rules) {
      if (matchesRule(rule, rel, isDir)) {
        return !rule.negated;
      }
    }
    return undefined;
  }
}

export type IgnorePatternKind = 'gitignore' | 'glob';

interface Layer {
  readonly baseDir: string;
  readonly depth: number;
  readonly order: number;
  readonly decision: (path: string, isDir: boolean) => boolean | undefined;
}

/**
 * Stacks several ignore files: deeper directories are consulted first, and
 * the first decisive rule wins. Within one file the last matching rule wins.
 */
export class IgnoreStack {
  private readonly layers: Layer[] = [];
  private counter = 0;

  /** Adds raw patterns, relative to `baseDir` (workspace-relative or absolute). */
  add(patterns: readonly string[], baseDir: string, kind: IgnorePatternKind = 'gitignore'): this {
    if (!patterns.length) {
      return this;
    }
    const matcher =
      kind === 'glob'
        ? new GlobMatcher(patterns)
        : new IgnoreMatcher(parseGitignore(patterns.join('\n')));
    const normalizedBase = normalizeRelPath(baseDir);
    const depth = normalizedBase ? normalizedBase.split('/').length : 0;
    this.layers.push({
      baseDir: normalizedBase,
      depth,
      order: this.counter++,
      decision: (path, isDir) => matcher.decision(path, isDir),
    });
    this.layers.sort((a, b) => b.depth - a.depth || b.order - a.order);
    return this;
  }

  /** Whether `path` is ignored by any layer. */
  ignores(path: string, isDir = false): boolean {
    const target = normalizeRelPath(path);
    if (!target) {
      return false;
    }
    for (const layer of this.layers) {
      const rel = relativeToBase(layer.baseDir, target);
      if (rel === undefined || rel === '') {
        continue;
      }
      const decision = layer.decision(rel, isDir);
      if (decision !== undefined) {
        return decision;
      }
    }
    return false;
  }
}
