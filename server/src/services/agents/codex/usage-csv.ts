import {engine as codec,csvCodec} from '../usage-native.js';
import {tokenFields} from '../../conversation-usage.js';
import {copyFileSync,constants,statSync,mkdirSync,readFileSync,writeFileSync,renameSync,openSync,fsyncSync,closeSync,existsSync,unlinkSync,readdirSync} from 'node:fs';
import {join,dirname} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {config} from '../../../config.js';

export const usageCodec=codec?'rust':'js';

// Increment when persisted interpretation of native usage records changes.
export const USAGE_RULE_VERSION=8;

/** All fields are JSON encoded before CSV quoting: embedded newlines remain
 * physical single lines, so incomplete writes can never become valid rows. */
export function encodeCsv(columns:string[],rows:unknown[][]){
 if(csvCodec&&rows.length&&rows.every(row=>row.length))return columns.join(',')+'\n'+csvCodec.encodeRows(JSON.stringify(rows));
 const cell=(v:unknown)=>'"'+JSON.stringify(v??null).replaceAll('"','""')+'"';
 return columns.join(',')+'\n'+rows.map(row=>row.map(cell).join(',')+'\n').join('');
}
export function decodeCsv(text:string):unknown[][]{
 if(csvCodec){
  if(!text.endsWith('\n'))throw Error('Incomplete CSV');
  return JSON.parse(csvCodec.decodeRows(text));
 }
 const lines=text.split('\n');if(lines.pop()!=='')throw Error('Incomplete CSV');lines.shift();
 return lines.map(line=>{const fields:string[]=[];let value='',quoted=false;
  for(let i=0;i<line.length;i++){const c=line[i];if(c==='"'){if(quoted&&line[i+1]==='"'){value+='"';i++;}else quoted=!quoted;}else if(c===','&&!quoted){fields.push(value);value='';}else value+=c;}
  if(quoted)throw Error('Invalid CSV');fields.push(value);return fields.map(v=>JSON.parse(v));});
}
export function writeUsageCacheFile(path:string,text:string){
 const temp=path+'.'+randomUUID()+'.tmp';
 if(codec)return codec.writeAtomic(path,temp,text);
 let fd:number|undefined;
 try{fd=openSync(temp,'wx',0o600);writeFileSync(fd,text);fsyncSync(fd);closeSync(fd);fd=undefined;renameSync(temp,path);const directory=openSync(dirname(path),'r');try{fsyncSync(directory);}finally{closeSync(directory);}}
 finally{if(fd!==undefined)closeSync(fd);if(existsSync(temp))unlinkSync(temp);}
}
type QuotaView=ReturnType<typeof import('./quota-ledger.js').quotaSummary>;
export type UsageCsvSnapshot={meter?:QuotaView;day:string;timezone:string;current:unknown[][];history:unknown[][];quota:unknown[][];observed?:unknown[][];checkpoint?:string|null;source?:string|null};
export function usageCsvDirectory(account:string){return join(dirname(config.dbPath),'usage-csv',createHash('sha256').update(account).digest('hex'));}

type Part={detailed:boolean;usage:string;quota:string;usageStamp:string;quotaStamp:string;observed:unknown[][]};
export {stamp as usageStamp};
function stamp(path:string){
 const stat=statSync(path,{bigint:true});
 return [stat.ino,stat.size,stat.ctimeNs].join('/');
}
export function intactParts(account:string,manifest:Manifest){
 const root=usageCsvDirectory(account);
 return Object.values(manifest.dates).every(part=>stamp(join(root,part.usage))===part.usageStamp&&
   stamp(join(root,part.quota))===part.quotaStamp);
}
export type UsagePreview={snapshot:UsageCsvSnapshot;appended:unknown[][];base:string;parent?:string};
export type Manifest={
 preview?:UsagePreview;
 version:2|3;state?:string;account:string;day:string;timezone:string;source:string|null;checkpoint:string|null;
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
 if((body.version!==2&&body.version!==3)||body.account!==account||hash(JSON.stringify(body))!==digest)throw Error('Usage manifest checksum mismatch');
 for(const [date,pair] of Object.entries(body.dates as Record<string,Part>)){
  if(!datePattern.test(date))throw Error('Invalid usage date');
  for(const kind of ['usage','quota'] as const)
   if(!partPattern.test(pair[kind])||!pair[kind].startsWith(kind+'-'+date+'-'))throw Error('Invalid usage file');
 }
 return data;
}

