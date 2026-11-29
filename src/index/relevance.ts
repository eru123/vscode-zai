import type { CodebaseSearchHit } from '../agent/tools';

/** Paths the user is currently looking at or has touched recently. */
export interface RelevanceHints {
  open?: ReadonlySet<string>;
  recent?: ReadonlySet<string>;
  gitChanged?: ReadonlySet<string>;
}

export interface HintPaths {
  open?: readonly string[];
  recent?: readonly string[];
  gitChanged?: readonly string[];
}

const OPEN_BOOST = 1.5;
const RECENT_BOOST = 1.25;
const GIT_BOOST = 1.15;
const MAX_BOOST = 2;

function normalize(path: string): string {
  return path.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

/** Whether a hinted path and a hit path refer to the same file. */
function samePath(hint: string, hit: string): boolean {
  const a = normalize(hint);
  const b = normalize(hit);
  if (!a || !b) {
    return false;
  }
  return a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
}

function has(hints: ReadonlySet<string> | undefined, path: string): boolean {
  if (!hints) {
    return false;
  }
  for (const hint of hints) {
    if (samePath(hint, path)) {
      return true;
    }
  }
  return false;
}

/** Builds hint sets from path arrays; missing lists stay undefined. */
export function hintsFrom(paths: HintPaths): RelevanceHints {
  const hints: RelevanceHints = {};
  if (paths.open?.length) {
    hints.open = new Set(paths.open);
  }
  if (paths.recent?.length) {
    hints.recent = new Set(paths.recent);
  }
  if (paths.gitChanged?.length) {
    hints.gitChanged = new Set(paths.gitChanged);
  }
  return hints;
}

/**
 * Multiplies hit scores by the hint boosts (stacking multiplicatively, capped
 * at MAX_BOOST) and re-sorts. Ties keep their incoming order.
 */
export function boostHits(
  hits: readonly CodebaseSearchHit[],
  hints: RelevanceHints
): CodebaseSearchHit[] {
  const boosted = hits.map((hit, index) => {
    let multiplier = 1;
    if (has(hints.open, hit.path)) {
      multiplier *= OPEN_BOOST;
    }
    if (has(hints.recent, hit.path)) {
      multiplier *= RECENT_BOOST;
    }
    if (has(hints.gitChanged, hit.path)) {
      multiplier *= GIT_BOOST;
    }
    multiplier = Math.min(multiplier, MAX_BOOST);
    return { hit: { ...hit, score: hit.score * multiplier }, index };
  });
  boosted.sort(
    (a, b) => b.hit.score - a.hit.score || a.index - b.index
  );
  return boosted.map((entry) => entry.hit);
}
