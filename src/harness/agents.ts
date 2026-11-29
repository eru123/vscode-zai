import { readdir, readFile as readFsFile } from 'node:fs/promises';
import path from 'node:path';
import type { AgentCatalog, AgentDefinition } from './contract';

/** A markdown file that defines a sub-agent. */
export interface AgentFile {
  /** Where the file lives; shown in messages. */
  path: string;
}

/** A file the catalog reads through the host, so the catalog stays free of vscode. */
export interface AgentFileSource extends AgentFile {
  read(): Promise<string>;
}

/** Reads one file as text. */
export type ReadTextFile = (file: string) => Promise<string>;

/** Lists the agent markdown files of a folder, as full paths. */
export type ListAgentFiles = (dir: string) => Promise<string[]>;

/** The folder a workspace keeps its agents in: `<folder>/.zai/agents`. */
export function agentsFolder(folder: string): string {
  return path.join(folder, '.zai', 'agents');
}

/** What an agent name must look like; the same rule tool names follow. */
const NAME = /^[a-zA-Z0-9_-]{1,64}$/;

/** Every read-only tool, for the built-in agents that must change nothing. */
export const READ_ONLY_TOOLS: readonly string[] = [
  'read_file',
  'list_dir',
  'glob',
  'grep',
  'get_symbols',
  'codebase_search',
  'open_file',
  'get_diagnostics',
  'git_status',
  'git_diff',
  'get_open_files',
];

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/**
 * `key: value` lines, plus `key:` followed by `- item` lines. A key that
 * appears twice keeps its last value; lines that are not a key are ignored.
 */
function parseFrontmatter(lines: readonly string[]): Record<string, string> {
  const fields: Record<string, string> = {};
  for (let at = 0; at < lines.length; at++) {
    const match = /^([A-Za-z][\w-]*)\s*:\s*(.*)$/.exec(lines[at]);
    if (!match) {
      continue;
    }
    const key = match[1];
    let value = unquote(match[2]);
    if (value === '') {
      const items: string[] = [];
      while (at + 1 < lines.length && /^\s*-\s+/.test(lines[at + 1])) {
        at += 1;
        items.push(unquote(lines[at].replace(/^\s*-\s+/, '')));
      }
      if (items.length > 0) {
        value = items.join(', ');
      }
    }
    fields[key] = value;
  }
  return fields;
}

/** `tools` as a comma list or `*`; a missing or empty value means every tool. */
function parseTools(raw: string | undefined): AgentDefinition['tools'] {
  if (raw === undefined) {
    return '*';
  }
  const text = unquote(raw).replace(/^\[|\]$/g, '').trim();
  if (text === '' || text === '*') {
    return '*';
  }
  const names = text
    .split(',')
    .map((name) => unquote(name))
    .filter((name) => name !== '');
  return names.length > 0 ? names : '*';
}

function parseBoolean(raw: string | undefined): boolean | undefined {
  const text = raw?.trim().toLowerCase();
  if (text === 'true' || text === 'yes' || text === 'on' || text === '1') {
    return true;
  }
  if (text === 'false' || text === 'no' || text === 'off' || text === '0') {
    return false;
  }
  return undefined;
}

function parseMaxSteps(raw: string | undefined): number | undefined {
  const text = raw?.trim();
  if (!text || !/^\d+$/.test(text)) {
    return undefined;
  }
  const steps = Number(text);
  return steps > 0 ? steps : undefined;
}

/**
 * An agent definition from markdown: a `---` block of `key: value` lines with
 * at least `name` and `description`, then the body as the system prompt.
 * `tools` is a comma list or `*` (every tool, the default); `model`,
 * `maxSteps` and `thinking` are optional. Anything else in the block is
 * ignored. Returns undefined when the text is not an agent definition.
 */
export function parseAgentMarkdown(
  text: string,
  source: AgentDefinition['source'] = 'project'
): AgentDefinition | undefined {
  const lines = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n');
  let at = 0;
  while (at < lines.length && lines[at].trim() === '') {
    at += 1;
  }
  if (lines[at]?.trim() !== '---') {
    return undefined;
  }
  at += 1;
  const front: string[] = [];
  while (at < lines.length && lines[at].trim() !== '---') {
    front.push(lines[at]);
    at += 1;
  }
  if (at >= lines.length) {
    return undefined;
  }
  const body = lines
    .slice(at + 1)
    .join('\n')
    .trim();
  const fields = parseFrontmatter(front);
  const name = fields.name?.trim() ?? '';
  const description = fields.description?.trim() ?? '';
  if (!NAME.test(name) || !description) {
    return undefined;
  }
  const definition: AgentDefinition = {
    name,
    description,
    systemPrompt: body,
    tools: parseTools(fields.tools),
    source,
  };
  const model = fields.model?.trim();
  if (model) {
    definition.model = model;
  }
  const maxSteps = parseMaxSteps(fields.maxSteps);
  if (maxSteps !== undefined) {
    definition.maxSteps = maxSteps;
  }
  const thinking = parseBoolean(fields.thinking);
  if (thinking !== undefined) {
    definition.thinking = thinking;
  }
  return definition;
}

/** A catalog over a fixed list; the first definition of a name is the one kept. */
export class StaticAgentCatalog implements AgentCatalog {
  private readonly byName = new Map<string, AgentDefinition>();

  constructor(definitions: readonly AgentDefinition[]) {
    for (const definition of definitions) {
      if (!this.byName.has(definition.name)) {
        this.byName.set(definition.name, definition);
      }
    }
  }

  list(): AgentDefinition[] {
    return [...this.byName.values()];
  }

  get(name: string): AgentDefinition | undefined {
    return this.byName.get(name);
  }
}

