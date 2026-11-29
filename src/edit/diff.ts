/** One exact-string replacement. */
export interface ExactEdit {
  old_string: string;
  new_string: string;
  /** Change every occurrence instead of refusing an ambiguous match. */
  replace_all?: boolean;
}

/** Why an exact edit could not be applied, in words the model can act on. */
export class EditError extends Error {
  readonly code: 'not_found' | 'ambiguous';

  constructor(code: 'not_found' | 'ambiguous', message: string) {
    super(message);
    this.name = 'EditError';
    this.code = code;
  }
}

/** The text on one line, quoted, so an error message stays readable. */
function snippet(text: string, max = 80): string {
  const body = text.length > max ? `${text.slice(0, max - 3)}...` : text;
  return JSON.stringify(body);
}

/** Positions of the non-overlapping occurrences of `needle`, in order. */
function occurrences(text: string, needle: string): number[] {
  if (needle.length === 0) {
    return [];
  }
  const positions: number[] = [];
  let from = 0;
  for (;;) {
    const at = text.indexOf(needle, from);
    if (at < 0) {
      break;
    }
    positions.push(at);
    from = at + needle.length;
  }
  return positions;
}

/**
 * Applies exact-string edits in order, each to the result of the one before.
 * Throws `EditError` when an old_string is missing or matches more than one
 * place without replace_all, so the model can retry with a better anchor.
 */
export function applyExactEdits(
  text: string,
  edits: readonly ExactEdit[]
): { text: string; count: number } {
  let current = text;
  let count = 0;
  for (const [index, edit] of edits.entries()) {
    if (edit.old_string === '') {
      throw new EditError(
        'not_found',
        `Edit ${index + 1} has an empty old_string; give the exact text to replace.`
      );
    }
    const hits = occurrences(current, edit.old_string);
    if (hits.length === 0) {
      throw new EditError(
        'not_found',
        `Edit ${index + 1}: old_string not found in the file: ${snippet(edit.old_string)}. ` +
          'Check the indentation and copy the text exactly as it appears.'
      );
    }
    if (hits.length > 1 && !edit.replace_all) {
      throw new EditError(
        'ambiguous',
        `Edit ${index + 1}: old_string matches ${hits.length} places: ${snippet(edit.old_string)}. ` +
          'Include more surrounding lines to make it unique, or set replace_all to change every occurrence.'
      );
    }
    const positions = edit.replace_all ? hits : hits.slice(0, 1);
    let out = '';
    let cursor = 0;
    for (const at of positions) {
      out += current.slice(cursor, at) + edit.new_string;
      cursor = at + edit.old_string.length;
    }
    out += current.slice(cursor);
    current = out;
    count += positions.length;
  }
  return { text: current, count };
}

/** How many lines a text has, the way `wc -l` plus an unterminated last line count; empty is none. */
export function countLines(text: string): number {
  if (text.length === 0) {
    return 0;
  }
  return text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
}

interface Lines {
  lines: string[];
  /** Whether the text ends with a line break, which split() turns into a phantom line. */
  finalNewline: boolean;
}

function splitLines(text: string): Lines {
  if (text.length === 0) {
    return { lines: [], finalNewline: false };
  }
  const parts = text.split('\n');
  const finalNewline = parts[parts.length - 1] === '';
  if (finalNewline) {
    parts.pop();
  }
  return { lines: parts, finalNewline };
}

type OpType = 'ctx' | 'del' | 'add';

interface Op {
  type: OpType;
  line: string;
}

/** Above this many table cells the LCS falls back to a whole-span replacement. */
const MAX_LCS_CELLS = 4_000_000;

/** Longest-common-subsequence walk over two line arrays: context, deletions, additions. */
function lcsOps(a: readonly string[], b: readonly string[]): Op[] {
  const n = a.length;
  const m = b.length;
  const width = m + 1;
  // lengths[i * width + j] is the LCS length of a[i..] and b[j..]
  const lengths = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lengths[i * width + j] =
        a[i] === b[j]
          ? lengths[(i + 1) * width + j + 1] + 1
          : Math.max(lengths[(i + 1) * width + j], lengths[i * width + j + 1]);
    }
  }
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ type: 'ctx', line: a[i] });
      i++;
      j++;
    } else if (lengths[(i + 1) * width + j] >= lengths[i * width + j + 1]) {
      ops.push({ type: 'del', line: a[i] });
      i++;
    } else {
      ops.push({ type: 'add', line: b[j] });
      j++;
    }
  }
  for (; i < n; i++) {
    ops.push({ type: 'del', line: a[i] });
  }
  for (; j < m; j++) {
    ops.push({ type: 'add', line: b[j] });
  }
  return ops;
}