export const statePattern=/^state-[a-f0-9]{64}\.csv$/;
export function readPart(root:string,file:string){
 if(!partPattern.test(file)&&!statePattern.test(file))throw Error('Invalid daily partition');
 if(codec)return JSON.parse(codec.readCsv(join(root,file))) as unknown[][];
 const text=readFileSync(join(root,file),'utf8');
 if(!file.endsWith(hash(text)+'.csv'))throw Error('Usage CSV checksum mismatch');
 return decodeCsv(text);
}

// CSV v3 contains the original receipt (including identities without a
// projection). Only the business fields enter the hourly and pricing views.
export const receiptColumns=['minute','event_id','seen_day','timezone','day','cwd','model','tier','provider','hour','at',...tokenFields,'metadata','legacy_key','request_key','expanded'];
function minuteProjection(data:unknown[][],manifest:Manifest,date:string,all=false){
 const rows:unknown[][]=[],fallback=new Set<string>();
 for(const row of data)if(row[0]==='summary'){
  const summary=row[1] as unknown[];
  rows.push(summary);
  fallback.add(JSON.stringify(summary.slice(2,5)));
 }
 const watermark=!all&&date===manifest.day?manifest.liveFrom:undefined;
 for(const row of data){
  const [minute,id,,,day,cwd,model,tier,provider,hour,at]=row;
  if(minute==='summary'||day==null||fallback.size&&fallback.has(JSON.stringify([cwd,model,tier])))continue;
  if(watermark!=null&&Date.parse(String(at))>=watermark)continue;
  const metadata=JSON.parse(String(row[11+tokenFields.length]));
  if(metadata._timezone&&metadata._timezone!==manifest.timezone)continue;
  const tokens=Object.fromEntries(tokenFields.map((k,i)=>[k,row[11+i]]));
  rows.push([day,minute,cwd,model,tier,tokens,1,metadata._session??null,provider,hour,at,typeof id==='string'?id:(id as {hex:string}).hex]);
 }
 return rows;
}

type Overlay=(account:string,date:string,timezone:string,start:number)=>unknown[][];
// A synchronous report pass reads the same partition for usage, pricing and
// rankings. Share the immutable projection only inside its read transaction.
// The volatile parent token names the exact append committed by the writer.
// Never promote the open-minute overlay or a failed preview into this prefix.
type ReceiptPrefix={
 file:string;bytes:number;rows:unknown[][];stamp:string;owner:object;
 pending?:{token:string;added:unknown[][]};
 visible?:{watermark:number;count:number};
 folded?:{closed:unknown[][];summary:unknown[][]};
};
const prefixes=new Map<string,ReceiptPrefix>();
const prefixBudget=16*1024*1024;
function receiptPrefix(root:string,manifest:Manifest,date:string,part:Part):ReceiptPrefix|undefined{
 if(!codec?.readCsvTail||currentProjection===undefined||manifest.version!==3||date!==manifest.day||!part.detailed)return;
 const file=part.usage,path=join(root,file);
 const identity=stamp(path);
 const bytes=Number(identity.split('/')[1]);
 if(bytes>prefixBudget)return;
 const key=JSON.stringify([root,date,manifest.source,manifest.timezone]);
 const old=prefixes.get(key);
 const promoted=old?.pending&&old.pending.token===manifest.preview?.parent&&identity===part.usageStamp;
 if(old&&(promoted||old.file===file&&old.stamp===identity)){
  const rows=promoted?old.rows.concat(old.pending!.added):old.rows;
  if(rows.length>25000)return;
  return retain({...old,rows,bytes,file,stamp:identity,pending:undefined});
 }
 const tail=old&&codec.readCsvTail(path,old.file,old.bytes);
 const data=tail!=null?JSON.parse(tail) as unknown[][]:readPart(root,file);
 if(data.some(row=>row[0]==='summary'))return;
 const added=minuteProjection(data,manifest,date,true);
 const rows=old&&tail!=null?old.rows.concat(added):added;
 if(rows.length>25000)return;
 return retain({file,bytes,rows,stamp:identity,owner:tail!=null&&old?old.owner:{},folded:tail!=null?old?.folded:undefined});
 function retain(prefix:ReceiptPrefix){
  prefixes.delete(key);
  prefixes.set(key,prefix);
  let total=0;
  for(const cached of prefixes.values())total+=cached.bytes;
  for(const [id,cached] of prefixes){
    if(total<=prefixBudget&&prefixes.size<=8)break;
    prefixes.delete(id);
    total-=cached.bytes;
  }
  return prefix;
 }
}

