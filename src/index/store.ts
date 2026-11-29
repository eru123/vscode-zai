import * as fs from 'node:fs/promises';
import * as nodePath from 'node:path';
import type { Chunk } from './chunk';
import type { Symbol } from './outline';

/** One indexed file as persisted: no raw text, only its chunks. */
export interface IndexSnapshotFile {
  mtime: number;
  size: number;
  languageId: string;
  chunks: Chunk[];
  symbols: Symbol[];
}

export interface IndexSnapshot {
  version: 1;
  workspaceKey: string;
  createdAt: number;
  files: Record<string, IndexSnapshotFile>;
}

const FILE_NAME = 'lexicon.json';
let tempCounter = 0;

function snapshotPath(dir: string): string {
  return nodePath.join(dir, FILE_NAME);
}

function isSnapshot(value: unknown): value is IndexSnapshot {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  if (
    record.version !== 1 ||
    typeof record.workspaceKey !== 'string' ||
    typeof record.createdAt !== 'number'
  ) {
    return false;
  }
  const files = record.files;
  if (!files || typeof files !== 'object' || Array.isArray(files)) {
    return false;
  }
  for (const file of Object.values(files as Record<string, unknown>)) {
    if (!file || typeof file !== 'object' || Array.isArray(file)) {
      return false;
    }
    const entry = file as Record<string, unknown>;
    if (
      typeof entry.mtime !== 'number' ||
      typeof entry.size !== 'number' ||
      typeof entry.languageId !== 'string' ||
      !Array.isArray(entry.chunks) ||
      !Array.isArray(entry.symbols)
    ) {
      return false;
    }
  }
  return true;
}

/** Persists a snapshot as `lexicon.json`, creating `dir` when needed. */
export async function saveIndex(dir: string, snapshot: IndexSnapshot): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
  const target = snapshotPath(dir);
  // A unique temp name keeps concurrent saves from clobbering each other.
  const temp = `${target}.${process.pid}.${tempCounter++}.tmp`;
  await fs.writeFile(temp, JSON.stringify(snapshot), 'utf8');
  try {
    await fs.rename(temp, target);
  } catch {
    // Some filesystems refuse to replace an open file; fall back to a direct write.
    await fs.writeFile(target, JSON.stringify(snapshot), 'utf8');
    await fs.rm(temp, { force: true });
  }
}

/** Loads a snapshot, or null when it is missing, corrupt or from another schema. */
export async function loadIndex(dir: string): Promise<IndexSnapshot | null> {
  let text: string;
  try {
    text = await fs.readFile(snapshotPath(dir), 'utf8');
  } catch {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(text);
    return isSnapshot(parsed) ? parsed : null;
  } catch {
    return null;
  }
}
