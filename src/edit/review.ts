import * as nodePath from 'node:path';
import type * as vscode from 'vscode';
import { summarizeDiff, unifiedDiff } from './diff';

/**
 * The 'vscode' module, loaded on first use. Tests run in plain Node, where the
 * module does not exist, so nothing on the test path may import it at the top
 * level; every VS Code default goes through here and runs only when used.
 */
export function vscodeApi(): typeof vscode {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require('vscode') as typeof vscode;
}

/** A file as the agent wants it to be. */
export interface FileEdit {
  path: string;
  content: string;
}

/** The file system edits go through, so tests can run them in memory. */
export interface ApplyAdapter {
  /** The file's bytes, or undefined when it does not exist. */
  readFile(path: string): Promise<Uint8Array | undefined>;
  /** Writes the whole file, creating parent directories as needed. */
  writeFile(path: string, content: string): Promise<void>;
  deleteFile(path: string): Promise<void>;
}

/** One file as a host edit sees it. */
export interface EditEntry {
  path: string;
  content: string;
  /** The bytes the file held before the edit; undefined when it did not exist. */
  original?: Uint8Array;
  /** Remove the file instead of writing it (undo of a create). */
  remove?: boolean;
}

export interface AppliedEdit {
  path: string;
  /** Unified diff from the previous content to the new one. */
  diff: string;
  added: number;
  removed: number;
  /** The file did not exist before. */
  created: boolean;
}

export interface ApplyResult {
  applied: AppliedEdit[];
  /** When the edit landed, in milliseconds since the epoch. */
  appliedAt: number;
  /** Restores every file to what it held before, as one host edit. */
  undo(): Promise<void>;
}

export interface ApplyDeps {
  adapter: ApplyAdapter;
  /**
   * Applies the whole group as one host edit, so each file undoes in a single
   * step. Resolves false when the host refused, and the adapter is used instead.
   */
  applyEdit?: (entries: readonly EditEntry[]) => Promise<boolean>;
  now?: () => number;
}

// ignoreBOM keeps a byte-order mark in the text, so a rewrite puts it back.
const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
const encoder = new TextEncoder();

/**
 * Snapshots each file, writes the new contents, and hands back the diffs plus
 * an `undo` that puts the originals back through the same mechanism.
 */
export async function applyFileEdits(edits: readonly FileEdit[], deps: ApplyDeps): Promise<ApplyResult> {
  const snapshots = new Map<string, Uint8Array | undefined>();
  for (const edit of edits) {
    if (!snapshots.has(edit.path)) {
      snapshots.set(edit.path, await deps.adapter.readFile(edit.path));
    }
  }
  const entries: EditEntry[] = edits.map((edit) => ({
    path: edit.path,
    content: edit.content,
    original: snapshots.get(edit.path),
  }));
  await writeEntries(entries, deps);

  const applied = entries.map((entry) => {
    const before = entry.original === undefined ? '' : decoder.decode(entry.original);
    const diff = unifiedDiff(before, entry.content, entry.path);
    const { added, removed } = summarizeDiff(diff);
    return { path: entry.path, diff, added, removed, created: entry.original === undefined };
  });

  const undoEntries: EditEntry[] = entries.map((entry) =>
    entry.original === undefined
      ? { path: entry.path, content: '', remove: true }
      : { path: entry.path, content: decoder.decode(entry.original), original: entry.original }
  );
  const undo = async (): Promise<void> => {
    await writeEntries(undoEntries, deps);
  };
  return { applied, appliedAt: (deps.now ?? Date.now)(), undo };
}

async function writeEntries(entries: readonly EditEntry[], deps: ApplyDeps): Promise<void> {
  if (deps.applyEdit && (await deps.applyEdit(entries).catch(() => false))) {
    return;
  }
  for (const entry of entries) {
    if (entry.remove) {
      await deps.adapter.deleteFile(entry.path);
    } else {
      await deps.adapter.writeFile(entry.path, entry.content);
    }
  }
}

