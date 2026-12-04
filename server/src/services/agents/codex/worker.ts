import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';
import { config } from '../../../config.js';

export function createCodexWorker(
  module: 'usage-report-worker' | 'usage-collection-worker' | 'legacy-binding-worker',
  data: Record<string, unknown>,
  maxOldGenerationSizeMb: number,
): Worker {
  const source = import.meta.url.endsWith('.ts');
  const entry = new URL(`./${module}.${source ? 'ts' : 'js'}`, import.meta.url);
  const loader = source ? createRequire(import.meta.url).resolve('tsx/esm/api') : null;
  return new Worker(`
    const { workerData } = require('node:worker_threads');
    (async () => {
      if (workerData.loader) {
        const { tsImport } = await import(require('node:url').pathToFileURL(workerData.loader).href);
        await tsImport(workerData.entry, workerData.entry);
      } else {
        await import(workerData.entry);
      }
    })().catch(error => setImmediate(() => { throw error; }));
  `, {
    name: module,
    eval: true,
    execArgv: [],
    workerData: { entry: entry.href, loader, path: config.dbPath, ...data },
    resourceLimits: { maxOldGenerationSizeMb },
  });
}