export interface DirectoryAgentCatalogOptions {
  /** Recorded on every definition read from the files; a project folder by default. */
  source?: AgentDefinition['source'];
  /** Definitions added after the files; a file with the same name wins. */
  extra?: readonly AgentDefinition[];
  /** Where to log a file that is not a valid definition. */
  log?: (message: string) => void;
}

/**
 * The agents of one folder of markdown files, read through injected file
 * sources so the catalog never imports vscode. `load()` reads the files once;
 * `list()` and `get()` are empty before it and stable after it. A file that is
 * not a valid definition is skipped and logged, never thrown.
 */
export class DirectoryAgentCatalog implements AgentCatalog {
  private readonly files: readonly AgentFileSource[];
  private readonly options: DirectoryAgentCatalogOptions;
  private loaded: AgentCatalog = new StaticAgentCatalog([]);

  constructor(files: readonly AgentFileSource[] = [], options: DirectoryAgentCatalogOptions = {}) {
    this.files = files;
    this.options = options;
  }

  async load(): Promise<this> {
    const source = this.options.source ?? 'project';
    const definitions: AgentDefinition[] = [];
    for (const file of this.files) {
      let text: string;
      try {
        text = await file.read();
      } catch (err) {
        this.warn(`${file.path} could not be read: ${messageOf(err)}`);
        continue;
      }
      const definition = parseAgentMarkdown(text, source);
      if (!definition) {
        this.warn(`${file.path} is not an agent definition: it needs a --- block with a name and a description.`);
        continue;
      }
      if (definitions.some((other) => other.name === definition.name)) {
        this.warn(`${file.path} repeats the agent "${definition.name}"; the first definition stays.`);
        continue;
      }
      definitions.push(definition);
    }
    this.loaded = new StaticAgentCatalog([...definitions, ...(this.options.extra ?? [])]);
    return this;
  }

  list(): AgentDefinition[] {
    return this.loaded.list();
  }

  get(name: string): AgentDefinition | undefined {
    return this.loaded.get(name);
  }

  private warn(message: string): void {
    this.options.log?.(message);
  }
}

/** The `.md` files of `dir` by name; a missing folder is an empty list. */
export async function listAgentMarkdown(dir: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return [];
    }
    throw err;
  }
  return entries
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.md'))
    .map((entry) => path.join(dir, entry.name))
    .sort();
}

export interface LoadAgentFolderOptions extends DirectoryAgentCatalogOptions {
  /** Replaces the folder listing, for hosts that do not read the disk directly. */
  listFiles?: ListAgentFiles;
}

/**
 * The agents of `<folder>/.zai/agents/*.md`, loaded. `readFile` and
 * `options.listFiles` are injected so the host decides how the disk is read;
 * both default to Node's fs. A folder without agents yields an empty catalog.
 */
export async function loadAgentFolder(
  folder: string,
  readFile: ReadTextFile = (file) => readFsFile(file, 'utf8'),
  options: LoadAgentFolderOptions = {}
): Promise<DirectoryAgentCatalog> {
  const dir = agentsFolder(folder);
  const files = (await (options.listFiles ?? listAgentMarkdown)(dir)).map((file) => ({
    path: file,
    read: () => readFile(file),
  }));
  return new DirectoryAgentCatalog(files, options).load();
}

/**
 * One catalog over several, in precedence order: project, user, builtin.
 * The first catalog that has a name wins; a later entry never shadows it.
 */
export function mergeCatalogs(...catalogs: readonly AgentCatalog[]): AgentCatalog {
  return {
    list(): AgentDefinition[] {
      const seen = new Set<string>();
      const out: AgentDefinition[] = [];
      for (const catalog of catalogs) {
        for (const agent of catalog.list()) {
          if (!seen.has(agent.name)) {
            seen.add(agent.name);
            out.push(agent);
          }
        }
      }
      return out;
    },
    get(name: string): AgentDefinition | undefined {
      for (const catalog of catalogs) {
        const agent = catalog.get(name);
        if (agent) {
          return agent;
        }
      }
      return undefined;
    },
  };
}

/**
 * The agents every install has. The read-only ones share the read tool set,
 * so they cannot change the workspace whatever the mode allows.
 */
export function builtinAgents(): AgentDefinition[] {
  return [
    {
      name: 'explorer',
      description: 'Searches and reads the codebase and answers questions about it; makes no changes',
      systemPrompt:
        'You are the explorer sub-agent. Find things out fast and report facts with file:line references. Never edit anything.',
      tools: [...READ_ONLY_TOOLS],
      source: 'builtin',
    },
    {
      name: 'planner',
      description: 'Breaks a task into an ordered plan with risks and missing information',
      systemPrompt:
        'You are the planner sub-agent. Read what you need, then break the task into an ordered plan: ' +
        'concrete steps, the risk in each, and the information that is still missing. Post the plan with ' +
        'the todo tool and finish with a concise summary. Never edit anything.',
      tools: ['todo', ...READ_ONLY_TOOLS],
      source: 'builtin',
    },
    {
      name: 'reviewer',
      description: 'Reviews code or a diff for bugs, risks and missing tests; cites file:line',
      systemPrompt:
        'You are the reviewer sub-agent. Review the code or diff you were given for bugs, risks and ' +
        'missing tests. Cite every finding as file:line, worst first, and say what you could not check. Never edit anything.',
      tools: [...READ_ONLY_TOOLS],
      source: 'builtin',
    },
    {
      name: 'fixer',
      description: 'Applies a focused fix and runs the relevant checks',
      systemPrompt:
        'You are the fixer sub-agent. Make the smallest correct change and verify it by running a command when possible.',
      tools: '*',
      source: 'builtin',
    },
  ];
}
