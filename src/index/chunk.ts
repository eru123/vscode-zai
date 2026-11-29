import { extractSymbols, symbolRanges } from './outline';

/** A contiguous, 1-based inclusive slice of a file. */
export interface Chunk {
  startLine: number;
  endLine: number;
  text: string;
  /** The top-level symbol this chunk starts in, when known. */
  symbol?: string;
}

export interface ChunkOptions {
  /** Longest chunk before it is split into windows. */
  maxLines?: number;
  /** Lines repeated between windows of one long span. */
  overlap?: number;
  /** Hard cap on the number of chunks returned. */
  maxChunks?: number;
}

interface Span {
  start: number;
  end: number;
  symbol?: string;
}

const MIN_CHUNK_LINES = 20;

function sliceLines(lines: readonly string[], start: number, end: number): string {
  return lines.slice(start - 1, end).join('\n');
}

function makeChunk(lines: readonly string[], span: Span): Chunk {
  const chunk: Chunk = {
    startLine: span.start,
    endLine: span.end,
    text: sliceLines(lines, span.start, span.end),
  };
  if (span.symbol) {
    chunk.symbol = span.symbol;
  }
  return chunk;
}

/** Splits one long span into overlapping windows of at most `maxLines`. */
function windowSpan(span: Span, maxLines: number, overlap: number): Span[] {
  const length = span.end - span.start + 1;
  if (length <= maxLines) {
    return [span];
  }
  const step = Math.max(1, maxLines - overlap);
  const spans: Span[] = [];
  for (let start = span.start; start <= span.end; start += step) {
    const end = Math.min(start + maxLines - 1, span.end);
    spans.push({ start, end, symbol: span.symbol });
    if (end >= span.end) {
      break;
    }
  }
  return spans;
}

/**
 * Chunks a file, preferring top-level symbol boundaries. Tiny spans are
 * merged so a chunk holds at least MIN_CHUNK_LINES lines where possible;
 * spans longer than `maxLines` become overlapping windows.
 */
export function chunkFile(
  text: string,
  languageId: string,
  opts: ChunkOptions = {}
): Chunk[] {
  if (!text.trim()) {
    return [];
  }
  const maxLines = Math.max(2, opts.maxLines ?? 200);
  const overlap = Math.max(0, Math.min(opts.overlap ?? 25, maxLines - 1));
  const maxChunks = Math.max(1, opts.maxChunks ?? 60);

  const lines = text.split(/\r?\n/);
  // A final newline produces a phantom trailing line; drop it.
  if (lines.length > 1 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  const lineCount = lines.length;
  const symbols = extractSymbols(text, languageId);
  const ranges = symbols.length > 0 ? symbolRanges(symbols, lineCount) : [];
  let chunks: Chunk[];

  if (ranges.length > 0) {
    const spans: Span[] = [];
    if (ranges[0].startLine > 1) {
      spans.push({ start: 1, end: ranges[0].startLine - 1 });
    }
    for (const range of ranges) {
      spans.push({ start: range.startLine, end: range.endLine, symbol: range.symbol.name });
    }

    // Merge a tiny span into its neighbour so chunks carry real context.
    const merged: Span[] = [];
    for (const span of spans) {
      const previous = merged[merged.length - 1];
      const previousLength = previous ? previous.end - previous.start + 1 : 0;
      const spanLength = span.end - span.start + 1;
      if (
        previous &&
        previousLength < MIN_CHUNK_LINES &&
        previousLength + spanLength <= maxLines
      ) {
        previous.end = span.end;
        previous.symbol = previous.symbol ?? span.symbol;
      } else {
        merged.push({ ...span });
      }
    }

    chunks = merged.flatMap((span) => windowSpan(span, maxLines, overlap)).map((span) =>
      makeChunk(lines, span)
    );
  } else {
    chunks = windowSpan({ start: 1, end: lineCount }, maxLines, overlap).map((span) =>
      makeChunk(lines, span)
    );
  }

  return chunks.length > maxChunks ? chunks.slice(0, maxChunks) : chunks;
}
