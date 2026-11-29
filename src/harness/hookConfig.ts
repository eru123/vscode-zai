import { z } from 'zod';
import * as nodeFs from 'node:fs/promises';
import type { HookEvent } from './contract';

/**
 * Hook configuration, shared by the project file (`<workspace>/.zai/hooks.json`)
 * and the `zaiAutocomplete.hooks` user/workspace setting. Parsing is tolerant:
 * malformed entries are reported and skipped, valid ones are kept.
 *
 * Shape (both the wrapped form and a bare event map are accepted):
 *
 * ```json
 * {
 *   "hooks": {
 *     "PreToolUse": [
 *       { "matcher": "edit_file|write_file",
 *         "hooks": [ { "type": "command", "command": "npm test", "timeout": 30, "cwd": "." } ] }
 *     ],
 *     "Stop": [ { "hooks": [ { "type": "command", "command": "node .zai/checks/done.js" } ] } ]
 *   }
 * }
 * ```
 *
 * `matcher` is a regular expression tested against the tool name (not anchored,
 * case-sensitive); omitted, empty or `"*"` matches every tool. `timeout` is in
 * seconds (default 30); `cwd` is resolved against the first workspace folder.
 */

export interface HookCommand {
  type: 'command';
  command: string;
  /** Seconds before the hook is killed. Defaults to 30. */
  timeout?: number;
  /** Working directory; absolute, or relative to the first workspace folder. */
  cwd?: string;
}

export interface HookEntry {
  /** Regex tested against the tool name (not anchored, case-sensitive). */
  matcher?: string;
  hooks: HookCommand[];
}

/** Hook entries per event, in the order they run. */
export type HookConfig = Partial<Record<HookEvent, HookEntry[]>>;

export interface HookConfigResult {
  config: HookConfig;
  /** Human-readable problems; valid entries are still returned. */
  errors: string[];
}

const hookCommandSchema = z.object({
  type: z.literal('command'),
  command: z.string().refine((value) => value.trim().length > 0, 'a command hook needs a non-empty "command"'),
  timeout: z.number().positive('timeout must be a positive number of seconds').optional(),
  cwd: z.string().optional(),
});

