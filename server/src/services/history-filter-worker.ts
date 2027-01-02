import { parentPort } from 'node:worker_threads';
import * as zlib from 'node:zlib';
import { readingMatch, type SearchQuery } from '../shared/history-search.js';

export type FilterInput = { data: Uint8Array; query: SearchQuery };

parentPort!.on('message', ({ id, query: { data, query } }: { id: number; query: FilterInput }) => {
  try {
    const decompress = zlib.zstdDecompressSync ?? zlib.inflateRawSync;
    const text = decompress(data, { maxOutputLength: 1024 * 1024 }).toString('utf16le');
    // A match across message boundaries is just an extra candidate.
    const excluded = !readingMatch(text, query.terms, query.quoted, true);
    parentPort!.postMessage({ id, result: { excluded } });
  } catch {
    parentPort!.postMessage({ id });
  }
});
