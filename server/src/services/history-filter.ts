import * as zlib from 'node:zlib';
import { availableParallelism, totalmem } from 'node:os';
import { fold, type SearchQuery } from '../shared/history-search.js';
import { createServiceReader } from './service-reader.js';
import type { FilterInput } from './history-filter-worker.js';

// Large global scans evict the detailed pages of earlier agents. Keep only
// folded public text for exclusion. A potential hit still takes the normal
// authorized path for ranking, excerpts and turn pairing.
// Do not reserve this memory up front. Bound the LRU on small hosts and
// inside containers as well as on the development machine.
const textLimit = Math.min(192 * 1024 * 1024, (process.constrainedMemory() || totalmem()) / 64);
const compact = new Map<string, { stamp: string; data: Buffer; size: number }>();
let compactBytes = 0;
function forgetText(key: string) {
  const old = compact.get(key);
  if (old) compactBytes -= old.size;
  compact.delete(key);
}
export function rememberSearchText(key: string, stamp: string, texts: string[]) {
  if (!texts.length || compact.get(key)?.stamp === stamp || !running) return;
  if (texts.reduce((sum, text) => sum + text.length, 0) > 256 * 1024) return;
  try {
    const input = Buffer.from(texts.map(fold).join('\n'), 'utf16le');
    const data = zlib.zstdCompressSync
      ? zlib.zstdCompressSync(input, {
          params: { [zlib.constants.ZSTD_c_compressionLevel]: 1 },
        })
      : zlib.deflateRawSync(input, { level: 1 });
    const size = data.buffer.byteLength + 2 * (key.length + stamp.length) + 256;
    forgetText(key);
    compact.set(key, { stamp, data, size });
    compactBytes += size;
    while (compactBytes > textLimit || compact.size > 4096) forgetText(compact.keys().next().value!);
  } catch {
    /* Optional acceleration. */
  }
}

export function dropSearchText(tab: string) {
  for (const key of compact.keys()) if (key.startsWith(tab + '\0')) forgetText(key);
}

// Allocate threads only on the first reuse of a global scan. Leave CPU for
// ordinary requests and keep this traffic off the prompt-context reader.
const workers: ReturnType<typeof createServiceReader<FilterInput, { excluded: boolean }>>[] = [];
const concurrency = Math.max(1, Math.min(4, availableParallelism() - 1));
let running = false,
  sequence = 0;
export function startHistoryFilters() {
  running = true;
  return async () => {
    running = false;
    compact.clear();
    compactBytes = 0;
    await Promise.all(workers.splice(0).map((worker) => worker.stop()));
  };
}
export async function excludesSearch(key: string, stamp: string, query: SearchQuery) {
  const item = compact.get(key);
  if (!item || item.stamp !== stamp || !query.terms.length) return false;
  compact.delete(key);
  compact.set(key, item);
  try {
    const slot = sequence++ % concurrency;
    const reader = (workers[slot] ??= createServiceReader<FilterInput, { excluded: boolean }>(
      'history-filter-worker',
      32,
    ));
    const result = await reader.run(String(sequence), { data: item.data, query });
    return result.excluded;
  } catch {
    // A missing or busy worker must never turn into a negative answer.
    return false;
  }
}
