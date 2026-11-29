import type { AttachmentRef } from './types';

/**
 * `#file` references in the composer text: `#src/app.ts`, `#src/app.ts:12`,
 * `#src/app.ts:12-40`, `#"path with spaces/file.ts":3-9`. Each becomes an
 * AttachmentRef the host resolves (no content here), and the token is replaced
 * in the model-visible text by its plain label. A `#word` with no `/` or `.`
 * is left alone, so hashtags and `#selection`-like words stay as typed.
 */

export interface ParsedRef {
  ref: AttachmentRef;
  /** The token exactly as typed, quotes included. */
  raw: string;
}

export interface RefParse {
  refs: ParsedRef[];
  /** The text with every ref token replaced by its label. */
  text: string;
}

/** A line range as 0-based protocol positions; `describeRange` shows it 1-based. */
export type LineRange = { start: { line: number }; end: { line: number } };

/**
 * `#` then either a quoted path (plus whatever follows the closing quote up to
 * whitespace, which should be a line range) or a run of characters without
 * whitespace, `#` or a quote.
 */
const TOKEN = /#(?:"([^"\n]+)"([^\s]*)|([^\s"#]+))/g;

interface Lines {
  /** First line, 1-based as typed. */
  start: number;
  /** Last line, 1-based; equals `start` for a single line. */
  end: number;
}

/** `L12` for one line, `L12-40` for a span; positions are 0-based as in the protocol. */
export function describeRange(range: LineRange): string {
  const start = range.start.line + 1;
  const end = range.end.line + 1;
  return start === end ? `L${start}` : `L${start}-${end}`;
}

/** Parses `:N` or `:N-M` after a path; undefined when there is nothing usable. */
function parseLines(suffix: string): Lines | undefined {
  const match = /^:(\d+)(?:-(\d+))?$/.exec(suffix);
  if (!match) {
    return undefined;
  }
  let start = Number(match[1]);
  let end = Number(match[2] ?? match[1]);
  if (start < 1) {
    return undefined;
  }
  // A reversed span is still the same span.
  if (end < start) {
    [start, end] = [end, start];
  }
  return { start, end };
}

/**
 * The ref for a path and its optional lines. Lines are 1-based as typed; the
 * protocol range is `line - 1` at character 0 on both ends, so a single-line
 * ref is a zero-length range at the start of that line (the host treats it as
 * selecting the line) and a span `N-M` ends at the start of line `M`.
 */
function buildRef(path: string, lines: Lines | undefined): { ref: AttachmentRef; label: string } {
  const ref: AttachmentRef = { kind: 'file', label: path, path };
  if (lines) {
    ref.range = {
      start: { line: lines.start - 1, character: 0 },
      end: { line: lines.end - 1, character: 0 },
    };
    ref.label = `${path}:${describeRange(ref.range)}`;
  }
  return { ref, label: ref.label };
}

/**
 * One token: a quoted path is always a ref (the user was explicit), and
 * anything after its closing quote must be a line range or nothing. A bare
 * token only counts when its path holds a `/` or a `.`, which is what tells
 * `#src/app.ts` apart from `#hashtag`; a `:` that is not a drive letter must
 * start a valid line range, or the token is left as typed.
 */
function parseToken(
  quoted: string | undefined,
  quotedSuffix: string | undefined,
  bare: string | undefined
) {
  if (quoted !== undefined) {
    const suffix = quotedSuffix ?? '';
    const lines = suffix === '' ? undefined : parseLines(suffix);
    return suffix !== '' && lines === undefined ? undefined : buildRef(quoted, lines);
  }
  const token = bare ?? '';
  const colon = token.lastIndexOf(':');
  if (colon !== -1 && colon !== 1) {
    const lines = parseLines(token.slice(colon));
    const path = token.slice(0, colon);
    return lines && /[./]/.test(path) ? buildRef(path, lines) : undefined;
  }
  return /[./]/.test(token) ? buildRef(token, undefined) : undefined;
}

/** Finds every `#file` reference in `text` and rewrites the text without the `#` tokens. */
export function parseFileRefs(text: string): RefParse {
  const refs: ParsedRef[] = [];
  let out = '';
  let last = 0;
  for (const match of text.matchAll(TOKEN)) {
    const raw = match[0];
    const parsed = parseToken(match[1], match[2], match[3]);
    if (!parsed) {
      continue;
    }
    const start = match.index ?? 0;
    out += `${text.slice(last, start)}${parsed.label}`;
    last = start + raw.length;
    refs.push({ ref: parsed.ref, raw });
  }
  return { refs, text: out + text.slice(last) };
}
