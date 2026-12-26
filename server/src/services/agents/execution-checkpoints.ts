import {createHash} from 'node:crypto';
import {stat,type Stats} from 'node:fs';
import {getDb} from '../../db/index.js';
import type {AgentRuntime} from './types.js';

// Reopening a database must discard all in-memory observations. Standalone
// file readers have no application database and never persist checkpoints.
export function scopedExecutionIndex<T>(create:(db?:ReturnType<typeof getDb>)=>T) {
  const standalone=create();
  const indexes=new WeakMap<ReturnType<typeof getDb>,T>();
  return () => {
    let db;
    try{db=getDb();}catch{return standalone;}
    let index=indexes.get(db);
    if(!index)indexes.set(db,index=create(db));
    return index;
  };
}

type Checkpoint = Pick<AgentRuntime,'state'> & {
  last:string|null;
  turn?:string|null;
  ended?:string|null;
};
export const settledExecution = (state:AgentRuntime['state']) =>
  state==='idle'||state==='ready'||state==='interrupted'||state==='failed';

export function fileMetadata(path:string) {
  return new Promise<Stats|undefined>(resolve=>stat(path,(error,info)=>resolve(error?undefined:info)));
}

// A checkpoint cannot locate or authorize a file. Resolve the current binding
// first. Never restore active processes, message bodies or pending questions.
function key(agent:string,native:string,path:string) {
  return createHash('sha256').update(JSON.stringify([agent,native,path])).digest('hex');
}
function fingerprint(stats:Stats) {
  return JSON.stringify([stats.dev,stats.ino,stats.size,stats.mtimeMs,stats.ctimeMs,stats.birthtimeMs]);
}
export function executionCheckpoint(agent:string,native:string,path:string,stats:Stats) {
  try {
    const row=getDb().prepare('SELECT state,last,turn,ended FROM execution_checkpoints WHERE file_key=? AND fingerprint=?')
      .get(key(agent,native,path),fingerprint(stats)) as Checkpoint|undefined;
    if(row && settledExecution(row.state))return row;
  } catch { /* File-only readers can always replay the native file. */ }
}
export function saveExecutionCheckpoint(agent:string,native:string,path:string,stats:Stats,value:Checkpoint) {
  if(!settledExecution(value.state)||(value.turn?.length??0)>512)return;
  try {
    getDb().prepare(`INSERT OR REPLACE INTO execution_checkpoints(file_key,fingerprint,state,last,turn,ended)
      VALUES(?,?,?,?,?,?)`).run(key(agent,native,path),fingerprint(stats),value.state,value.last,
        value.turn??null,value.ended??null);
  } catch { /* Optional for read-only workers and unavailable databases. */ }
}
