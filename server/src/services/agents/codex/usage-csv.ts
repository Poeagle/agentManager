import {tokenFields} from '../../conversation-usage.js';
import {statSync,mkdirSync,readFileSync,writeFileSync,renameSync,openSync,fsyncSync,closeSync,existsSync,unlinkSync,readdirSync} from 'node:fs';
import {join,dirname} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {config} from '../../../config.js';

/** All fields are JSON encoded before CSV quoting: embedded newlines remain
 * physical single lines, so incomplete writes can never become valid rows. */
export function encodeCsv(columns:string[],rows:unknown[][]){
 const cell=(v:unknown)=>'"'+JSON.stringify(v??null).replaceAll('"','""')+'"';
 return columns.join(',')+'\n'+rows.map(row=>row.map(cell).join(',')+'\n').join('');
}
export function decodeCsv(text:string):unknown[][]{
 const lines=text.split('\n');if(lines.pop()!=='')throw Error('Incomplete CSV');lines.shift();
 return lines.map(line=>{const fields:string[]=[];let value='',quoted=false;
  for(let i=0;i<line.length;i++){const c=line[i];if(c==='"'){if(quoted&&line[i+1]==='"'){value+='"';i++;}else quoted=!quoted;}else if(c===','&&!quoted){fields.push(value);value='';}else value+=c;}
  if(quoted)throw Error('Invalid CSV');fields.push(value);return fields.map(v=>JSON.parse(v));});
}
export function writeUsageCacheFile(path:string,text:string){
 const temp=path+'.'+randomUUID()+'.tmp';let fd:number|undefined;
 try{fd=openSync(temp,'wx',0o600);writeFileSync(fd,text);fsyncSync(fd);closeSync(fd);fd=undefined;renameSync(temp,path);const directory=openSync(dirname(path),'r');try{fsyncSync(directory);}finally{closeSync(directory);}}
 finally{if(fd!==undefined)closeSync(fd);if(existsSync(temp))unlinkSync(temp);}
}
type QuotaView=ReturnType<typeof import('./quota-ledger.js').quotaSummary>;
export type UsageCsvSnapshot={meter?:QuotaView;day:string;timezone:string;current:unknown[][];history:unknown[][];quota:unknown[][];observed?:unknown[][];checkpoint?:string|null;source?:string|null};
export function usageCsvDirectory(account:string){return join(dirname(config.dbPath),'usage-csv',createHash('sha256').update(account).digest('hex'));}

type Part={detailed:boolean;usage:string;quota:string;usageStamp:string;quotaStamp:string;observed:unknown[][]};
function stamp(path:string){
 const stat=statSync(path,{bigint:true});
 return [stat.ino,stat.size,stat.ctimeNs].join('/');
}
export function intactParts(account:string,manifest:Manifest){
 const root=usageCsvDirectory(account);
 return Object.values(manifest.dates).every(part=>stamp(join(root,part.usage))===part.usageStamp&&
   stamp(join(root,part.quota))===part.quotaStamp);
}
type Manifest={
 version:2;account:string;day:string;timezone:string;source:string|null;checkpoint:string|null;
 meter?:QuotaView;liveFrom?:number;projection?:string;dates:Record<string,Part>;digest:string;
};
const hash=(value:string)=>createHash('sha256').update(value).digest('hex');
const datePattern=/^\d{4}-\d{2}-\d{2}$/;
const partPattern=/^(usage|quota)-\d{4}-\d{2}-\d{2}-[a-f0-9]{64}\.csv$/;
const columns=['day','minute','cwd','model','tier','tokens','requests','session_id','provider','hour','at','event_id'];
const quotaColumns=['kind','at','used','reset_at','email'];
const metadata=(root:string,previous:boolean)=>join(root,previous?'manifest.previous.json':'manifest.json');

export function dailyManifest(account:string,previous=false):Manifest|null{
 const path=metadata(usageCsvDirectory(account),previous);
 if(!existsSync(path))return null;
 const data=JSON.parse(readFileSync(path,'utf8'));
 if(data.version===1)return null;
 const {digest,...body}=data;
 if(body.version!==2||body.account!==account||hash(JSON.stringify(body))!==digest)throw Error('Usage manifest checksum mismatch');
 for(const [date,pair] of Object.entries(body.dates as Record<string,Part>)){
  if(!datePattern.test(date))throw Error('Invalid usage date');
  for(const kind of ['usage','quota'] as const)
   if(!partPattern.test(pair[kind])||!pair[kind].startsWith(kind+'-'+date+'-'))throw Error('Invalid usage file');
 }
 return data;
}

