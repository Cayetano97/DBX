// A connection was renamed: the saved queries that name it by its old name have to follow. This part is only the folder on disk;
// the caller edits the buffers of the files that are open (a write here would be undone by the next save of their unsaved text).
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { renameConnection } from './header.ts';

/**
 * Rewrites, under `root`, the first line of every `.sql` file that names `from` so that it names `to`. Paths in `skip` are left
 * alone (the caller has them open). Returns the files written. Errors are reported and the rest go on.
 */
export async function retargetSavedQueries(
  root: string,
  from: string,
  to: string,
  skip: ReadonlySet<string> = new Set(),
  onError?: (file: string, err: unknown) => void,
): Promise<string[]> {
  const changed: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    let items: import('node:fs').Dirent[];
    try {
      items = await fs.readdir(dir, { withFileTypes: true });
    } catch (err) {
      onError?.(dir, err);
      return;
    }
    for (const item of items) {
      if (item.name.startsWith('.')) continue;
      const file = path.join(dir, item.name);
      if (item.isDirectory()) {
        await walk(file);
        continue;
      }
      if (!item.isFile() || !/\.sql$/i.test(item.name) || skip.has(file)) continue;
      try {
        const text = await fs.readFile(file, 'utf8');
        const renamed = renameConnection(text, from, to);
        if (renamed === undefined) continue;
        await fs.writeFile(file, renamed, 'utf8');
        changed.push(file);
      } catch (err) {
        onError?.(file, err);
      }
    }
  };
  await walk(root);
  return changed;
}
