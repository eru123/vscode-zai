import * as nodePath from 'node:path';
import type { SkillSource } from '../agent/tools';

/**
 * Skills, ZCode-style: every skill is a folder holding a SKILL.md whose
 * frontmatter names it and describes it in one line. The model sees only the
 * names and descriptions; it pulls the body in with the load_skill tool when a
 * task calls for it. This module holds the discovery and the registry; the
 * host supplies the readers, so everything here runs in plain Node.
 */

/** A folder of skills: `<dir>/<name>/SKILL.md` for each subfolder. */
export interface SkillFolder {
  /** Project skills win over user skills that carry the same name. */
  label: 'project' | 'user';
  dir: string;
}

/** What discovery needs from the host: text files and directory entry names. */
export interface SkillDeps {
  /** Reads a file as UTF-8 text; rejects when it does not exist. */
  readFile(path: string): Promise<string>;
  /** Lists the entry names under a directory, like `fs.readdir`. */
  listDir(path: string): Promise<string[]>;
}

/** One skill as found on disk. */
export interface DiscoveredSkill {
  name: string;
  description: string;
  /** The SKILL.md to read for the body. */
  path: string;
  label: 'project' | 'user';
}

export interface SkillDiscoveryResult {
  /** Valid skills, project folders first, in the order the folders were given. */
  skills: DiscoveredSkill[];
  /** Folders that could not be listed, skills with unusable names, duplicates. */
  errors: string[];
}

/** What a tool sees of the skills: the listing and a load-by-name. */
export interface SkillDiscovery {
  list(): { name: string; description: string }[];
  load(name: string): Promise<{ name: string; body: string } | undefined>;
}

/** Most skills that are discovered, listed in the prompt, or offered at once. */
export const MAX_SKILLS = 60;

/** A skill name: letters, digits, `_`, `.`, `-`; never a slash, so it cannot be a path. */
export const SKILL_NAME = /^[a-zA-Z0-9_.-]{1,64}$/;

export const NO_DESCRIPTION = 'no description';

/** True for a name that is safe to use as a key: valid and not a relative path step. */
export function isValidSkillName(name: string): boolean {
  return name !== '.' && name !== '..' && SKILL_NAME.test(name);
}

export interface SkillDocument {
  /** The `name:` line, when present. */
  name?: string;
  /** The `description:` line, when present. */
  description?: string;
  /** Everything after the closing `---`, leading blank line removed. */
  body: string;
}