type Projection={digest:string;date:string;overlay?:Overlay;rows:unknown[][];prefix?:ReceiptPrefix;closed:number};
let currentProjection:Projection|null|undefined;
export function withMinuteProjection<T>(build:()=>T){
 const outer=currentProjection;
 currentProjection=null;
 try{return build();}finally{currentProjection=outer;}
}
export function readMinuteRows(account:string,date:string,manifest:Manifest,overlay?:Overlay){
 const part=manifest.dates[date];
 if(!part||manifest.account!==account)return [];
 if(currentProjection?.digest===manifest.digest&&currentProjection.date===date&&currentProjection.overlay===overlay)
  return currentProjection.rows;
 const root=usageCsvDirectory(account);
 const prefix=receiptPrefix(root,manifest,date,part);
 const watermark=manifest.liveFrom;
 // A late receipt may follow an open minute. Include it now, but replay
 // everything after the gap when the minute becomes visible.
 let gap:number|undefined;
 let rows:unknown[][];
 if(prefix){
  const sealed=prefix.visible&&watermark!=null&&prefix.visible.watermark<=watermark?prefix.visible.count:0;
  rows=prefix.rows.slice(0,sealed);
  let count=sealed;
  for(let i=sealed;i<prefix.rows.length;i++){
   const row=prefix.rows[i];
   if(watermark!=null&&Date.parse(String(row[10]))>=watermark)continue;
   if(i===count)count++;
   rows.push(row);
  }
  if(count<prefix.rows.length)gap=count;
  prefix.visible=watermark==null?undefined:{watermark,count};
 }
 else{
   const data=readPart(root,part.usage);
   rows=manifest.version===3?minuteProjection(data,manifest,date):data;
 }
 if(date===manifest.day&&manifest.preview){
  const added=minuteProjection(manifest.preview.appended,manifest,date,true);
  if(prefix)prefix.pending={token:manifest.digest,added};
  for(const row of added){
   if(watermark!=null&&Date.parse(String(row[10]))>=watermark)gap??=rows.length;
   else rows.push(row);
  }
 }
 const closed=gap??rows.length;
 if(overlay&&date===manifest.day&&manifest.liveFrom!=null&&manifest.checkpoint){
  const live=overlay(account,date,manifest.timezone,manifest.liveFrom);
  const legacy=new Set((prefix?[]:rows.filter(row=>row.length<12)).map(row=>JSON.stringify(row.slice(2,5))));
  for(const row of live)if(!legacy.size||!legacy.has(JSON.stringify(row.slice(2,5))))rows.push(row);
 }
 if(currentProjection!==undefined&&date===manifest.day&&rows.length<=25000)
  currentProjection={digest:manifest.digest,date,overlay,rows,prefix,closed};
 return rows;
}

// Only identical sealed rows can seed the next generation. A watermark
// reversal, an out-of-order insertion or a corrected file breaks the chain.
export function sealedRows(rows:unknown[][],previous?:unknown[][]){
 const end=currentProjection?.rows===rows?currentProjection.closed:0;
 const reuse=!!previous&&previous.length<=end&&previous.every((row,i)=>rows[i]===row);
 return {end,reuse};
}

