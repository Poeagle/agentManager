import { readdirSync, type Dirent } from 'node:fs';
import { join } from 'node:path';
import { readFilePrefix } from '../file-prefix.js';
import { codexRolloutCandidateFromPrefix, type CodexRolloutCandidate } from './identity-parsing.js';

type CandidateFilter = (candidate: CodexRolloutCandidate) => boolean;

export function collectCodexRollouts(
  directory: string,
  result: CodexRolloutCandidate[],
  matches?: CandidateFilter,
): void {
  let entries: Dirent[];
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      collectCodexRollouts(path, result, matches);
      continue;
    }
    if (!entry.isFile()) continue;
    const id = /([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.jsonl$/i.exec(entry.name)?.[1];
    if (!id) continue;
    if (matches) {
      const prefix = readFilePrefix(path, 8 * 1024);
      if (!prefix) continue;
      // A long session_meta line may span the short read. Use the full probe
      // in that case so large instructions cannot hide a valid candidate.
      const end = prefix.indexOf('\n');
      if (end !== -1) {
        const metadata = codexRolloutCandidateFromPrefix(prefix.slice(0, end), id);
        if (!metadata || !matches(metadata)) continue;
      }
    }
    const candidate = codexRolloutCandidateFromPrefix(readFilePrefix(path), id);
    if (candidate && (!matches || matches(candidate))) result.push(candidate);
  }
}