/** The tool-result record for a group of applied edits: paths, diffs, and totals. */
export function detailsFor(applied: readonly AppliedEdit[]): {
  files: string[];
  diffs: Record<string, string>;
  added: number;
  removed: number;
} {
  const diffs: Record<string, string> = {};
  let added = 0;
  let removed = 0;
  for (const edit of applied) {
    diffs[edit.path] = edit.diff;
    added += edit.added;
    removed += edit.removed;
  }
  return { files: applied.map((edit) => edit.path), diffs, added, removed };
}

function isFileNotFound(err: unknown): boolean {
  return err instanceof Error && (err as { code?: unknown }).code === 'FileNotFound';
}

/** Reads and writes through the VS Code file system, preferring an open document's text. */
export function vscodeApplyAdapter(): ApplyAdapter {
  return {
    async readFile(path) {
      const vscode = vscodeApi();
      // An open document is what a host edit replaces, so its text is the truth
      // for edits, unsaved changes included.
      const open = vscode.workspace.textDocuments.find(
        (doc) => doc.uri.scheme === 'file' && doc.uri.fsPath === path
      );
      if (open) {
        return encoder.encode(open.getText());
      }
      try {
        return await vscode.workspace.fs.readFile(vscode.Uri.file(path));
      } catch (err) {
        if (isFileNotFound(err)) {
          return undefined;
        }
        throw err;
      }
    },
    async writeFile(path, content) {
      const vscode = vscodeApi();
      await vscode.workspace.fs.createDirectory(vscode.Uri.file(nodePath.dirname(path)));
      await vscode.workspace.fs.writeFile(vscode.Uri.file(path), encoder.encode(content));
    },
    async deleteFile(path) {
      const vscode = vscodeApi();
      try {
        await vscode.workspace.fs.delete(vscode.Uri.file(path));
      } catch (err) {
        if (!isFileNotFound(err)) {
          throw err;
        }
      }
    },
  };
}

/**
 * Applies the group as one WorkspaceEdit: existing files are replaced over
 * their full range, new files are created, removals are deleted. VS Code undoes
 * every file in the group in one step. Open documents are then saved, so the
 * disk matches what the agent wrote and a command that follows sees it.
 */
export async function vscodeApplyEdit(entries: readonly EditEntry[]): Promise<boolean> {
  const vscode = vscodeApi();
  const edit = new vscode.WorkspaceEdit();
  for (const entry of entries) {
    const uri = vscode.Uri.file(entry.path);
    if (entry.remove) {
      edit.deleteFile(uri, { ignoreIfNotExists: true });
      continue;
    }
    if (entry.original === undefined) {
      await vscode.workspace.fs.createDirectory(vscode.Uri.file(nodePath.dirname(entry.path)));
      edit.createFile(uri, { overwrite: true, contents: encoder.encode(entry.content) });
      continue;
    }
    const document = await vscode.workspace.openTextDocument(uri);
    const lastLine = document.lineAt(document.lineCount - 1);
    edit.replace(uri, new vscode.Range(new vscode.Position(0, 0), lastLine.range.end), entry.content);
  }
  const applied = await vscode.workspace.applyEdit(edit);
  if (!applied) {
    return false;
  }
  for (const entry of entries) {
    if (entry.remove) {
      continue;
    }
    const document = vscode.workspace.textDocuments.find((doc) => doc.uri.fsPath === entry.path);
    if (document?.isDirty) {
      try {
        await document.save();
      } catch {
        // the text is still in the buffer; the user can save it
      }
    }
  }
  return true;
}

/** The production dependencies: VS Code's file system and one-step WorkspaceEdits. */
export function vscodeApplyDeps(): ApplyDeps {
  return { adapter: vscodeApplyAdapter(), applyEdit: vscodeApplyEdit };
}
