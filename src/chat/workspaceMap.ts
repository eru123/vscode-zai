import * as nodePath from 'node:path';
import { TextDecoder } from 'node:util';
import type * as vscode from 'vscode';
import { globToRegExp } from '../agent/permissions';

export interface WorkspaceFolderFacts {
  name: string;
  path: string;
}

/** What the host knows about the workspace, before it becomes prompt text. */
export interface WorkspaceFacts {
  folders: WorkspaceFolderFacts[];
  stack: string[];
  tree: string;
  readme?: string;
  instructions: { path: string; text: string }[];
}

export interface WorkspaceMapSettings {
  /** Workspace-relative paths already listed by the codebase index, for the file tree. */
  listFiles?: () => string[] | undefined;
  /** Extra glob patterns kept out of the file tree. */
  exclude?: readonly string[];
  maxTreeEntries?: number;
  maxTreeLines?: number;
}

const MAX_README_LINES = 80;
const MAX_README_CHARS = 6_000;
const MAX_INSTRUCTION_CHARS = 8_000;
const MAX_INSTRUCTIONS_CHARS = 24_000;
const MAX_MANIFEST_CHARS = 512 * 1024;
const DEFAULT_TREE_LINES = 120;
const DEFAULT_TREE_ENTRIES = 400;
const DEFAULT_TREE_DEPTH = 4;

const MANIFEST_NAMES = [
  'package.json',
  'go.mod',
  'Cargo.toml',
  'composer.json',
  'pyproject.toml',
  'requirements.txt',
  'Gemfile',
  'Dockerfile',
  'docker-compose.yml',
  'docker-compose.yaml',
  'wrangler.toml',
  'wrangler.json',
] as const;

/** Dependencies worth naming in the stack line. */
const NOTABLE_DEPS: Record<string, string> = {
  react: 'React',
  vue: 'Vue',
  svelte: 'Svelte',
  next: 'Next.js',
  vite: 'Vite',
  vitest: 'Vitest',
  jest: 'Jest',
  hono: 'Hono',
  express: 'Express',
  fastify: 'Fastify',
  '@types/vscode': 'Editor extension',
  typescript: 'TypeScript',
};

/** Keeps the head of a long string and marks the cut. */
export function clip(text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text;
  }
  return `${text.slice(0, maxChars)}\n… [truncated]`;
}

function clipLines(text: string, maxLines: number): string {
  const lines = text.split('\n');
  return lines.length > maxLines ? lines.slice(0, maxLines).join('\n') : text;
}

function parseJson(text: string | undefined): Record<string, unknown> | undefined {
  if (!text) {
    return undefined;
  }
  try {
    const value = JSON.parse(text) as unknown;
    return value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

async function readCapped(
  fs: vscode.FileSystem,
  uri: vscode.Uri,
  maxChars: number,
  decoder: TextDecoder
): Promise<string | undefined> {
  try {
    const bytes = await fs.readFile(uri);
    const text = decoder.decode(bytes);
    return text.length > maxChars ? clip(text, maxChars) : text;
  } catch {
    return undefined;
  }
}

function listNames(value: unknown): string[] {
  return value && typeof value === 'object' ? Object.keys(value) : [];
}

/** The stack lines a folder's manifests imply. */
async function detectStack(
  folder: vscode.Uri,
  manifests: Map<string, string>,
  vs: typeof import('vscode')
): Promise<string[]> {
  const out: string[] = [];

  const pkg = parseJson(manifests.get('package.json'));
  if (pkg) {
    if (typeof pkg.name === 'string' && pkg.name) {
      out.push(`npm package ${pkg.name}`);
    }
    const deps: Record<string, unknown> = {};
    for (const key of ['dependencies', 'devDependencies']) {
      const value = pkg[key];
      if (value && typeof value === 'object') {
        Object.assign(deps, value);
      }
    }
    for (const [dep, label] of Object.entries(NOTABLE_DEPS)) {
      if (dep in deps) {
        out.push(label);
      }
    }
    const scripts = listNames(pkg.scripts);
    if (scripts.length > 0) {
      out.push(`scripts: ${scripts.slice(0, 10).join(', ')}`);
    }
  }

  const go = manifests.get('go.mod');
  if (go) {
    const match = /^\s*module\s+(.+)$/m.exec(go);
    if (match) {
      out.push(`Go module ${match[1].trim()}`);
    }
  }

  const cargo = manifests.get('Cargo.toml');
  if (cargo) {
    const match = /^\s*name\s*=\s*"([^"]+)"/m.exec(cargo);
    if (match) {
      out.push(`Rust crate ${match[1]}`);
    }
  }

  const composer = parseJson(manifests.get('composer.json'));
  if (composer) {
    const requires = listNames(composer.require);
    if (requires.length > 0) {
      out.push(`Composer: ${requires.slice(0, 10).join(', ')}`);
    }
  }

  const pyproject = manifests.get('pyproject.toml');
  if (pyproject) {
    const match = /dependencies\s*=\s*\[([^\]]*)\]/.exec(pyproject);
    if (match) {
      const deps = [...match[1].matchAll(/["']([^"']+)["']/g)].map((entry) => entry[1]);
      if (deps.length > 0) {
        out.push(`Python: ${deps.slice(0, 10).join(', ')}`);
      }
    }
  }

  const requirements = manifests.get('requirements.txt');
  if (requirements) {
    const deps = requirements
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#') && !line.startsWith('-'))
      .map((line) => line.split(/[=<>!~;\[ ]/)[0])
      .filter(Boolean);
    if (deps.length > 0) {
      out.push(`Python: ${deps.slice(0, 10).join(', ')}`);
    }
  }

  const gemfile = manifests.get('Gemfile');
  if (gemfile) {
    const gems = [...gemfile.matchAll(/^\s*gem\s+['"]([^'"]+)['"]/gm)].map((match) => match[1]);
    if (gems.length > 0) {
      out.push(`Ruby: ${gems.slice(0, 10).join(', ')}`);
    }
  }

  // Read the folder's own entries rather than searching the tree for one file.
  const csproj = (await listDirectory(vs, folder)).find((name) => name.endsWith('.csproj'));
  if (csproj) {
    out.push(`.NET project ${nodePath.basename(csproj, '.csproj')}`);
  }
  if (manifests.has('Dockerfile')) {
    out.push('Docker');
  }
  if (manifests.has('docker-compose.yml') || manifests.has('docker-compose.yaml')) {
    out.push('Docker Compose');
  }
  if (manifests.has('wrangler.toml') || manifests.has('wrangler.json')) {
    out.push('Cloudflare Worker');
  }
  return out;
}

