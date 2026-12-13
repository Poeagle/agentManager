import { opendir, lstat } from 'node:fs/promises';
import { join } from 'node:path';

/** Enumerate trusted Agent roots once per collection pass. Reuse the same
 * scanner for open native files and files with no platform tab. */
export async function* statisticsFiles(root: string, maxDepth: number): AsyncGenerator<string|null> {
  const source = await lstat(root).catch(error => {if(error.code!=='ENOENT')throw error;return null;});
  if (!source?.isDirectory() || source.isSymbolicLink()) return;
  let count = 0;
  async function* visit(directory: string, depth: number): AsyncGenerator<string|null> {
    for await (const entry of await opendir(directory)) {
      // Pause even in a tree containing only unrelated files. Resume at this entry next tick.
      if (++count > 40_000) { count=1; yield null; }
      if (entry.isSymbolicLink() || entry.name === '.agentmanager-imports') continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory() && depth < maxDepth) yield* visit(path, depth + 1);
      else if (entry.isFile() && entry.name.endsWith('.jsonl')) yield path;
    }
  }
  yield* visit(root, 0);
}
