import type { ToolCallRecord } from '../../../src/chat/types';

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

/**
 * The compact clock a chat list uses: "now", "5m", "2h", "Yesterday", then the
 * weekday for the last week and a short date beyond it. Calendar-based, so a
 * chat from 11pm reads "Yesterday" at 1am rather than "2h".
 */
export function formatShortTime(timestamp: number, now: number = Date.now()): string {
  const elapsed = Math.max(0, now - timestamp);
  if (elapsed < MINUTE) {
    return 'now';
  }
  if (elapsed < HOUR) {
    return `${Math.round(elapsed / MINUTE)}m`;
  }
  const date = new Date(timestamp);
  const today = new Date(now);
  const startOfDay = (value: Date) => new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
  const days = Math.round((startOfDay(today) - startOfDay(date)) / DAY);
  if (days === 0) {
    return `${Math.round(elapsed / HOUR)}h`;
  }
  if (days === 1) {
    return 'Yesterday';
  }
  if (days < 7) {
    return new Intl.DateTimeFormat(undefined, { weekday: 'short' }).format(date);
  }
  return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(date);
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

/* Tool groups ----------------------------------------------------------- */

/** How one tool call is counted in a reply's grouped tool row. */
export type ToolKind = 'read' | 'search' | 'edit' | 'command' | 'web' | 'other';

const READ_TOOLS = new Set(['read_file', 'list_dir', 'get_open_files']);
const SEARCH_TOOLS = new Set(['glob', 'grep', 'codebase_search', 'get_symbols']);
const EDIT_TOOLS = new Set(['edit_file', 'write_file']);
const WEB_TOOLS = new Set(['web_search', 'web_read']);

/** The bucket a tool belongs to, by its name (web_* by prefix so new ones land in the right place). */
export function toolKind(name: string): ToolKind {
  if (READ_TOOLS.has(name)) {
    return 'read';
  }
  if (SEARCH_TOOLS.has(name)) {
    return 'search';
  }
  if (EDIT_TOOLS.has(name)) {
    return 'edit';
  }
  if (name === 'run_command') {
    return 'command';
  }
  if (WEB_TOOLS.has(name) || name.startsWith('web_')) {
    return 'web';
  }
  return 'other';
}

/** Pluralises a noun the simple way; the chat's summaries never meet a tricky one. */
export function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

/** The label of one tool step in a group: its file, command or query, else its name. */
export function toolStepLabel(name: string, args: string): string {
  const record = parseToolArgs(args);
  const picked = record
    ? firstString(record, ['path', 'file', 'filePath', 'file_path', 'absolutePath']) ??
      firstString(record, ['pattern', 'query', 'command', 'cmd', 'url', 'name'])
    : undefined;
  return picked ? basename(picked) : name;
}

/**
 * "✓ Read 3 files, searched 1 symbol" for the whole run of tools between two
 * pieces of prose. Buckets keep their order of first appearance; a failed
 * step is called out, and a running one swaps the check for a spinner (the
 * caller decides which icon to draw).
 */
export function summarizeToolGroup(calls: readonly ToolCallRecord[]): { text: string; failed: number; running: boolean } {
  const buckets = new Map<ToolKind, { count: number; symbols: number; files: Set<string> }>();
  let failed = 0;
  let running = false;
  for (const call of calls) {
    const kind = toolKind(call.name);
    const entry = buckets.get(kind) ?? { count: 0, symbols: 0, files: new Set<string>() };
    entry.count += 1;
    if (kind === 'search' && (call.name === 'get_symbols' || call.name === 'codebase_search')) {
      entry.symbols += 1;
    }
    if (kind === 'read' || kind === 'edit') {
      const record = parseToolArgs(call.args);
      const path = record ? firstString(record, ['path', 'file', 'filePath', 'file_path', 'absolutePath']) : undefined;
      if (path) {
        entry.files.add(path);
      } else {
        entry.files.add(call.id);
      }
    }
    if (call.status === 'error') {
      failed += 1;
    }
    if (call.status === 'running') {
      running = true;
    }
    buckets.set(kind, entry);
  }
  const parts: string[] = [];
  for (const [kind, entry] of buckets) {
    switch (kind) {
      case 'read':
        parts.push(`Read ${plural(Math.max(1, entry.files.size), 'file')}`);
        break;
      case 'search':
        if (entry.symbols > 0 && entry.symbols === entry.count) {
          parts.push(entry.symbols === 1 ? 'searched 1 symbol' : `searched ${plural(entry.symbols, 'symbol')}`);
        } else if (entry.symbols > 0) {
          parts.push(`searched ${entry.count} times, ${entry.symbols} symbol${entry.symbols === 1 ? '' : 's'}`);
        } else {
          parts.push(entry.count === 1 ? 'searched 1 time' : `searched ${entry.count} times`);
        }
        break;
      case 'edit':
        parts.push(`Edited ${plural(Math.max(1, entry.files.size), 'file')}`);
        break;
      case 'command':
        parts.push(`Ran ${plural(entry.count, 'command')}`);
        break;
      case 'web':
        parts.push(entry.count === 1 ? 'Searched the web 1 time' : `Searched the web ${entry.count} times`);
        break;
      default:
        parts.push(plural(entry.count, 'step'));
    }
  }
  return { text: parts.join(', '), failed, running };
}

/* Fenced code info strings ---------------------------------------------- */

export interface FenceInfo {
  /** The first token when it is not a path, lower-cased: the language for highlighting. */
  language: string;
  /** The first token that looks like a file path, else undefined. */
  path: string | undefined;
}

const EXTENSION = /\.[A-Za-z0-9][A-Za-z0-9 #-]*$/;

/** True when a fence token names a file rather than a language: "src/a.ts", "a.ts", "./x.py". */
export function looksLikePath(token: string): boolean {
  return token.includes('/') || EXTENSION.test(token);
}

/**
 * What a fence's info string says: ```ts src/middleware/auth.ts is TypeScript
 * for the file src/middleware/auth.ts; ```python is just the language. Tokens
 * with a slash or a file extension are paths; a trailing ":12" or "#L5" range
 * is dropped so the header shows the plain path.
 */
export function parseFenceInfo(info: string | undefined): FenceInfo {
  const tokens = (info ?? '').trim().split(/\s+/).filter(Boolean);
  let language = '';
  let path: string | undefined;
  for (const token of tokens) {
    const bare = token.replace(/:\d+(-\d+)?$/, '').replace(/#L\d+(-L?\d+)?$/, '');
    if (!bare) {
      continue;
    }
    if (path === undefined && looksLikePath(bare)) {
      path = bare;
      continue;
    }
    if (!language && /^[A-Za-z0-9+#.-]+$/.test(bare)) {
      language = bare.toLowerCase();
    }
  }
  return { language, path };
}

/* Quota ------------------------------------------------------------------ */

/** How close a usage window is to its limit, as a colour family. */
export type UsageTone = 'normal' | 'warning' | 'danger';

export function usageTone(percentage: number): UsageTone {
  if (percentage > 90) {
    return 'danger';
  }
  if (percentage >= 75) {
    return 'warning';
  }
  return 'normal';
}
