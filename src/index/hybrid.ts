import type { CodebaseSearchHit } from '../agent/tools';

/**
 * Pure ranking helpers for blending the lexical (BM25) index with the
 * semantic (embedding) ranker. Nothing here touches the file system, the
 * worker or `vscode`, so every function is safe to unit test in plain Node.
 */

/** RRF dampening constant; 60 is the value from the original paper. */
export const RRF_K = 60;

/** Default weight of the semantic list relative to the lexical list (1). */
export const DEFAULT_SEMANTIC_WEIGHT = 0.8;

export interface RankedId {
  id: string;
  score: number;
}

export interface RankedIdList {
  list: readonly RankedId[];
  /** Defaults to 1. */
  weight?: number;
}

function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Reciprocal Rank Fusion: every list contributes `weight / (60 + rank)` per
 * item (rank starting at 1), so only the order inside each list matters, not
 * the raw score scales. Ties break by id so the result is deterministic.
 */
export function reciprocalRankFuse(
  lists: readonly RankedIdList[],
  k: number
): RankedId[] {
  const scores = new Map<string, number>();
  for (const { list, weight = 1 } of lists) {
    for (let rank = 0; rank < list.length; rank++) {
      const { id } = list[rank];
      scores.set(id, (scores.get(id) ?? 0) + weight / (RRF_K + rank + 1));
    }
  }
  const fused = [...scores].map(([id, score]) => ({ id, score }));
  fused.sort((a, b) => b.score - a.score || compareIds(a.id, b.id));
  const capped = Math.max(0, Math.floor(k));
  return fused.length > capped ? fused.slice(0, capped) : fused;
}

export function dot(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) {
    return 0;
  }
  let sum = 0;
  for (let i = 0; i < a.length; i++) {
    sum += a[i] * b[i];
  }
  return sum;
}

export function norm(v: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < v.length; i++) {
    sum += v[i] * v[i];
  }
  return Math.sqrt(sum);
}

/** Cosine similarity; a zero vector or a dimension mismatch yields 0. */
export function cosine(a: Float32Array, b: Float32Array): number {
  const denominator = norm(a) * norm(b);
  return denominator > 0 ? dot(a, b) / denominator : 0;
}

/** Scales `v` to length 1; a zero vector comes back unchanged in length. */
export function unit(v: Float32Array): Float32Array {
  const length = norm(v);
  const out = new Float32Array(v.length);
  if (length > 0) {
    for (let i = 0; i < v.length; i++) {
      out[i] = v[i] / length;
    }
  }
  return out;
}

/**
 * Brute-force cosine top-k. Only the k best scores are ever kept, so a
 * hundred thousand vectors cost one pass and no full sort.
 */
export function topK(
  vectors: Iterable<{ id: string; vector: Float32Array }>,
  query: Float32Array,
  k: number
): RankedId[] {
  const capped = Math.max(0, Math.floor(k));
  if (capped === 0) {
    return [];
  }
  const queryNorm = norm(query);
  if (queryNorm === 0) {
    return [];
  }
  const best: RankedId[] = [];
  let worst = -Infinity;
  for (const { id, vector } of vectors) {
    if (vector.length !== query.length) {
      continue;
    }
    const length = norm(vector);
    if (length === 0) {
      continue;
    }
    const score = dot(query, vector) / (queryNorm * length);
    if (best.length >= capped && (score < worst || (score === worst && id > best[best.length - 1].id))) {
      continue;
    }
    let position = best.length;
    while (
      position > 0 &&
      (best[position - 1].score < score ||
        (best[position - 1].score === score && best[position - 1].id > id))
    ) {
      position--;
    }
    best.splice(position, 0, { id, score });
    if (best.length > capped) {
      best.pop();
    }
    worst = best[best.length - 1].score;
  }
  return best;
}

/** The chunk id a lexical hit refers to; hits without lines key on `0-0`. */
export function hitChunkId(hit: CodebaseSearchHit): string {
  const start = hit.lines?.start ?? 0;
  const end = hit.lines?.end ?? start;
  return `${hit.path}:${start}-${end}`;
}

export interface FuseHitsOptions {
  limit: number;
  /** Weight of the semantic list; the lexical list always weighs 1. */
  semanticWeight?: number;
  /** Builds a hit for a chunk id only the semantic list knows. */
  resolve: (id: string) => CodebaseSearchHit | undefined;
}

/**
 * Blends lexical hits with semantic chunk ids into one ranked list. Both
 * sides are keyed by chunk id so a chunk found by both ranks first. Like the
 * lexical engine, each file appears at most once. The array order is the
 * fused ranking; a hit keeps its own score (BM25 for lexical hits, cosine
 * for semantic-only ones) since the two are not on a shared scale.
 */
export function fuseHits(
  lexical: readonly CodebaseSearchHit[],
  semantic: readonly RankedId[],
  opts: FuseHitsOptions
): CodebaseSearchHit[] {
  const limit = Math.max(0, Math.floor(opts.limit));
  if (limit === 0) {
    return [];
  }
  const cache = new Map<string, CodebaseSearchHit | undefined>();
  const resolve = (id: string): CodebaseSearchHit | undefined => {
    if (!cache.has(id)) {
      cache.set(id, opts.resolve(id));
    }
    return cache.get(id);
  };

  const lexicalById = new Map<string, CodebaseSearchHit>();
  const lexicalList: RankedId[] = [];
  for (const hit of lexical) {
    const id = hitChunkId(hit);
    if (lexicalById.has(id)) {
      continue;
    }
    lexicalById.set(id, hit);
    lexicalList.push({ id, score: hit.score });
  }

  // Keep the best chunk per file on the semantic side too, so one huge file
  // cannot fill every candidate slot.
  const semanticList: RankedId[] = [];
  const semanticScore = new Map<string, number>();
  const semanticPaths = new Set<string>();
  for (const item of semantic) {
    const hit = resolve(item.id);
    if (!hit || semanticPaths.has(hit.path)) {
      continue;
    }
    semanticPaths.add(hit.path);
    semanticList.push({ id: item.id, score: item.score });
    semanticScore.set(item.id, item.score);
  }

  const fused = reciprocalRankFuse(
    [
      { list: lexicalList, weight: 1 },
      { list: semanticList, weight: opts.semanticWeight ?? DEFAULT_SEMANTIC_WEIGHT },
    ],
    lexicalList.length + semanticList.length
  );

  const out: CodebaseSearchHit[] = [];
  const paths = new Set<string>();
  for (const { id } of fused) {
    if (out.length >= limit) {
      break;
    }
    // Prefer the lexical object: it carries the hinted score and snippet.
    const lexicalHit = lexicalById.get(id);
    const hit = lexicalHit ?? resolve(id);
    if (!hit || paths.has(hit.path)) {
      continue;
    }
    paths.add(hit.path);
    out.push(lexicalHit ?? { ...hit, score: semanticScore.get(id) ?? hit.score });
  }
  return out;
}
