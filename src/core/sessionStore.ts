import { createHash, randomUUID } from 'node:crypto';
import * as nodeFs from 'node:fs/promises';
import * as nodePath from 'node:path';
import { sessionSchema, summarizeAll, type Session, type SessionSummary } from '../chat/session';

export type SessionFs = Pick<
  typeof nodeFs,
  'mkdir' | 'readdir' | 'readFile' | 'writeFile' | 'unlink' | 'rename'
>;

/**
 * Sessions on disk: one JSON file per session under `dir`. Writes go to a
 * temporary file first and are renamed into place, so a crash never leaves a
 * half-written session behind.
 */
export class SessionStore {
  /** Called with the path and the reason of every file that fails validation. */
  onCorrupt?: (path: string, reason: string) => void;

  constructor(
    private readonly dir: string,
    private readonly fs: SessionFs = nodeFs
  ) {}

  async load(): Promise<Session[]> {
    let names: string[];
    try {
      names = await this.fs.readdir(this.dir);
    } catch {
      return [];
    }
    const sessions: Session[] = [];
    for (const name of names) {
      if (!name.endsWith('.json')) {
        continue;
      }
      const path = nodePath.join(this.dir, name);
      try {
        const raw = await this.fs.readFile(path, 'utf8');
        const parsed = sessionSchema.safeParse(JSON.parse(raw));
        if (parsed.success) {
          sessions.push(parsed.data);
        } else {
          this.onCorrupt?.(path, parsed.error.message);
        }
      } catch (err) {
        this.onCorrupt?.(path, err instanceof Error ? err.message : String(err));
      }
    }
    return sessions.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async save(session: Session): Promise<void> {
    await this.fs.mkdir(this.dir, { recursive: true });
    const target = this.path(session.id);
    const temp = `${target}.${randomUUID()}.tmp`;
    const data = `${JSON.stringify(session, null, 2)}\n`;
    try {
      await this.fs.writeFile(temp, data, 'utf8');
      await this.fs.rename(temp, target);
    } catch (err) {
      await this.fs.unlink(temp).catch(() => undefined);
      throw err;
    }
  }

  async delete(id: string): Promise<void> {
    try {
      await this.fs.unlink(this.path(id));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw err;
      }
    }
  }

  async list(): Promise<SessionSummary[]> {
    return summarizeAll(await this.load());
  }

  /** Deletes the oldest sessions beyond `keep`; returns how many went away. */
  async prune(keep = 50): Promise<number> {
    const sessions = await this.load();
    const excess = sessions.slice(Math.max(0, keep));
    for (const session of excess) {
      await this.delete(session.id);
    }
    return excess.length;
  }

  private path(id: string): string {
    return nodePath.join(this.dir, `${nodePath.basename(id)}.json`);
  }
}

/** A short stable key for a set of workspace folders, for per-workspace caches. */
export function workspaceStorageKey(folders: readonly string[]): string {
  const sorted = [...folders].map((folder) => folder.split('\\').join('/')).sort();
  return createHash('sha1').update(sorted.join('\n')).digest('hex').slice(0, 16);
}
