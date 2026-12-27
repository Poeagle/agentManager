import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { runGit } from './git-config.js';
import type { GitRead, GitResult } from './git-read-worker.js';

// Linux forks copy the server page tables even for a short rev-parse. Keep the
// parent of read commands small. Never retain worktree contents or results.
export function gitReader() {
  let child:ChildProcess|undefined;
  let sequence=0;
  let closed=false;
  const pending=new Map<number,{
    resolve:(value:string)=>void;
    reject:(error:Error)=>void;
    timer:NodeJS.Timeout;
  }>();

  function start() {
    const source=import.meta.url.endsWith('.ts');
    const worker=fork(new URL(source?'./git-read-worker.ts':'./git-read-worker.js',import.meta.url),[],{
      execArgv:source?['--import',import.meta.resolve('tsx')]:[], serialization:'advanced',
      stdio:['ignore','ignore','ignore','ipc'],
    });
    child=worker;
    function fail() {
      if (child!==worker) return;
      child=undefined;
      for (const item of pending.values()) {
        clearTimeout(item.timer);
        item.reject(Error('Git 读取进程不可用'));
      }
      pending.clear();
      if (worker.connected) worker.disconnect();
    }
    worker.once('error',fail);
    worker.once('exit',fail);
    worker.once('disconnect',fail);
    worker.on('message',(result:GitResult)=>{
      if (child!==worker) return;
      const item=pending.get(result.id);
      if (!item) return;
      pending.delete(result.id);
      clearTimeout(item.timer);
      if ('error' in result) item.reject(Object.assign(Error(result.error),{stderr:result.stderr}));
      else item.resolve(result.stdout);
    });
    return worker;
  }
  async function read(cwd:string,args:string[]) {
    if (closed || pending.size>=16) throw Error('Git 读取繁忙');
    const worker=child??start();
    const id=++sequence;
    return new Promise<string>((resolve,reject)=>{
      const timer=setTimeout(()=>worker.kill(),20_000);
      pending.set(id,{resolve,reject,timer});
      const sent = (error:Error|null) => {
        if (error && pending.delete(id)) {
          clearTimeout(timer);
          reject(error);
        }
      };
      try { worker.send({id,cwd,args} satisfies GitRead,sent); }
      catch (error) { sent(error as Error); }
    });
  }
  async function close() {
    closed=true;
    const worker=child;
    if (!worker) return;
    const exited=once(worker,'exit');
    if (worker.connected) worker.disconnect();
    await exited;
  }
  return {read:process.platform==='linux'?read:runGit,close};
}