// Pin the manifest to its decoded snapshot. A concurrent publication must
// never mix new prices or identities into an older report.
const sources=new WeakMap<UsageCsvSnapshot,Manifest>();
export function csvPriceWindow(snapshot:UsageCsvSnapshot,account:string,overlay:Overlay){
 const manifest=sources.get(snapshot);
 if(!manifest?.preview||manifest.account!==account||!manifest.dates[manifest.day]?.detailed)return;
 const rows=readMinuteRows(account,manifest.day,manifest,overlay);
 if(currentProjection?.rows!==rows||!currentProjection.prefix)return;
 return {owner:currentProjection.prefix.owner,rows,closed:currentProjection.closed,
   token:manifest.digest,parent:manifest.preview.parent};
}
export function csvPriceEvents(snapshot:UsageCsvSnapshot,account:string,dates:Iterable<string>,overlay:Overlay,offset=0,subscription=false){
 const manifest=sources.get(snapshot);
 if(!manifest||account!==manifest.account)return null;
 const days=[...dates];
 if(!days.every(date=>manifest.dates[date]?.detailed))return null;
 return (function*(){
  for(const date of days){
   const rows=readMinuteRows(account,date,manifest,overlay);
   for(let i=offset;i<rows.length;i++){
    if(subscription&&rows[i][8]==='native')continue;
    const [day,,cwd,model,tier,tokens,,,,hour,at]=rows[i];
    yield {day:day as string,hour:hour as string|null,cwd:cwd as string,model:model as string|null,
     tier:tier as string|null,at:at as string|null,tokens:tokens as Record<string,number|null>};
   }
  }
 })();
}

