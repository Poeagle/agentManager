import { runGit } from './git-config.js';

export type GitRead = { id:number; cwd:string; args:string[] };
export type GitResult = { id:number; stdout:string } | { id:number; error:string; stderr?:string };

// Private IPC only. Never accept an executable, shell command or environment.
process.on('message', async ({id,cwd,args}:GitRead) => {
  let result:GitResult;
  try {
    const stdout = await runGit(cwd,args,15_000);
    result = {id,stdout};
  } catch (error) {
    const failure=error as Error & {stderr?:string};
    result = {id,error:failure.message,stderr:failure.stderr};
  }
  if (process.connected) process.send?.(result);
});