function readPart(root:string,file:string){
 if(!partPattern.test(file))throw Error('Invalid daily partition');
 const text=readFileSync(join(root,file),'utf8');
 if(!file.endsWith(hash(text)+'.csv'))throw Error('Usage CSV checksum mismatch');
 return decodeCsv(text);
}

type Overlay=(account:string,date:string,timezone:string,start:number)=>unknown[][];
export function readMinuteRows(account:string,date:string,manifest:Manifest,overlay?:Overlay){
 const part=manifest.dates[date];
 if(!part||manifest.account!==account)return [];
 const rows=readPart(usageCsvDirectory(account),part.usage);
 if(overlay&&date===manifest.day&&manifest.liveFrom!=null&&manifest.checkpoint){
  const live=overlay(account,date,manifest.timezone,manifest.liveFrom);
  const legacy=new Set(rows.filter(row=>row.length<12).map(row=>JSON.stringify(row.slice(2,5))));
  for(const row of live)if(!legacy.has(JSON.stringify(row.slice(2,5))))rows.push(row);
 }
 return rows;
}

// Pin the manifest to its decoded snapshot. A concurrent publication must
// never mix new prices or identities into an older report.
const sources=new WeakMap<UsageCsvSnapshot,Manifest>();
export function csvPriceEvents(snapshot:UsageCsvSnapshot,account:string,dates:Iterable<string>,overlay:Overlay){
 const manifest=sources.get(snapshot);
 if(!manifest||account!==manifest.account)return null;
 const days=[...dates];
 if(!days.every(date=>manifest.dates[date]?.detailed))return null;
 return (function*(){
  for(const date of days){
   for(const row of readMinuteRows(account,date,manifest,overlay)){
    const [day,,cwd,model,tier,tokens,,,,hour,at]=row;
    yield {day:day as string,hour:hour as string|null,cwd:cwd as string,model:model as string|null,
     tier:tier as string|null,at:at as string|null,tokens:tokens as Record<string,number|null>};
   }
  }
 })();
}

// Keep exact receipt timestamps for price thresholds and resets inside a minute.
// Existing hourly consumers see a bounded projection, never both representations.
function projectRows(rows:unknown[][],current:boolean){
 const groups=new Map<string,unknown[]>();
 for(const row of rows){
  if(row.length<12)continue;
  const [day,,cwd,model,tier,raw,requests,session,provider,hour,at]=row;
  const tokens=raw as Record<string,number|null>,bucket=current?at:hour;
  const key=JSON.stringify([bucket,cwd,model,tier,session,provider,tokenFields.map(k=>tokens[k]!=null)]);
  const entry=groups.get(key);
  if(!entry)groups.set(key,[day,bucket,cwd,model,tier,{...tokens},requests,session,provider]);
  else{
   entry[6]=Number(entry[6])+Number(requests);
   const sum=entry[5] as Record<string,number|null>;
   for(const k of tokenFields)sum[k]=sum[k]==null||tokens[k]==null?null:sum[k]!+tokens[k]!;
  }
 }
 return [...groups.values(),...rows.filter(row=>row.length<12)];
}

