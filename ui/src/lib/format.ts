const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** "just now", "5m ago", "3h ago", "2d ago", then a short date. */
export function formatRelativeTime(timestamp: number): string {
  const elapsed = Math.max(0, Date.now() - timestamp);
  if (elapsed < 45 * SECOND) {
    return 'just now';
  }
  if (elapsed < HOUR) {
    return `${Math.round(elapsed / MINUTE)}m ago`;
  }
  if (elapsed < DAY) {
    return `${Math.round(elapsed / HOUR)}h ago`;
  }
  if (elapsed < 7 * DAY) {
    return `${Math.round(elapsed / DAY)}d ago`;
  }
  return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(new Date(timestamp));
}

function humanizeDuration(ms: number): string {
  if (ms < MINUTE) {
    return `${Math.max(1, Math.round(ms / SECOND))}s`;
  }
  if (ms < HOUR) {
    return `${Math.round(ms / MINUTE)}m`;
  }
  const hours = Math.floor(ms / HOUR);
  const minutes = Math.round((ms % HOUR) / MINUTE);
  return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
}

/** "resets in 2h 15m", or an absolute time when the reset is further out. */
export function formatResetTime(iso: string | undefined): string {
  if (!iso) {
    return '';
  }
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return '';
  }
  const remaining = date.getTime() - Date.now();
  if (remaining > 0 && remaining < DAY) {
    return `resets in ${humanizeDuration(remaining)}`;
  }
  const formatted = new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(date);
  return `resets ${formatted}`;
}

export function formatTokens(value: number): string {
  return value.toLocaleString();
}

export function basename(path: string): string {
  const normalized = path.replaceAll('\\', '/');
  const index = normalized.lastIndexOf('/');
  return index === -1 ? normalized : normalized.slice(index + 1);
}

/**
 * Paths with the directory they all share removed, so a list of changed files
 * stays short while same-named files in different folders stay apart.
 */
export function stripSharedRoot(paths: readonly string[]): string[] {
  if (paths.length === 0) {
    return [];
  }
  const segments = paths.map((path) => path.replaceAll('\\', '/').split('/'));
  const first = segments[0] ?? [];
  // Never share past the file name, so a lone path comes back as its basename.
  let shared = Math.max(0, first.length - 1);
  for (const parts of segments.slice(1)) {
    let at = 0;
    while (at < shared && at < parts.length - 1 && parts[at] === first[at]) {
      at += 1;
    }
    shared = at;
  }
  return segments.map((parts) => parts.slice(shared).join('/'));
}

/** Best-effort parse of a tool's arguments, which arrive as the model wrote them. */
export function parseToolArgs(args: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(args);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function firstString(record: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) {
      return value;
    }
  }
  return undefined;
}

export function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text;
}

/** One line under a tool name: the file/pattern, or compact JSON. */
export function summarizeToolArgs(name: string, args: string): string {
  const record = parseToolArgs(args);
  if (!record) {
    return truncate(args.trim() || '{}', 120);
  }
  const path = firstString(record, ['path', 'file', 'filePath', 'file_path', 'absolutePath']);
  const pattern = firstString(record, ['pattern', 'query', 'command', 'cmd', 'url']);
  if (path) {
    return pattern ? `${path} · ${truncate(pattern, 60)}` : path;
  }
  if (pattern && (name.includes('grep') || name.startsWith('git_') || name.includes('search'))) {
    return truncate(pattern, 120);
  }
  let compact: string;
  try {
    compact = JSON.stringify(record);
  } catch {
    compact = args;
  }
  return truncate(compact, 120);
}

export function prettyToolArgs(args: string): string {
  const record = parseToolArgs(args);
  if (!record) {
    return args;
  }
  try {
    return JSON.stringify(record, null, 2);
  } catch {
    return args;
  }
}

export interface ToolFileLink {
  path: string;
  line?: number;
}

/** The files a tool touched, from `details.path`/`details.files`. */
export function toolFileLinks(details: Record<string, unknown> | undefined): ToolFileLink[] {
  if (!details) {
    return [];
  }
  const links: ToolFileLink[] = [];
  const path = details.path;
  const line = details.line;
  if (typeof path === 'string' && path) {
    links.push({ path, ...(typeof line === 'number' ? { line } : {}) });
  }
  const files = details.files;
  if (Array.isArray(files)) {
    for (const file of files) {
      if (typeof file === 'string' && file && !links.some((link) => link.path === file)) {
        links.push({ path: file });
      }
    }
  }
  return links;
}

export interface DiffLine {
  text: string;
  kind: 'added' | 'removed' | 'context';
}

export function parseDiff(diff: string): DiffLine[] {
  return diff.split('\n').map((text) => {
    if (text.startsWith('+')) {
      return { text, kind: 'added' as const };
    }
    if (text.startsWith('-')) {
      return { text, kind: 'removed' as const };
    }
    return { text, kind: 'context' as const };
  });
}
