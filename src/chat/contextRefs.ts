import * as nodePath from 'node:path';
import type * as vscode from 'vscode';
import { secretPatternOf } from '../agent/permissions';
import type { AttachmentRef } from './types';

export interface AttachmentResolverDeps {
  readFile(path: string): Promise<Uint8Array>;
  stat?(path: string): Promise<{ size: number } | undefined>;
  maxChars: number;
  secretPatterns: readonly string[];
  workspaceFolders: readonly string[];
}

export interface DiagnosticEntry {
  file: string;
  line: number;
  character: number;
  severity: string;
  message: string;
  source?: string;
}

const TRUNCATED = '[truncated]';
const MAX_DIAGNOSTICS = 200;
const SEVERITIES = ['error', 'warning', 'information', 'hint'];

let vscodeModule: typeof import('vscode') | undefined;

/** VS Code is required lazily so the pure half of this module loads in plain Node. */
function vscodeApi(): typeof import('vscode') {
  if (!vscodeModule) {
    vscodeModule = require('vscode') as typeof import('vscode');
  }
  return vscodeModule;
}

function resolvePath(path: string, workspaceFolders: readonly string[]): string {
  if (nodePath.isAbsolute(path)) {
    return path;
  }
  const root = workspaceFolders[0];
  return root ? nodePath.join(root, path) : nodePath.resolve(path);
}

/**
 * Reads the file attachments the user pinned, refusing anything that looks
 * like a secret and capping the content. Refs with content already on them
 * (selections, diagnostics, diffs) pass through untouched.
 */
export async function resolveAttachments(
  refs: readonly AttachmentRef[],
  deps: AttachmentResolverDeps
): Promise<AttachmentRef[]> {
  const out: AttachmentRef[] = [];
  for (const ref of refs) {
    if (ref.kind !== 'file' || ref.content !== undefined || !ref.path) {
      out.push({ ...ref });
      continue;
    }
    const path = resolvePath(ref.path, deps.workspaceFolders);
    if (secretPatternOf(path, deps.secretPatterns)) {
      out.push({ ...ref, content: 'Refused: this file looks like a secret' });
      continue;
    }
    try {
      if (deps.stat) {
        const info = await deps.stat(path);
        if (info && info.size > deps.maxChars * 8) {
          out.push({ ...ref, content: 'Refused: this file is too large to attach' });
          continue;
        }
      }
      const bytes = await deps.readFile(path);
      let text = new TextDecoder().decode(bytes);
      if (text.length > deps.maxChars) {
        text = `${text.slice(0, deps.maxChars)}\n${TRUNCATED}`;
      }
      out.push({ ...ref, content: text });
    } catch (err) {
      out.push({
        ...ref,
        content: `Error: could not read file: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }
  return out;
}

/** The active editor's selection as an attachment, or undefined when nothing is selected. */
export function selectionAttachment(editor: vscode.TextEditor): AttachmentRef | undefined {
  const selection = editor.selection;
  const text = editor.document.getText(selection);
  if (!text) {
    return undefined;
  }
  const file = editor.document.uri.fsPath;
  const start = selection.start.line + 1;
  const end = selection.end.line + 1;
  return {
    kind: 'selection',
    label: `Selection in ${nodePath.basename(file)}:${start}-${end}`,
    path: file,
    range: {
      start: { line: selection.start.line, character: selection.start.character },
      end: { line: selection.end.line, character: selection.end.character },
    },
    content: text,
  };
}

/** Diagnostics as plain text, one line per problem. */
export function formatDiagnostics(entries: readonly DiagnosticEntry[]): string {
  if (entries.length === 0) {
    return 'No diagnostics.';
  }
  return entries
    .map(
      (entry) =>
        `- ${entry.file}:${entry.line}:${entry.character} [${entry.severity}] ${entry.message}${
          entry.source ? ` (${entry.source})` : ''
        }`
    )
    .join('\n');
}

/**
 * Diagnostics for one file, or for the whole workspace when no uri is given.
 * Returns undefined when there is nothing to report.
 */
export function diagnosticsAttachment(uri?: vscode.Uri): AttachmentRef | undefined {
  const vs = vscodeApi();
  const target = uri?.fsPath;
  const entries: DiagnosticEntry[] = [];
  for (const [resource, diagnostics] of vs.languages.getDiagnostics()) {
    if (target && resource.fsPath !== target) {
      continue;
    }
    for (const diagnostic of diagnostics) {
      entries.push({
        file: nodePath.basename(resource.fsPath),
        line: diagnostic.range.start.line + 1,
        character: diagnostic.range.start.character + 1,
        severity: SEVERITIES[diagnostic.severity] ?? String(diagnostic.severity),
        message: diagnostic.message,
        source: diagnostic.source,
      });
    }
  }
  if (entries.length === 0) {
    return undefined;
  }
  const shown = entries.slice(0, MAX_DIAGNOSTICS);
  const label = target ? `Diagnostics in ${nodePath.basename(target)}` : 'Workspace diagnostics';
  const extra = entries.length > shown.length ? `\n… ${entries.length - shown.length} more` : '';
  return {
    kind: 'diagnostics',
    label,
    path: target,
    content: `${formatDiagnostics(shown)}${extra}`,
  };
}

/** The current git changes (staged first, then unstaged plus untracked), capped. */
export async function gitDiffAttachment(maxChars: number): Promise<AttachmentRef | undefined> {
  const git = await import('../scm/gitScm');
  const api = await git.getGitApi();
  if (!api) {
    return undefined;
  }
  const repo = git.pickRepository(api);
  if (!repo) {
    return undefined;
  }
  const changes = await git.collectChanges(repo, maxChars);
  if (!changes) {
    return undefined;
  }
  const content = `Repository: ${changes.repoName}\nSource: ${changes.source}\n\n${changes.diff}`;
  return {
    kind: 'git',
    label: `Git changes in ${changes.repoName}`,
    content: content.length > maxChars ? `${content.slice(0, maxChars)}\n${TRUNCATED}` : content,
  };
}