/** Trims the common head and tail so the LCS table only covers what changed. */
function diffLines(a: readonly string[], b: readonly string[]): Op[] {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) {
    start++;
  }
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const ops: Op[] = [];
  for (let i = 0; i < start; i++) {
    ops.push({ type: 'ctx', line: a[i] });
  }
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  if (midA.length * midB.length > MAX_LCS_CELLS) {
    for (const line of midA) {
      ops.push({ type: 'del', line });
    }
    for (const line of midB) {
      ops.push({ type: 'add', line });
    }
  } else {
    ops.push(...lcsOps(midA, midB));
  }
  for (let i = endA; i < a.length; i++) {
    ops.push({ type: 'ctx', line: a[i] });
  }
  return ops;
}

interface Hunk {
  /** Half-open range of ops the hunk shows. */
  start: number;
  stop: number;
}

/** Groups changed ops into hunks, keeping `context` unchanged lines on each side. */
function hunksOf(ops: readonly Op[], context: number): Hunk[] {
  const hunks: Hunk[] = [];
  let i = 0;
  while (i < ops.length) {
    if (ops[i].type === 'ctx') {
      i++;
      continue;
    }
    const start = Math.max(0, i - context);
    let last = i;
    let j = i + 1;
    while (j < ops.length) {
      if (ops[j].type !== 'ctx') {
        last = j;
        j++;
        continue;
      }
      let k = j;
      while (k < ops.length && ops[k].type === 'ctx') {
        k++;
      }
      // Changes separated by a short run of context share one hunk.
      if (k < ops.length && k - j <= 2 * context) {
        j = k;
        continue;
      }
      break;
    }
    const stop = Math.min(ops.length, last + 1 + context);
    hunks.push({ start, stop });
    i = stop;
  }
  return hunks;
}

const NO_NEWLINE = '\\ No newline at end of file';

/**
 * A compact unified diff (`--- a/path`, `+++ b/path`, `@@ -l,c +l,c @@`
 * hunks) from a longest-common-subsequence line diff. Identical texts give ''.
 */
export function unifiedDiff(oldText: string, newText: string, path: string, context = 3): string {
  const a = splitLines(oldText);
  const b = splitLines(newText);
  const ops = diffLines(a.lines, b.lines);
  let hunks = hunksOf(ops, context);
  if (hunks.length === 0) {
    if (a.finalNewline === b.finalNewline) {
      return '';
    }
    // Only the final line break changed; show the last line, with its context, so the marker has a place.
    hunks = [{ start: Math.max(0, ops.length - 1 - context), stop: ops.length }];
  }
  const out = [`--- a/${path.replace(/^\/+/, '')}`, `+++ b/${path.replace(/^\/+/, '')}`];
  for (const hunk of hunks) {
    let oldBefore = 0;
    let newBefore = 0;
    for (let i = 0; i < hunk.start; i++) {
      if (ops[i].type !== 'add') {
        oldBefore++;
      }
      if (ops[i].type !== 'del') {
        newBefore++;
      }
    }
    let oi = oldBefore;
    let ni = newBefore;
    let oldCount = 0;
    let newCount = 0;
    const body: string[] = [];
    for (let i = hunk.start; i < hunk.stop; i++) {
      const op = ops[i];
      const oldLast = oi === a.lines.length - 1 && !a.finalNewline;
      const newLast = ni === b.lines.length - 1 && !b.finalNewline;
      if (op.type === 'ctx') {
        body.push(` ${op.line}`);
        if (oldLast) {
          body.push(NO_NEWLINE);
        }
        if (newLast) {
          body.push(NO_NEWLINE);
        }
        oi++;
        ni++;
        oldCount++;
        newCount++;
      } else if (op.type === 'del') {
        body.push(`-${op.line}`);
        if (oldLast) {
          body.push(NO_NEWLINE);
        }
        oi++;
        oldCount++;
      } else {
        body.push(`+${op.line}`);
        if (newLast) {
          body.push(NO_NEWLINE);
        }
        ni++;
        newCount++;
      }
    }
    const oldStart = oldCount === 0 ? oldBefore : oldBefore + 1;
    const newStart = newCount === 0 ? newBefore : newBefore + 1;
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`, ...body);
  }
  return out.join('\n');
}

/** How many lines a unified diff adds and removes. */
export function summarizeDiff(diff: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  const lines = diff.split('\n');
  for (const [index, line] of lines.entries()) {
    // The first two lines are the file headers, not changes.
    if (index < 2 && (line.startsWith('--- ') || line.startsWith('+++ '))) {
      continue;
    }
    if (line.startsWith('+')) {
      added++;
    } else if (line.startsWith('-')) {
      removed++;
    }
  }
  return { added, removed };
}
