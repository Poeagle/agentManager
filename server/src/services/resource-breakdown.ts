import {execFile} from 'child_process';
import {lstat,opendir,readFile,realpath,stat} from 'fs/promises';
import {join,relative,isAbsolute} from 'path';
import {cpus} from 'os';
import {promisify} from 'util';
import {serverResourceSampler} from './server-resources.js';

const exec=promisify(execFile);
const MAX_PROCESSES=5000, MAX_ROWS=100;
export type ResourceKind='cpu'|'memory'|'disk';
export interface ProcessRow {pid:number;user:string;program:string;cpu_percent:number|null;memory_bytes:number}
export interface DirectoryRow {path:string;bytes:number}
const clean=(value:string)=>value.replace(/[\x00-\x1f\x7f]/g,' ').slice(0,512);

/** ps only returns executable names, never command arguments or environment variables. */
export function parseProcessList(text:string):ProcessRow[] {
 return text.split('\n').flatMap(line=>{
  const match=/^\s*(\d+)\s+(\S+)\s+(\d+)\s+([\d.]+)\s+(.+?)\s*$/.exec(line);
  if(!match)return [];
  const pid=Number(match[1]),rss=Number(match[3]),cpu=Number(match[4]);
  if(!Number.isSafeInteger(pid)||!Number.isFinite(rss)||!Number.isFinite(cpu))return [];
  return [{pid,user:clean(match[2]),memory_bytes:rss*1024,cpu_percent:cpu,program:clean(match[5])}];
 });
}
export function parseProcessTicks(text:string):{ticks:number;start:string}|null {
 const close=text.lastIndexOf(')');if(close<0)return null;
 const parts=text.slice(close+1).trim().split(/\s+/),ticks=Number(parts[11])+Number(parts[12]);
 return parts.length>19&&Number.isFinite(ticks)&&/^\d+$/.test(parts[19])?{ticks,start:parts[19]}:null;
}
async function tickSnapshot(rows:ProcessRow[]):Promise<Map<number,{ticks:number;start:string;at:number}>> {
 const values=new Map<number,{ticks:number;start:string;at:number}>();
 for(let start=0;start<rows.length;start+=64)await Promise.all(rows.slice(start,start+64).map(async row=>{
  try{const value=parseProcessTicks(await readFile(`/proc/${row.pid}/stat`,'utf8'));if(value)values.set(row.pid,{...value,at:performance.now()});}catch{/* process exited or is inaccessible */}
 }));
 return values;
}
async function collectProcesses() {
 const {stdout}=await exec('ps',['-eo','pid=,user=,rss=,pcpu=,comm='],{encoding:'utf8',timeout:4000,maxBuffer:2*1024*1024,env:{...process.env,LC_ALL:'C'}});
 const parsed=parseProcessList(stdout),partial=parsed.length>MAX_PROCESSES,rows=parsed.slice(0,MAX_PROCESSES);
 let cpu_method:'sampled'|'ps_average'='ps_average';
 if(process.platform==='linux') {
  const tickResult=await exec('getconf',['CLK_TCK'],{encoding:'utf8',timeout:1000}).catch(()=>null);
  const tickRate=Number(tickResult?.stdout.trim());
  if(Number.isFinite(tickRate)&&tickRate>0){
   const before=await tickSnapshot(rows);await new Promise(resolve=>setTimeout(resolve,400));const after=await tickSnapshot(rows),maxCpu=cpus().length*100;
   for(const row of rows){const a=before.get(row.pid),b=after.get(row.pid);const seconds=a&&b?Math.max(.001,(b.at-a.at)/1000):0;row.cpu_percent=a&&b&&a.start===b.start&&b.ticks>=a.ticks?Math.min(maxCpu,(b.ticks-a.ticks)/tickRate/seconds*100):null;}
   cpu_method='sampled';
  }
 }
 return {rows,partial,cpu_method,sampled_at:new Date().toISOString()};
}
export function processReader(collect=collectProcesses){
 let pending:ReturnType<typeof collect>|undefined;
 let sample:{until:number;data:Awaited<ReturnType<typeof collect>>}|undefined;
 return async(kind:'cpu'|'memory',force=false)=>{
  if(!pending&&(force||!sample||sample.until<=Date.now())){
   sample=undefined;
   pending=collect().then(data=>{
    sample={until:Date.now()+5000,data};
    return data;
   }).finally(()=>{pending=undefined;});
  }
  const result=pending?await pending:sample!.data;
  const rows=[...result.rows].sort((a,b)=>kind==='cpu'?(b.cpu_percent??-1)-(a.cpu_percent??-1):b.memory_bytes-a.memory_bytes).slice(0,MAX_ROWS);
  return {...result,rows};
 };
}
export const readProcessBreakdown=processReader();
export function parseDirectoryUsage(text:string,mount:string):DirectoryRow[] {
 return text.split('\n').flatMap(line=>{const match=/^\s*(\d+)\s+(.+)$/.exec(line);if(!match||match[2]===mount)return [];
  const kb=Number(match[1]);return Number.isSafeInteger(kb)&&kb>=0?[{path:clean(match[2]),bytes:kb*1024}]:[];
 }).sort((a,b)=>b.bytes-a.bytes).slice(0,MAX_ROWS);
}
interface DirectorySample {
 rows:DirectoryRow[]; partial:boolean; mount:string; path:string; sampled_at:string; scanning?:boolean; cached?:boolean;
}
interface DirectoryScan {
 path:string; rows:DirectoryRow[]; controller:AbortController; progressive:boolean; done:Promise<DirectorySample|null>;
}
let diskInFlight:DirectoryScan|null=null;
const diskCache=new Map<string,{until:number;data:DirectorySample}>();