const HOOK_EVENTS: Record<HookEvent, true> = {
  SessionStart: true,
  UserPromptSubmit: true,
  PreToolUse: true,
  PostToolUse: true,
  Stop: true,
  SubagentStop: true,
  PreCompact: true,
  Notification: true,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Does a matcher select this tool? An omitted/empty/`*` matcher matches
 * everything; a tool name is required for any other matcher. Invalid patterns
 * match nothing (the parser rejects them, this is only a guard).
 */
export function matchesHookMatcher(matcher: string | undefined, toolName: string | undefined): boolean {
  if (matcher === undefined || matcher === '' || matcher === '*') {
    return true;
  }
  if (!toolName) {
    return false;
  }
  try {
    return new RegExp(matcher).test(toolName);
  } catch {
    return false;
  }
}

/**
 * Parse a hooks value. Accepts `{ "hooks": { ... } }` or a bare
 * `{ "PreToolUse": [...] }` map (the way the setting stores it). Unknown
 * events and malformed entries are reported and skipped.
 */
export function parseHookConfig(value: unknown): HookConfigResult {
  const config: HookConfig = {};
  const errors: string[] = [];
  if (value === undefined || value === null) {
    return { config, errors };
  }
  if (!isRecord(value)) {
    errors.push('hooks: expected an object');
    return { config, errors };
  }

  let events: Record<string, unknown> = value;
  if ('hooks' in value) {
    const wrapped = value.hooks;
    if (wrapped === undefined || wrapped === null) {
      return { config, errors };
    }
    if (!isRecord(wrapped)) {
      errors.push('hooks: expected an object mapping event names to hook lists');
      return { config, errors };
    }
    events = wrapped;
  }

  for (const [name, list] of Object.entries(events)) {
    if (!(name in HOOK_EVENTS)) {
      errors.push(`hooks.${name}: unknown hook event`);
      continue;
    }
    if (!Array.isArray(list)) {
      errors.push(`hooks.${name}: expected an array of hook entries`);
      continue;
    }
    const entries: HookEntry[] = [];
    list.forEach((entry: unknown, index: number) => {
      const parsed = parseHookEntry(entry, `hooks.${name}[${index}]`, errors);
      if (parsed) {
        entries.push(parsed);
      }
    });
    if (entries.length > 0) {
      config[name as HookEvent] = entries;
    }
  }
  return { config, errors };
}

function parseHookEntry(value: unknown, at: string, errors: string[]): HookEntry | undefined {
  if (!isRecord(value)) {
    errors.push(`${at}: expected an object`);
    return undefined;
  }

  let matcher: string | undefined;
  if (value.matcher !== undefined) {
    if (typeof value.matcher !== 'string') {
      errors.push(`${at}.matcher: expected a string`);
      return undefined;
    }
    if (value.matcher !== '' && value.matcher !== '*') {
      try {
        new RegExp(value.matcher);
        matcher = value.matcher;
      } catch (err) {
        errors.push(`${at}.matcher: invalid regular expression (${message(err)})`);
        return undefined;
      }
    }
  }

  if (!Array.isArray(value.hooks)) {
    errors.push(`${at}.hooks: expected an array of commands`);
    return undefined;
  }

  const commands: HookCommand[] = [];
  value.hooks.forEach((hook: unknown, index: number) => {
    const parsed = hookCommandSchema.safeParse(hook);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        const path = issue.path.map((part) => String(part)).join('.');
        errors.push(path ? `${at}.hooks[${index}].${path}: ${issue.message}` : `${at}.hooks[${index}]: ${issue.message}`);
      }
      return;
    }
    // Rebuild so an absent option stays absent rather than `undefined`.
    const command: HookCommand = { type: parsed.data.type, command: parsed.data.command };
    if (parsed.data.timeout !== undefined) {
      command.timeout = parsed.data.timeout;
    }
    if (parsed.data.cwd !== undefined) {
      command.cwd = parsed.data.cwd;
    }
    commands.push(command);
  });

  if (commands.length === 0) {
    return undefined; // errors above say why; an entry with no usable hooks is dropped
  }
  return matcher === undefined ? { hooks: commands } : { matcher, hooks: commands };
}

export type HookFileReader = (path: string) => Promise<string>;

async function defaultReadFile(path: string): Promise<string> {
  return nodeFs.readFile(path, 'utf8');
}

function isMissingFileError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/**
 * Load and parse a hooks file. Returns `undefined` when the file does not
 * exist; a file that cannot be read or parsed yields an empty config and the
 * error. A blank file is an empty config.
 */
export async function loadHookConfigFile(
  path: string,
  readFile: HookFileReader = defaultReadFile
): Promise<HookConfigResult | undefined> {
  let raw: string;
  try {
    raw = await readFile(path);
  } catch (err) {
    if (isMissingFileError(err)) {
      return undefined;
    }
    return { config: {}, errors: [`${path}: could not read hooks file (${message(err)})`] };
  }
  if (raw.trim() === '') {
    return { config: {}, errors: [] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return { config: {}, errors: [`${path}: invalid JSON (${message(err)})`] };
  }
  const result = parseHookConfig(parsed);
  return { config: result.config, errors: result.errors.map((error) => `${path}: ${error}`) };
}

/**
 * Merge configs in precedence order: later entries append, per event, in the
 * order given (no de-duplication, matcher groups simply concatenate).
 */
export function mergeHookConfigs(...configs: HookConfig[]): HookConfig {
  const merged: HookConfig = {};
  for (const config of configs) {
    if (!config) {
      continue;
    }
    for (const [name, entries] of Object.entries(config)) {
      if (!Array.isArray(entries) || entries.length === 0) {
        continue;
      }
      const event = name as HookEvent;
      (merged[event] ??= []).push(...entries);
    }
  }
  return merged;
}