type DailyExport={
 liveFrom?:number;from:string|null;
 details:(date:string,summary:unknown[][])=>unknown[][];
 samples:Map<string,unknown[][]>;
};
export function publishUsageCsv(account:string,snapshot:UsageCsvSnapshot,projection?:string,increment?:DailyExport){
 const root=usageCsvDirectory(account);
 mkdirSync(root,{recursive:true,mode:0o700});
 let old:Manifest|null=null;
 try{old=dailyManifest(account);}catch(error){if(increment?.from)throw error;}
 const {day,timezone,source=null,checkpoint=null}=snapshot;
 const compatible=old?.timezone===timezone&&old.source===source;
 const dates:Record<string,Part>={};
 const usage=new Map<string,unknown[][]>(),observed=new Map<string,unknown[][]>();
 function add(map:Map<string,unknown[][]>,date:string,row:unknown[]){
  const bucket=map.get(date)??[];
  bucket.push(row);
  map.set(date,bucket);
 }
 for(const row of [...snapshot.history,...snapshot.current])add(usage,String(row[0]),row);
 for(const row of snapshot.observed??[])add(observed,String(row[0]).slice(0,10),['hour',...row,null,null]);
 const samples=increment?.samples??new Map([[day,snapshot.quota]]);
 const keys=new Set([...usage.keys(),...observed.keys(),...samples.keys(),day]);
 if(compatible&&increment)for(const date of Object.keys(old!.dates))keys.add(date);
 function save(kind:'usage'|'quota',date:string,text:string){
  const name=kind+'-'+date+'-'+hash(text)+'.csv',path=join(root,name);
  if(!existsSync(path)||readFileSync(path,'utf8')!==text)writeUsageCacheFile(path,text);
  return name;
 }
 for(const date of [...keys].sort()){
  if(!datePattern.test(date))throw Error('Invalid usage date');
  const prior=compatible?old?.dates[date]:undefined;
  const keep=prior&&increment?.from&&date<increment.from;
  const rows=usage.get(date)??[];
  const detail=!keep&&increment?increment.details(date,rows):rows;
  const file=keep?prior.usage:save('usage',date,encodeCsv(columns,detail));
  const detailed=keep?prior.detailed:detail.every(row=>row.length===columns.length);
  const hours=observed.get(date)??[];
  if(keep&&!samples.has(date)&&JSON.stringify(prior.observed)===JSON.stringify(hours)){
   dates[date]=prior;
   continue;
  }
  const readings=new Map<string,unknown[]>();
  if(prior&&increment){
   let saved:unknown[][];
   try{saved=readPart(root,prior.quota);}catch{
    const backup=dailyManifest(account,true);
    const fallback=backup?.source===source&&backup.timezone===timezone?backup.dates[date]:null;
    saved=fallback&&fallback.quota!==prior.quota?readPart(root,fallback.quota):[];
   }
   for(const [kind,...row] of saved)if(kind==='sample')readings.set(String(row[0]),row);
  }
  for(const row of samples.get(date)??[])readings.set(String(row[0]),row);
  const data=[...[...readings.keys()].sort().map(k=>['sample',...readings.get(k)!]),...hours];
  const quota=save('quota',date,encodeCsv(quotaColumns,data));
  dates[date]={detailed,usage:file,quota,usageStamp:stamp(join(root,file)),quotaStamp:stamp(join(root,quota)),observed:hours};
 }
 const body={version:2,account,day,timezone,source,checkpoint,projection,dates,meter:snapshot.meter,liveFrom:increment?.liveFrom};
 const digest=hash(JSON.stringify(body));
 if(old?.digest===digest)return;
 // Only the manifest commits the generation. Never rewrite an active partition
 // in place. Keep one previous generation for interrupted scans and recovery.
 if(old)writeUsageCacheFile(metadata(root,true),JSON.stringify(old));
 else if(existsSync(metadata(root,false)))writeUsageCacheFile(metadata(root,true),readFileSync(metadata(root,false),'utf8'));
 writeUsageCacheFile(metadata(root,false),JSON.stringify({...body,digest}));
 const retained=new Set([...Object.values(dates),...Object.values(old?.dates??{})].flatMap(p=>[p.usage,p.quota]));
 for(const name of readdirSync(root))if(partPattern.test(name)&&!retained.has(name)){
  try{unlinkSync(join(root,name));}catch{/* Retry after the next successful publication. */}
 }
}