interface TreeNode {
  name: string;
  directory: boolean;
  children: Map<string, TreeNode>;
}

function compareNodes(a: TreeNode, b: TreeNode): number {
  if (a.directory !== b.directory) {
    return a.directory ? -1 : 1;
  }
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

/**
 * An indented tree over relative file paths. Directories end with `/`,
 * directories sort before files, and a long tree ends with `… N more`.
 */
export function renderTree(paths: readonly string[], maxLines = 120, maxDepth = 4): string {
  const root: TreeNode = { name: '', directory: true, children: new Map() };
  let total = 0;
  for (const path of paths) {
    const parts = path.split('/').filter((part) => part.length > 0);
    if (parts.length === 0 || parts.length > maxDepth) {
      continue;
    }
    let node = root;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      let child = node.children.get(part);
      if (!child) {
        child = { name: part, directory: i < parts.length - 1, children: new Map() };
        node.children.set(part, child);
        total += 1;
      } else if (i === parts.length - 1) {
        child.directory = false;
      }
      node = child;
    }
  }

  const lines: string[] = [];
  let emitted = 0;
  const limit = total <= maxLines ? total : Math.max(1, maxLines - 1);
  const walk = (node: TreeNode, depth: number): boolean => {
    const children = [...node.children.values()].sort(compareNodes);
    for (const child of children) {
      if (emitted >= limit) {
        return false;
      }
      lines.push(`${'  '.repeat(depth)}${child.name}${child.directory ? '/' : ''}`);
      emitted += 1;
      if (child.children.size > 0 && !walk(child, depth + 1)) {
        return false;
      }
    }
    return true;
  };
  walk(root, 0);
  if (emitted < total) {
    lines.push(`… ${total - emitted} more`);
  }
  return lines.join('\n');
}

function indent(text: string, prefix: string): string {
  return text
    .split('\n')
    .map((line) => `${prefix}${line}`)
    .join('\n');
}

/**
 * Reads the workspace: folders, detected stack, a file tree, the README head
 * and the project instructions. Everything is capped so a huge repository
 * cannot fill the prompt.
 */
/** Entry names of a directory through the workspace file system; a missing directory is empty. */
async function listDirectory(vs: typeof import('vscode'), dir: import('vscode').Uri): Promise<string[]> {
  try {
    const entries = await vs.workspace.fs.readDirectory(dir);
    return entries.filter(([, type]) => type === vs.FileType.File || type === vs.FileType.SymbolicLink).map(([name]) => name);
  } catch {
    return [];
  }
}

