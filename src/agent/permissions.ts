import * as nodePath from 'node:path';

export type CommandVerdict = 'allow' | 'ask' | 'deny';

export interface CommandPolicy {
  /** Regex sources (case-insensitive) blocked on top of the built-in list. */
  denylist: readonly string[];
  /** Regex sources (case-insensitive) that should ask before running. */
  asklist: readonly string[];
}

/**
 * Commands refused whatever the settings say. A rail against the obvious
 * catastrophes, not a sandbox: the agent is automatic by default, so the
 * patterns cover the commands that destroy the user's machine or work.
 */
export const BUILTIN_COMMAND_DENYLIST: readonly string[] = [
  // rm -rf against the root, the home directory, everything here, or this directory
  '\\brm\\s+-[a-zA-Z]*[rR][a-zA-Z]*[fF][a-zA-Z]*\\s+(/|~)(\\s|$|/|\\*)',
  '\\brm\\s+-[a-zA-Z]*[fF][a-zA-Z]*[rR][a-zA-Z]*\\s+(/|~)(\\s|$|/|\\*)',
  '\\brm\\s+-[a-zA-Z]*[rR][a-zA-Z]*[fF][a-zA-Z]*\\s+(\\*|\\.)(\\s|$|\\*)',
  '\\brm\\s+-[a-zA-Z]*[fF][a-zA-Z]*[rR][a-zA-Z]*\\s+(\\*|\\.)(\\s|$|\\*)',
  '\\brm\\s+-r\\s+-f\\s+(/|~|\\*|\\.)(\\s|$)',
  '\\brm\\s+-f\\s+-r\\s+(/|~|\\*|\\.)(\\s|$)',
  // fork bomb, privilege escalation, disk and boot
  ':\\(\\)\\s*\\{\\s*:\\|:\\s*&\\s*\\}',
  '\\bsudo\\b',
  '\\bdoas\\b',
  '\\bmkfs(\\.\\w+)?\\b',
  '\\bdd\\s+if=',
  '\\b(shutdown|reboot|halt|poweroff)\\b',
  '\\bchmod\\s+(-R\\s+)?[0-7]*777\\s+/(\\s|$)',
  '>\\s*/dev/(sd|nvme|hd|disk)',
  '\\bcrontab\\s+-r\\b',
  // piping a download into a shell
  '\\b(curl|wget)\\b[^|\\n]*\\|\\s*(ba|z|da)?sh\\b',
  // git operations that throw away work
  '\\bgit\\s+push\\b[^|;&]*(--force\\b(?!-with-lease)|\\s-f\\s)[^|;&]*\\b(main|master)\\b',
  '\\bgit\\s+reset\\s+--hard\\b',
  '\\bgit\\s+clean\\s+-[a-zA-Z]*[fdx][a-zA-Z]*\\b',
];

export interface CommandDecision {
  verdict: CommandVerdict;
  /** The pattern that decided, when one did. */
  pattern?: string;
}

function matchesAny(pattern: string, command: string): string | undefined {
  try {
    if (new RegExp(pattern, 'i').test(command)) {
      return pattern;
    }
  } catch {
    // a pattern the user wrote that is not a regex is ignored
  }
  return undefined;
}

/** Whether a command may run, should ask first, or is refused outright. */
export function commandVerdict(command: string, policy: CommandPolicy): CommandDecision {
  for (const pattern of [...BUILTIN_COMMAND_DENYLIST, ...policy.denylist]) {
    const hit = matchesAny(pattern, command);
    if (hit) {
      return { verdict: 'deny', pattern: hit };
    }
  }
  for (const pattern of policy.asklist) {
    const hit = matchesAny(pattern, command);
    if (hit) {
      return { verdict: 'ask', pattern: hit };
    }
  }
  return { verdict: 'allow' };
}

/**
 * Whether `child` is `parent` or below it. Pure path arithmetic: symlinks
 * are not followed, so callers resolve them first when that matters.
 */
export function isPathInside(parent: string, child: string): boolean {
  const rel = nodePath.relative(nodePath.resolve(parent), nodePath.resolve(child));
  return (
    rel === '' || (rel !== '..' && !rel.startsWith(`..${nodePath.sep}`) && !nodePath.isAbsolute(rel))
  );
}

export interface PathDecision {
  allowed: boolean;
  reason?: string;
}

/** Whether the agent may write to `target` under the current workspace rules. */
export function writePathVerdict(
  target: string,
  workspaceFolders: readonly string[],
  allowOutside: boolean
): PathDecision {
  if (allowOutside) {
    return { allowed: true };
  }
  const resolved = nodePath.resolve(target);
  if (workspaceFolders.some((folder) => isPathInside(folder, resolved))) {
    return { allowed: true };
  }
  return {
    allowed: false,
    reason: `"${resolved}" is outside the workspace folders. Set agent.allowOutsideWorkspace to write there.`,
  };
}

/** Files whose contents never leave the machine, wherever they sit in a workspace. */
export const DEFAULT_SECRET_PATTERNS: readonly string[] = [
  '.env',
  '.env.*',
  '*.pem',
  '*.key',
  '*.p12',
  '*.pfx',
  'id_rsa*',
  'id_ed25519*',
  '.npmrc',
  '.netrc',
  'credentials',
  '*.kdbx',
];

/** A shell glob (`*`, `**`, `?`) as a case-insensitive anchored RegExp. */
export function globToRegExp(glob: string): RegExp {
  let source = '';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        if (glob[i + 2] === '/') {
          source += '(?:.*/)?';
          i += 2;
        } else {
          source += '.*';
          i += 1;
        }
      } else {
        source += '[^/]*';
      }
    } else if (ch === '?') {
      source += '[^/]';
    } else {
      source += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${source}$`, 'i');
}

/** The first secret pattern a path matches, by file name or by whole path, if any. */
export function secretPatternOf(fsPath: string, patterns: readonly string[]): string | undefined {
  const base = nodePath.basename(fsPath);
  const normalized = fsPath.split(nodePath.sep).join('/');
  for (const pattern of patterns) {
    const re = globToRegExp(pattern);
    if (re.test(base) || re.test(normalized)) {
      return pattern;
    }
  }
  return undefined;
}
