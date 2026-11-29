/**
 * Words that carry no signal in queries or code. Kept deliberately small:
 * code identifiers like `if`, `new` and `get` are left alone.
 */
const STOPWORDS = new Set([
  'the',
  'and',
  'or',
  'of',
  'to',
  'in',
  'on',
  'at',
  'by',
  'an',
  'be',
  'as',
  'is',
  'it',
  'for',
  'with',
  'from',
  'this',
  'that',
  'into',
  'but',
  'not',
  'are',
  'was',
  'were',
  'has',
  'have',
  'had',
  'you',
  'your',
]);

const WORD_SPLIT = /[^A-Za-z0-9]+/;
const CASE_SPLIT = /[A-Z]+(?=[A-Z][a-z])|[A-Z]?[a-z]+|[A-Z]+|\d+/g;

/** Splits camelCase, snake_case, kebab-case, paths and `::` into words. */
export function tokenize(text: string): string[] {
  const tokens: string[] = [];
  for (const word of text.split(WORD_SPLIT)) {
    if (!word) {
      continue;
    }
    const parts = word.match(CASE_SPLIT) ?? [word];
    for (const part of parts) {
      const token = part.toLowerCase();
      if (token.length <= 1 || STOPWORDS.has(token)) {
        continue;
      }
      tokens.push(token);
    }
  }
  return tokens;
}

const K1 = 1.2;
const B = 0.75;

export interface Bm25Hit {
  id: string;
  score: number;
}

interface Document {
  readonly tf: Map<string, number>;
  readonly length: number;
}

/**
 * Okapi BM25 with incremental add/remove. Document frequencies are kept
 * up to date so removing a document also removes its contribution to idf.
 */
export class Bm25Index {
  private readonly docs = new Map<string, Document>();
  private readonly df = new Map<string, number>();
  private totalLength = 0;

  /** Adds or replaces a document. */
  add(id: string, tokens: readonly string[]): void {
    if (this.docs.has(id)) {
      this.remove(id);
    }
    const tf = new Map<string, number>();
    for (const token of tokens) {
      tf.set(token, (tf.get(token) ?? 0) + 1);
    }
    this.docs.set(id, { tf, length: tokens.length });
    this.totalLength += tokens.length;
    for (const term of tf.keys()) {
      this.df.set(term, (this.df.get(term) ?? 0) + 1);
    }
  }

  /** Removes a document and updates term statistics. Unknown ids are ignored. */
  remove(id: string): void {
    const doc = this.docs.get(id);
    if (!doc) {
      return;
    }
    for (const term of doc.tf.keys()) {
      const count = (this.df.get(term) ?? 1) - 1;
      if (count <= 0) {
        this.df.delete(term);
      } else {
        this.df.set(term, count);
      }
    }
    this.totalLength -= doc.length;
    this.docs.delete(id);
  }

  /** Number of indexed documents. */
  get size(): number {
    return this.docs.size;
  }

  /** Ranks documents by BM25; ties break by id so results are deterministic. */
  search(queryTokens: readonly string[], k: number): Bm25Hit[] {
    if (k <= 0 || this.docs.size === 0 || queryTokens.length === 0) {
      return [];
    }
    const n = this.docs.size;
    const averageLength = this.totalLength / n || 1;
    const hits: Bm25Hit[] = [];
    for (const [id, doc] of this.docs) {
      let score = 0;
      for (const term of queryTokens) {
        const frequency = doc.tf.get(term);
        if (!frequency) {
          continue;
        }
        const documentFrequency = this.df.get(term) ?? 0;
        const idf = Math.log(1 + (n - documentFrequency + 0.5) / (documentFrequency + 0.5));
        const denominator =
          frequency + K1 * (1 - B + (B * doc.length) / averageLength);
        score += (idf * frequency * (K1 + 1)) / denominator;
      }
      if (score > 0) {
        hits.push({ id, score });
      }
    }
    hits.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return hits.slice(0, k);
  }
}