// Split small directory lists so one slow subtree cannot block every other result.
// For high fan-out, keep one bounded du invocation instead of spawning per entry.
async function scanDirectories(scan:Omit<DirectoryScan,'done'>,dev:number) {
 const {path,rows,progressive,controller:{signal}}=scan;
 let partial=false;
 async function measure(target:string,summary:boolean){
  if(signal.aborted)return;
  const args=summary?['-x','-k','-s',target]:['-x','-k','-d','1',target];
  let output='';
  // Wait for the process to close even after cancellation before freeing its slot.
  const task=exec('du',args,{encoding:'utf8',maxBuffer:2*1024*1024,env:{...process.env,LC_ALL:'C'}});
  const cancel=()=>task.child.kill('SIGKILL');
  signal.addEventListener('abort',cancel,{once:true});
  try{
   const result=await task;
   output=result.stdout;
   if(result.stderr.trim())partial=true;
  }catch(error){
   partial=true;
   output=(error as {stdout?:string}).stdout||'';
   if(!output&&!progressive)throw error;
  }finally{signal.removeEventListener('abort',cancel);}
  const parsed=parseDirectoryUsage(output,path);
  if(summary&&(!parsed.length||parsed[0].path!==target)){partial=true;return;}
  rows.push(...parsed);
 }
 const children:string[]=[];
 let entries=0,split=progressive;
 if(split){
  for await(const entry of await opendir(path)){
   if(signal.aborted)return true;
   if(++entries>4096||children.length>MAX_ROWS){split=false;break;}
   if(entry.isDirectory())children.push(join(path,entry.name));
  }
 }
 if(!split||children.length>MAX_ROWS)await measure(path,false);
 else {
  async function worker(){
   while(!signal.aborted&&children.length){
    const child=children.pop()!;
    try{
     const info=await lstat(child);
     if(info.dev!==dev||!info.isDirectory())continue;
     if(clean(child)!==child){partial=true;continue;}
     await measure(child,true);
    }catch{partial=true;}
   }
  }
  await Promise.all([worker(),worker()]);
 }
 return partial||signal.aborted;
}

export async function stopDirectoryScan(){
 const scan=diskInFlight;
 scan?.controller.abort();
 await scan?.done;
}

export async function readDirectoryBreakdown(requestedPath?:string,force=false,progressive=false):Promise<DirectorySample> {
 const sample=await serverResourceSampler.read(),mount=sample.disk?.mount;if(!mount||!mount.startsWith('/'))throw Error('Cannot determine the server disk mount');
 const root=await realpath(mount),path=await realpath(requestedPath||root),inside=relative(root,path);
 if(isAbsolute(inside)||inside==='..'||inside.startsWith('../'))throw Error('Directory is outside the server disk');
 const [rootInfo,info]=await Promise.all([stat(root),stat(path)]);if(!info.isDirectory()||rootInfo.dev!==info.dev)throw Error('Directory is outside the server disk');
 const key=JSON.stringify([root,path]),cached=diskCache.get(key);
 if(diskInFlight?.path!==path&&!force&&cached&&cached.until>Date.now())return {...cached.data,cached:true};
 if(diskInFlight&&diskInFlight.path!==path)throw Error('Another directory scan is running; try again shortly');
 const snapshot=(rows:DirectoryRow[],partial:boolean):DirectorySample=>({
  rows:[...rows].sort((a,b)=>b.bytes-a.bytes).slice(0,MAX_ROWS),partial,mount:root,path,sampled_at:new Date().toISOString(),
 });
 if(!diskInFlight){
  const controller=new AbortController(),rows:DirectoryRow[]=[];
  const timer=setTimeout(()=>controller.abort(),progressive?60000:8000);
  const scan={path,rows,controller,progressive};
  const done=scanDirectories(scan,info.dev).catch(()=>progressive?true:null).then(partial=>{
   if(partial===null)return null;
   const data=snapshot(rows,partial);
   diskCache.delete(key);diskCache.set(key,{data,until:Date.now()+60000});
   if(diskCache.size>32)diskCache.delete(diskCache.keys().next().value!);
   return data;
  }).finally(()=>{clearTimeout(timer);diskInFlight=null;});
  diskInFlight={...scan,done};
 }
 if(progressive)return {...snapshot(diskInFlight.rows,true),scanning:true};
 // A blocking reader joining a background scan still has the original eight-second budget.
 const scan=diskInFlight;
 let timer:ReturnType<typeof setTimeout>|undefined;
 try{
  const result=scan.progressive?await Promise.race([scan.done,new Promise<null>(resolve=>{timer=setTimeout(()=>resolve(null),8000);})]):await scan.done;
  if(result)return result;
  if(scan.rows.length)return snapshot(scan.rows,true);
  throw Error('Directory scan did not finish; access may be restricted or the scan timed out');
 }finally{clearTimeout(timer);}
}
