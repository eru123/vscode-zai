import * as nodeFs from 'node:fs/promises';
import * as nodePath from 'node:path';
import type * as vscode from 'vscode';

export interface CustomPrompt {
  name: string;
  description?: string;
  template: string;
}

export type PromptFs = Pick<typeof nodeFs, 'readdir' | 'readFile'>;

/**
 * Every `*.md` under `<folder>/.zai/prompts/`. The first line may carry the
 * description; it is removed from the template.
 */
export async function loadCustomPrompts(dirs: readonly string[], fs: PromptFs = nodeFs): Promise<CustomPrompt[]> {
  const prompts: CustomPrompt[] = [];
  const seen = new Set<string>();
  for (const dir of dirs) {
    const folder = nodePath.join(dir, '.zai', 'prompts');
    let names: string[];
    try {
      names = await fs.readdir(folder);
    } catch {
      continue;
    }
    const files = names
      .filter((name) => name.toLowerCase().endsWith('.md'))
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const name of files) {
      const promptName = name.replace(/\.md$/i, '');
      if (seen.has(promptName)) {
        continue;
      }
      let raw: string;
      try {
        raw = await fs.readFile(nodePath.join(folder, name), 'utf8');
      } catch {
        continue;
      }
      seen.add(promptName);
      prompts.push(parsePrompt(promptName, raw));
    }
  }
  return prompts;
}

function parsePrompt(name: string, raw: string): CustomPrompt {
  const lines = raw.split('\n');
  const match = /^description\s*:\s*(.*)$/i.exec(lines[0] ?? '');
  if (match) {
    const description = match[1].trim();
    return {
      name,
      description: description || undefined,
      template: lines.slice(1).join('\n').replace(/^\n+/, '').trimEnd(),
    };
  }
  return { name, template: raw.trim() };
}

/** Replaces `${name}` and `{{name}}`; a missing variable becomes empty. */
export function expandPrompt(
  prompt: string,
  vars: { selection?: string; file?: string; input?: string }
): string {
  return prompt
    .replace(/\$\{(selection|file|input)\}/g, (_match, key: string) => vars[key as keyof typeof vars] ?? '')
    .replace(/\{\{\s*(selection|file|input)\s*\}\}/g, (_match, key: string) => vars[key as keyof typeof vars] ?? '');
}

/** The custom prompts of a workspace, from its folder uris. */
export function loadCustomPromptsForWorkspace(folders: readonly vscode.Uri[]): Promise<CustomPrompt[]> {
  return loadCustomPrompts(folders.map((folder) => folder.fsPath));
}
