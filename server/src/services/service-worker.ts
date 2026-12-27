import {createRequire} from 'node:module';
import {Worker} from 'node:worker_threads';
import {config} from '../config.js';

export function createServiceWorker(parent:string,module:string,data:Record<string,unknown>,maxOldGenerationSizeMb:number){
  const source=parent.endsWith('.ts');
  const entry=new URL(`./${module}.${source?'ts':'js'}`,parent);
  const loader=source?createRequire(import.meta.url).resolve('tsx/esm/api'):null;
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
    name: module,eval:true,execArgv:[],
    workerData:{entry:entry.href,loader,path:config.dbPath,terminalSupport:{useDtach:config.useDtach,useTmux:config.useTmux},...data},
    resourceLimits:{maxOldGenerationSizeMb},
  });
}