/** Strips one pair of matching quotes, as YAML writes string values. */
function unquote(value: string): string {
  const trimmed = value.trim();
  const match = /^(["'])(.*)\1$/.exec(trimmed);
  return match ? match[2].trim() : trimmed;
}

/**
 * Splits a SKILL.md into its frontmatter and body. The frontmatter is the
 * `key: value` lines between a `---` line at the very top and the next `---`
 * line; a file without that shape is all body. Only `name` and `description`
 * are read, each from its first line.
 */
export function parseSkillDocument(text: string): SkillDocument {
  const lines = text.split(/\r?\n/);
  const document: SkillDocument = { body: text };
  if (lines[0]?.trim() !== '---') {
    return document;
  }
  const end = lines.findIndex((line, index) => index > 0 && line.trim() === '---');
  if (end === -1) {
    return document;
  }
  for (const line of lines.slice(1, end)) {
    const match = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line);
    if (!match) {
      continue;
    }
    const [, key, raw] = match;
    // A YAML block scalar (`description: >`) is not read; the fallback applies instead.
    const value = unquote(raw);
    if (value === '>' || value === '|') {
      continue;
    }
    if (key === 'name' && document.name === undefined) {
      document.name = value;
    } else if (key === 'description' && document.description === undefined) {
      document.description = value;
    }
  }
  document.body = lines
    .slice(end + 1)
    .join('\n')
    .replace(/^[ \t]*\n/, '')
    .replace(/\s+$/, '');
  return document;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** True for the errors a skills folder produces for every entry that is not a skill. */
function isMissing(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/**
 * Finds the skills under each folder, in the order given, up to MAX_SKILLS.
 * Entries without a SKILL.md are passed over quietly; everything else that
 * goes wrong is reported in `errors` rather than thrown, so one broken folder
 * never hides the rest.
 */
export async function discoverSkills(
  folders: readonly SkillFolder[],
  deps: SkillDeps
): Promise<SkillDiscoveryResult> {
  const skills: DiscoveredSkill[] = [];
  const errors: string[] = [];
  const byName = new Map<string, DiscoveredSkill>();

  for (const folder of folders) {
    let entries: string[];
    try {
      entries = await deps.listDir(folder.dir);
    } catch (err) {
      errors.push(`${folder.dir}: could not list skills: ${messageOf(err)}`);
      continue;
    }
    for (const entry of [...entries].sort()) {
      if (skills.length >= MAX_SKILLS) {
        break;
      }
      const path = nodePath.join(folder.dir, entry, 'SKILL.md');
      let text: string;
      try {
        text = await deps.readFile(path);
      } catch (err) {
        if (!isMissing(err)) {
          errors.push(`${path}: could not read: ${messageOf(err)}`);
        }
        continue;
      }
      const document = parseSkillDocument(text);
      const name = document.name || entry;
      if (!isValidSkillName(name)) {
        errors.push(`${path}: skill name "${name}" is not allowed (letters, digits, _, ., - only)`);
        continue;
      }
      const skill: DiscoveredSkill = {
        name,
        description: document.description || NO_DESCRIPTION,
        path,
        label: folder.label,
      };
      const existing = byName.get(name);
      if (existing) {
        errors.push(`${path}: a ${skill.label} skill named "${name}" duplicates the ${existing.label} one; keeping the ${existing.label} one`);
        continue;
      }
      byName.set(name, skill);
      skills.push(skill);
    }
  }
  return { skills, errors };
}

/**
 * The skills of one discovery, as the load_skill tool and the prompt see them.
 * `load` only knows the names that were discovered, so it can never be talked
 * into reading a path. Loading is idempotent: `loaded()` lists each skill once,
 * in the order it was first loaded.
 */
export class SkillRegistry implements SkillSource {
  private readonly byName = new Map<string, DiscoveredSkill>();
  private readonly loadedOrder: string[] = [];

  constructor(
    skills: readonly DiscoveredSkill[],
    private readonly readFile: (path: string) => Promise<string>
  ) {
    for (const skill of skills) {
      this.byName.set(skill.name, skill);
    }
  }

  /** Discovers the skills and reads their bodies through the same `deps`. */
  static async discover(folders: readonly SkillFolder[], deps: SkillDeps): Promise<SkillRegistry> {
    const result = await discoverSkills(folders, deps);
    return new SkillRegistry(result.skills, (path) => deps.readFile(path));
  }

  list(): { name: string; description: string }[] {
    return [...this.byName.values()].map(({ name, description }) => ({ name, description }));
  }

  async load(name: string): Promise<{ name: string; body: string } | undefined> {
    if (!isValidSkillName(name)) {
      return undefined;
    }
    const skill = this.byName.get(name);
    if (!skill) {
      return undefined;
    }
    const body = parseSkillDocument(await this.readFile(skill.path)).body;
    if (!this.loadedOrder.includes(name)) {
      this.loadedOrder.push(name);
    }
    return { name, body };
  }

  loaded(): string[] {
    return [...this.loadedOrder];
  }
}

/**
 * The skills part of the system prompt: what is available, what is already in
 * the conversation, and the reminder to load a skill before relying on it.
 * Empty when there is nothing to offer.
 */
export function skillsPromptSection(
  skills: readonly { name: string; description: string }[],
  loaded: readonly string[]
): string {
  if (skills.length === 0) {
    return '';
  }
  const lines = [
    '## Skills',
    'Skills are packaged workflows and checklists for particular kinds of task. ' +
      'Only their names are listed here; call the load_skill tool to pull a skill\'s instructions in full before relying on it.',
  ];
  for (const skill of skills.slice(0, MAX_SKILLS)) {
    lines.push(`- ${skill.name}: ${skill.description}`);
  }
  if (loaded.length > 0) {
    lines.push(`Loaded skills: ${loaded.join(',')}`);
  }
  return lines.join('\n');
}
