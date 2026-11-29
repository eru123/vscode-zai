import { truncateMiddle } from '../agent/budget';
import { unifiedDiff } from '../edit/diff';

/** One file's change, ready to be shown to the review model. */
export interface ChangeSet {
  path: string;
  added: number;
  removed: number;
  /** Unified diff, possibly with its middle elided. */
  diff: string;
  /** Whether `diff` had to be cut down to `maxChars`. */
  truncated: boolean;
}

/**
 * The unified diff between two versions of a file. A missing `previous` means
 * the file is new, so every line counts as added. Long diffs keep their head
 * and tail and say how much was dropped.
 */
export function snapshotChange(
  previous: string | undefined,
  current: string,
  path: string,
  maxChars = 12_000
): ChangeSet {
  const raw = unifiedDiff(previous ?? '', current, path, 3);
  const diff = truncateMiddle(raw, maxChars);
  const { added, removed } = statsOf(diff);
  return { path, added, removed, diff, truncated: raw.length > maxChars };
}

/**
 * Splits a multi-file `diff --git a/x b/x` output into one section per file,
 * keyed by the b/path. Text before the first `diff --git` line is dropped;
 * input without any `diff --git` line yields no sections.
 */
export function splitUnifiedDiff(full: string): { path: string; text: string }[] {
  const lines = full.split('\n');
  const sections: { path: string; text: string }[] = [];
  let current: { path: string; lines: string[] } | undefined;
  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      if (current) {
        sections.push({ path: current.path, text: current.lines.join('\n') });
      }
      current = { path: gitDiffPath(line), lines: [line] };
    } else if (current) {
      current.lines.push(line);
    }
  }
  if (current) {
    sections.push({ path: current.path, text: current.lines.join('\n') });
  }
  return sections;
}

/** The b/path of a `diff --git a/x b/x` line. */
function gitDiffPath(line: string): string {
  const rest = line.slice('diff --git '.length);
  // Git quotes paths that contain spaces or unusual characters: "a/x y" "b/x y"
  const quoted = /^"([^"]*)" "(.*)"$/.exec(rest);
  if (quoted) {
    return quoted[2].replace(/^b\//, '');
  }
  const at = rest.lastIndexOf(' b/');
  if (at >= 0) {
    return rest.slice(at + 3);
  }
  return rest.replace(/^a\//, '');
}

/**
 * Keeps the file header and the first `maxHunks` `@@` hunks of a unified
 * diff, dropping the hunks after them. A diff with fewer hunks is returned
 * unchanged.
 */
export function pickRelevantHunks(diff: string, maxHunks = 6): string {
  const lines = diff.split('\n');
  const first = lines.findIndex((line) => line.startsWith('@@'));
  if (first < 0) {
    return diff;
  }
  const starts: number[] = [];
  for (let i = first; i < lines.length; i++) {
    if (lines[i].startsWith('@@')) {
      starts.push(i);
    }
  }
  if (starts.length <= maxHunks) {
    return diff;
  }
  return lines.slice(0, starts[maxHunks]).join('\n');
}

/**
 * How many lines a unified diff adds and removes. File headers (`--- a/x`,
 * `+++ b/x` and git's `diff --git`/`index` lines) are not changes.
 */
export function statsOf(diff: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of diff.split('\n')) {
    if (
      line.startsWith('diff --git ') ||
      line.startsWith('index ') ||
      line.startsWith('new file mode ') ||
      line.startsWith('deleted file mode ') ||
      line.startsWith('similarity index ') ||
      line.startsWith('rename from ') ||
      line.startsWith('rename to ') ||
      line.startsWith('--- ') ||
      line.startsWith('+++ ')
    ) {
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
