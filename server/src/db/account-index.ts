import {registerPartitions} from '../services/agents/codex/usage-partitions.js';
import type Database from 'better-sqlite3';
import {existsSync,mkdtempSync,readdirSync,rmSync,statfsSync,lstatSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {getEnvironmentData,setEnvironmentData} from 'node:worker_threads';

// Workers need a single transactional view of deduplication, attribution and
// scan cursors. The index has no stable filename or authority across restarts.
const key='octoally.account-index';
type Location={database:string;root:string};
// Only the main thread schedules writes. Readers attach the empty schema
// early and see the restored rows together after the worker commits.
export let accountIndexState:'loading'|'failed'|'ready'='ready';
export function setAccountIndexState(state:typeof accountIndexState){
 accountIndexState=state;
}
let release:(()=>void)|undefined;
export function accountIndex(database:string){
 const location=getEnvironmentData(key) as Location|undefined;
 return location?.database===database?location.root:undefined;
}
export function createAccountIndex(database:string){
 const parent=process.platform==='linux'&&existsSync('/dev/shm')&&statfsSync('/dev/shm').type===0x01021994?'/dev/shm':tmpdir();
 const prefix='octoally-usage-'+(process.getuid?.()??'local')+'-';
 // Clean private scratch directories left by ungraceful exits only.
 if(process.getuid)for(const name of readdirSync(parent)){
  if(!name.startsWith(prefix))continue;
  const match=/^(\d+)-[A-Za-z0-9]{6}$/.exec(name.slice(prefix.length));
  if(!match)continue;
  try{process.kill(Number(match[1]),0);}catch(error){
   if((error as NodeJS.ErrnoException).code!=='ESRCH')continue;
   const path=join(parent,name);
   const info=lstatSync(path,{throwIfNoEntry:false});
   if(info?.isDirectory()&&info.uid===process.getuid())rmSync(path,{recursive:true,force:true});
  }
 }
 const root=mkdtempSync(join(parent,prefix+process.pid+'-'));
 setEnvironmentData(key,{database,root});
 release=()=>rmSync(root,{recursive:true,force:true});
 process.once('exit',release);
 return join(root,'index');
}
export function releaseAccountIndex(){
 if(!release)return;
 accountIndexState='ready';
 process.off('exit',release);
 setEnvironmentData(key,undefined);
 release();
 release=undefined;
}
export function attachAccountIndex(db:Database.Database){
 const root=accountIndex(db.name);
 if(!root)return;
 const file=join(root,'index');
 if(!lstatSync(file).isFile())throw Error('Missing account index');
 db.prepare('ATTACH DATABASE ? AS account_ram').run(file);
 registerPartitions(db);
 if(!db.readonly)db.pragma('account_ram.synchronous=NORMAL');
}