// Keep exact receipt timestamps for price thresholds and resets inside a minute.
// Existing hourly consumers see a bounded projection, never both representations.
function projectRows(rows:unknown[][],current:boolean){
 if(codec)return JSON.parse(codec.projectRows(JSON.stringify(rows),current)) as unknown[][];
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

export type ArchiveParts={
 tracked?:boolean;state:string;dates:Set<string>;dirty:Set<string>;readings:Map<string,unknown[][]>;
 appended?:(date:string,file:string)=>unknown[][]|undefined;
 receipts:(date:string)=>unknown[][];
};
type DailyExport={
 archive:ArchiveParts;
 liveFrom?:number;from:string|null;
};

// Legacy rollups can coexist with receipts for the same reporting group.
// Keep that entire group together if any bucket lacks a precise timestamp.
function fallbackRows(rows:unknown[][]){
 const key=(row:unknown[])=>JSON.stringify(row.slice(2,5));
 const legacy=new Set(rows.filter(row=>!row[1]).map(key));
 return legacy.size?rows.filter(row=>legacy.has(key(row))):[];
}
// Never append in place. Clone the committed prefix where the filesystem
// supports it, then verify the actual staged bytes before switching generations.
function appendReceipts(root:string,date:string,base:string,rows:unknown[][]){
 const temp=join(root,randomUUID()+'.tmp');
 try{
  copyFileSync(join(root,base),temp,constants.COPYFILE_EXCL|constants.COPYFILE_FICLONE);
  const prefix=readFileSync(temp);
  const digest=createHash('sha256').update(prefix);
  if(!base.endsWith(digest.copy().digest('hex')+'.csv'))throw Error('Usage CSV checksum mismatch');
  const suffix=encodeCsv(receiptColumns,rows).slice(receiptColumns.join(',').length+1);
  const name='usage-'+date+'-'+digest.update(suffix).digest('hex')+'.csv';
  const fd=openSync(temp,'a');
  try{writeFileSync(fd,suffix);fsyncSync(fd);}finally{closeSync(fd);}
  renameSync(temp,join(root,name));
  const directory=openSync(root,'r');
  try{fsyncSync(directory);}finally{closeSync(directory);}
  return name;
 }finally{if(existsSync(temp))unlinkSync(temp);}
}

export function publishUsageCsv(account:string,snapshot:UsageCsvSnapshot,projection?:string,increment?:DailyExport){
 const root=usageCsvDirectory(account);
 mkdirSync(root,{recursive:true,mode:0o700});
 let old:Manifest|null=null;
 try{old=dailyManifest(account);}catch(error){if(increment?.from)throw error;}
 const {day,timezone,source=null,checkpoint=null}=snapshot;
 const archive=increment?.archive;
 const compatible=old?.timezone===timezone&&old.source===source&&old.version===(archive?3:2);
 if(old?.version===3&&!archive)throw Error('Refusing to replace the CSV ledger with a projection');
 const dates:Record<string,Part>={};
 const usage=new Map<string,unknown[][]>(),observed=new Map<string,unknown[][]>();
 function add(map:Map<string,unknown[][]>,date:string,row:unknown[]){
  const bucket=map.get(date)??[];
  bucket.push(row);
  map.set(date,bucket);
 }
 for(const row of [...snapshot.history,...snapshot.current])add(usage,String(row[0]),row);
 for(const row of snapshot.observed??[])add(observed,String(row[0]).slice(0,10),['hour',...row,null,null]);
 const samples=new Map([[day,snapshot.quota]]);
 const keys=new Set([...usage.keys(),...observed.keys(),...samples.keys(),day]);
 if(archive)for(const date of archive.dates)keys.add(date);
 if(compatible&&increment)for(const date of Object.keys(old!.dates))keys.add(date);
 const staged:string[]=[];
 function stage(prefix:string,text:string,base:string|null=null){
  const file=codec!.stageCsv(root,randomUUID()+'.tmp',prefix,base,text);
  staged.push(file);
  return file;
 }
 function save(kind:'usage'|'quota',date:string,text:string){
  if(codec)return stage(kind+'-'+date+'-',text);
  const name=kind+'-'+date+'-'+hash(text)+'.csv',path=join(root,name);
  if(!existsSync(path)||readFileSync(path,'utf8')!==text)writeUsageCacheFile(path,text);
  return name;
 }
 for(const date of [...keys].sort()){
  if(!datePattern.test(date))throw Error('Invalid usage date');
  const prior=compatible?old?.dates[date]:undefined;
  const keep=prior&&increment?.from&&date<increment.from&&!archive?.dirty.has(date);
  const rows=usage.get(date)??[];
  const detail=!keep&&increment?fallbackRows(rows):rows;
  // With tracking enabled, quota-only ticks do not change a detailed
  // receipt partition. Legacy summary rows must still be compared.
  const unchanged=prior?.detailed&&detail.length===0&&increment?.from&&archive?.tracked&&!archive.dirty.has(date);
  const delta=prior?.detailed&&date===day&&old?.day===day&&increment?.from===day&&!detail.length
   ?archive?.appended?.(date,prior.usage):undefined;
  const file=keep||unchanged?prior.usage:delta?
    codec?stage('usage-'+date+'-',codec.encodeRows(JSON.stringify(delta)),prior!.usage)
     :appendReceipts(root,date,prior!.usage,delta):save('usage',date,archive?
    encodeCsv(receiptColumns,[...archive.receipts(date),...detail.map(row=>['summary',row,...Array(receiptColumns.length-2).fill(null)])]):
    encodeCsv(columns,detail));
  const detailed=keep?prior.detailed:archive?detail.length===0:detail.every(row=>row.length===columns.length);
  const hours=observed.get(date)??[];
  if(keep&&!samples.has(date)&&JSON.stringify(prior.observed)===JSON.stringify(hours)){
   dates[date]=prior;
   continue;
  }
  const data=[...(samples.get(date)??[]).map(row=>['sample',...row]),...hours];
  // An interval ending today can change yesterday's hour without changing
  // yesterday's readings. Carry those original endpoints across publication.
  const readings=keep?readPart(root,prior.quota).filter(row=>row[0]!=='hour'):archive?.readings.get(date);
  const quota=save('quota',date,archive?
    encodeCsv([...quotaColumns,'identity'],[...readings??[],...hours.map(r=>[...r,null])]):
    encodeCsv(quotaColumns,data));
  dates[date]={detailed,usage:file,quota,usageStamp:stamp(join(root,file)),quotaStamp:stamp(join(root,quota)),observed:hours};
 }
 let state:string|undefined;
 const stateBody=archive?.state;
 if(archive&&codec)state=stage('state-',stateBody!);
 else if(archive){
  state='state-'+hash(stateBody!)+'.csv';
  const path=join(root,state);
  if(!existsSync(path)||readFileSync(path,'utf8')!==stateBody)writeUsageCacheFile(path,stateBody!);
 }
 const body={version:archive?3:2,state,account,day,timezone,source,checkpoint,projection,dates,meter:snapshot.meter,liveFrom:increment?.liveFrom};
 const digest=hash(JSON.stringify(body));
 if(old?.digest===digest)return;
 // Only the manifest commits the generation. Never rewrite an active partition
 // in place. Keep one previous generation for interrupted scans and recovery.
 if(codec)codec.commitCsv(root,staged,randomUUID()+'.tmp',JSON.stringify({...body,digest}));
 else{
  if(old)writeUsageCacheFile(metadata(root,true),JSON.stringify(old));
  else if(existsSync(metadata(root,false)))writeUsageCacheFile(metadata(root,true),readFileSync(metadata(root,false),'utf8'));
  writeUsageCacheFile(metadata(root,false),JSON.stringify({...body,digest}));
 }
 const retained=new Set([...Object.values(dates),...Object.values(old?.dates??{})].flatMap(p=>[p.usage,p.quota]));
 for(const name of readdirSync(root))if((partPattern.test(name)&&!retained.has(name))||(statePattern.test(name)&&name!==state&&name!==old?.state)){
  try{unlinkSync(join(root,name));}catch{/* Retry after the next successful publication. */}
 }
}

function hourlyProjection(rows:unknown[][],day:string){
 const projection=currentProjection?.rows===rows?currentProjection:undefined;
 const prefix=projection?.prefix,prior=prefix?.folded;
 const closed=projection?.closed??0;
 // Backdated appends and a moving watermark can change the set of visible
 // receipts. Only reuse a fold when every included row is the same object.
 const reuse=prior&&prior.closed.length<=closed&&prior.closed.every((row,i)=>row===rows[i])?prior:undefined;
 const offset=reuse?.closed.length??0;
 for(let i=offset;i<rows.length;i++){
  const hour=rows[i][9],at=rows[i][10];
  if(typeof hour!=='string'||!hour.startsWith(day+'T')||typeof at!=='string')return projectRows(rows,true);
  const delta=Date.parse(at)-Date.parse(hour);
  if(!(delta>=0&&delta<3600000))return projectRows(rows,true);
 }
 if(!prefix)return projectRows(rows,false);
 // Restore the hour column expected by the receipt grouper. Each summary
 // retains the session, provider, tier, null mask and original request count.
 const asHours=(group:unknown[][])=>group.map(row=>[...row,row[1],null,null]);
 const summary=closed===offset&&reuse?reuse.summary:
  projectRows([...asHours(reuse?.summary??[]),...rows.slice(offset,closed)],false);
 prefix.folded={closed:rows.slice(0,closed),summary};
 return closed===rows.length?summary:projectRows([...asHours(summary),...rows.slice(closed)],false);
}

export function readDaily(manifest:Manifest,days?:ReadonlySet<string>,overlay?:Overlay,hourly=false):UsageCsvSnapshot{
 const {day,timezone,checkpoint,source,account}=manifest;
 const result:UsageCsvSnapshot={meter:manifest.meter,day,timezone,checkpoint,source,current:[],history:[],quota:[],observed:[]};
 const root=usageCsvDirectory(account);
 for(const [date,pair] of Object.entries(manifest.dates)){
  if(!days||days.has(date)){
   const raw=readMinuteRows(account,date,manifest,overlay);
   // Only the internal subscription report consumes these counters. Pricing
   // bands, resets and attribution continue to read the original receipts.
   const rows=hourly&&date===day&&manifest.version===3&&pair.detailed
     ?hourlyProjection(raw,day):projectRows(raw,date===day);
   for(const row of rows)(date===day?result.current:result.history).push(row);
  }
  if(manifest.preview)continue;
  const quota=days&&date!==day&&stamp(join(root,pair.quota))===pair.quotaStamp?pair.observed:readPart(root,pair.quota);
  for(const [kind,at,value,reset,email,identity] of quota){
   if(kind==='hour')result.observed!.push([at,value]);
   else if(kind==='sample'&&date===day&&(!source||manifest.version!==3||identity===source))result.quota.push([at,value,reset,email]);
  }
 }
 if(manifest.preview){
  result.observed=manifest.preview.snapshot.observed;
  result.quota=manifest.preview.snapshot.quota;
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

export function readUsageCsv(account:string,previous=false,days?:ReadonlySet<string>,overlay?:Overlay,hourly=false):UsageCsvSnapshot|null{
 const daily=dailyManifest(account,previous);
 if(daily)return readDaily(daily,days,overlay,hourly);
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