function readDaily(manifest:Manifest,days?:ReadonlySet<string>,overlay?:Overlay):UsageCsvSnapshot{
 const {day,timezone,checkpoint,source,account}=manifest;
 const result:UsageCsvSnapshot={meter:manifest.meter,day,timezone,checkpoint,source,current:[],history:[],quota:[],observed:[]};
 const root=usageCsvDirectory(account);
 for(const [date,pair] of Object.entries(manifest.dates)){
  if(!days||days.has(date)){
   const rows=projectRows(readMinuteRows(account,date,manifest,overlay),date===day);
   for(const row of rows)(date===day?result.current:result.history).push(row);
  }
  const quota=days&&date!==day&&stamp(join(root,pair.quota))===pair.quotaStamp?pair.observed:readPart(root,pair.quota);
  for(const [kind,at,value,reset,email] of quota){
   if(kind==='hour')result.observed!.push([at,value]);
   else if(date===day)result.quota.push([at,value,reset,email]);
  }
 }
 sources.set(result,manifest);
 return result;
}
function verifiedFiles(account:string,previous=false){
 const root=usageCsvDirectory(account),path=join(root,previous?'manifest.previous.json':'manifest.json');if(!existsSync(path))return null;
 const manifest=JSON.parse(readFileSync(path,'utf8'));if(manifest.version!==1||manifest.account!==account)throw Error('Invalid usage manifest');
 const contents:Record<string,string>={};
 for(const kind of ['current','history','quota','observed']){const file=manifest.files[kind];if(typeof file!=='string'||!/^(current|hourly|quota|observed)-[a-f0-9]{64}\.csv$/.test(file))throw Error('Invalid usage file');contents[kind]=readFileSync(join(root,file),'utf8');}
 const digest=createHash('sha256').update(manifest.day).update(manifest.timezone).update(manifest.checkpoint??'').update(manifest.source??'').update(JSON.stringify(contents)).digest('hex');if(digest!==manifest.digest)throw Error('Usage CSV checksum mismatch');
 return {contents,manifest};
}

export function readUsageCsv(account:string,previous=false,days?:ReadonlySet<string>,overlay?:Overlay):UsageCsvSnapshot|null{
 const daily=dailyManifest(account,previous);
 if(daily)return readDaily(daily,days,overlay);
 const generation=verifiedFiles(account,previous);
 if(!generation)return null;
 const {contents,manifest}=generation;
 // Validate the full generation before selecting physical rows. The first
 // field is always a JSON-encoded, CSV-quoted YYYY-MM-DD date.
 function selected(text:string){
  if(!days)return decodeCsv(text);
  if(!days.size)return [];
  const lines=text.split('\n');
  return decodeCsv(lines.filter((line,i)=>!i||!line||days.has(line.slice(3,13))).join('\n'));
 }
 return {day:manifest.day,timezone:manifest.timezone,checkpoint:manifest.checkpoint??null,source:manifest.source??null,current:selected(contents.current),history:selected(contents.history),quota:decodeCsv(contents.quota),observed:decodeCsv(contents.observed)};
}
export function csvUsageBreakdown(account:string,checkpoint?:string|null,timezone?:string,snapshot?:UsageCsvSnapshot|null):Array<Record<string,any>>|null{
 if(snapshot===undefined)try{snapshot=readUsageCsv(account);}catch{return null;}if(!snapshot||checkpoint!==undefined&&snapshot.checkpoint!==checkpoint||timezone!==undefined&&snapshot.timezone!==timezone)return null;
 return [...snapshot.history,...snapshot.current].map(([day,,cwd,model,tier,tokens,requests])=>({day:day as string,cwd:cwd as string,model:model as string|null,tier:tier as string|null,requests:requests as number,...tokens as Record<string,number|null>}));
}
export function csvHourlyEvents(account:string,checkpoint?:string|null,timezone?:string,snapshot?:UsageCsvSnapshot|null){
 if(snapshot===undefined)try{snapshot=readUsageCsv(account);}catch{return null;}if(!snapshot||checkpoint!==undefined&&snapshot.checkpoint!==checkpoint||timezone!==undefined&&snapshot.timezone!==timezone)return null;
 const formatter=new Intl.DateTimeFormat('en-CA',{timeZone:snapshot.timezone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',hourCycle:'h23',timeZoneName:'longOffset'});
 return [...snapshot.history,...snapshot.current].map(([day,at,cwd,model,tier,tokens,requests],i)=>{let hour:string|null=null;if(typeof at==='string'){const p=Object.fromEntries(formatter.formatToParts(new Date(at)).map(p=>[p.type,p.value]));hour=`${p.year}-${p.month}-${p.day}T${p.hour}:00:00${p.timeZoneName==='GMT'?'+00:00':p.timeZoneName.replace('GMT','')}`;}return {event_key:`csv:${i}`,day:day as string,hour,cwd:cwd as string,model:model as string|null,tier:tier as string|null,provider:null,tokens:JSON.stringify({...tokens as object,requests,_timezone:snapshot.timezone})};});
}
