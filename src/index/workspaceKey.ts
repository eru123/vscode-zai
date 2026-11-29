import { createHash } from 'node:crypto';

/**
 * A stable, short identity for a set of workspace folders. Sorting makes the
 * key independent of the order VS Code reports the folders in.
 */
export function workspaceKey(folders: readonly string[]): string {
  const joined = [...folders].sort().join('\n');
  return createHash('sha1').update(joined).digest('hex').slice(0, 16);
}