export async function collectWorkspaceFacts(
  folders: readonly vscode.Uri[],
  settings: WorkspaceMapSettings = {}
): Promise<WorkspaceFacts> {
  const vs = await import('vscode');
  const facts: WorkspaceFacts = { folders: [], stack: [], tree: '', instructions: [] };
  if (folders.length === 0) {
    return facts;
  }
  const maxEntries = settings.maxTreeEntries ?? DEFAULT_TREE_ENTRIES;
  const maxLines = settings.maxTreeLines ?? DEFAULT_TREE_LINES;
  const extraExcludes = (settings.exclude ?? []).map((glob) => globToRegExp(glob));
  const stack = new Set<string>();
  const readmes: string[] = [];
  const trees: string[] = [];
  const decoder = new TextDecoder();

  for (const folder of folders) {
    const path = folder.fsPath;
    facts.folders.push({ name: nodePath.basename(path) || path, path });

    const manifests = new Map<string, string>();
    for (const name of MANIFEST_NAMES) {
      const text = await readCapped(vs.workspace.fs, vs.Uri.joinPath(folder, name), MAX_MANIFEST_CHARS, decoder);
      if (text !== undefined) {
        manifests.set(name, text);
      }
    }
    for (const item of await detectStack(folder, manifests, vs)) {
      stack.add(item);
    }

    const readme = await readCapped(vs.workspace.fs, vs.Uri.joinPath(folder, 'README.md'), 128_000, decoder);
    if (readme) {
      readmes.push(clip(clipLines(readme, MAX_README_LINES), MAX_README_CHARS));
    }

    const agents = await readCapped(
      vs.workspace.fs,
      vs.Uri.joinPath(folder, 'AGENTS.md'),
      MAX_INSTRUCTION_CHARS,
      decoder
    );
    if (agents) {
      facts.instructions.push({ path: vs.Uri.joinPath(folder, 'AGENTS.md').fsPath, text: agents });
    }

    const rulesDir = vs.Uri.joinPath(folder, '.zai', 'rules');
    const ruleNames = (await listDirectory(vs, rulesDir)).filter((name) => name.endsWith('.md')).sort();
    const ordered = ruleNames.slice(0, 50).map((name) => vs.Uri.joinPath(rulesDir, name));
    for (const uri of ordered) {
      const text = await readCapped(vs.workspace.fs, uri, MAX_INSTRUCTION_CHARS, decoder);
      if (text) {
        facts.instructions.push({ path: uri.fsPath, text });
      }
    }

    // The tree comes from the codebase index's own listing; the prompt never
    // searches the workspace itself.
    const listed = settings.listFiles?.() ?? [];
    const prefix = nodePath.basename(path) + '/';
    const paths = listed
      .map((relative) => (relative.startsWith(prefix) ? relative.slice(prefix.length) : relative))
      .filter((relative) => relative.length > 0 && !extraExcludes.some((re) => re.test(relative)))
      .slice(0, maxEntries);
    const tree =
      paths.length > 0
        ? renderTree(paths, maxLines, DEFAULT_TREE_DEPTH)
        : '(file tree not available yet; the index is still building)';
    trees.push(folders.length > 1 ? `${facts.folders[facts.folders.length - 1].name}/\n${indent(tree, '  ')}` : tree);
  }

  facts.stack = [...stack];
  if (readmes.length > 0) {
    facts.readme = clip(readmes.join('\n\n---\n\n'), MAX_README_CHARS);
  }
  facts.tree = trees.filter(Boolean).join('\n\n');

  let budget = MAX_INSTRUCTIONS_CHARS;
  const kept: WorkspaceFacts['instructions'] = [];
  for (const instruction of facts.instructions) {
    if (budget <= 0) {
      break;
    }
    const text = clip(instruction.text, Math.min(MAX_INSTRUCTION_CHARS, budget));
    budget = Math.max(0, budget - text.length);
    kept.push({ path: instruction.path, text });
  }
  facts.instructions = kept;
  return facts;
}

/** The workspace part of the system prompt. */
export function formatWorkspaceSection(facts: WorkspaceFacts): string {
  const lines: string[] = ['## Workspace', ''];
  if (facts.folders.length === 0) {
    lines.push('Folders: none');
  } else {
    lines.push('Folders:');
    for (const folder of facts.folders) {
      lines.push(`- ${folder.path}${folder.name && folder.name !== folder.path ? ` (${folder.name})` : ''}`);
    }
  }
  lines.push('', 'Stack:');
  if (facts.stack.length === 0) {
    lines.push('- nothing detected');
  } else {
    for (const item of facts.stack) {
      lines.push(`- ${item}`);
    }
  }
  if (facts.tree) {
    lines.push('', 'File tree:', facts.tree);
  }
  if (facts.readme) {
    lines.push('', 'README (head):', '```md', clip(facts.readme, MAX_README_CHARS), '```');
  }
  if (facts.instructions.length > 0) {
    lines.push('', 'Project instructions (authoritative: follow them over general habits):', '');
    for (const instruction of facts.instructions) {
      lines.push(`### ${instruction.path}`, clip(instruction.text, MAX_INSTRUCTION_CHARS), '');
    }
  }
  return lines.join('\n').trimEnd();
}
