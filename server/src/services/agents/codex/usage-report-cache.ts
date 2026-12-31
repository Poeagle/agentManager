import {deflateRawSync,inflateRawSync} from 'node:zlib';
import {engine} from '../usage-native.js';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { USAGE_RULE_VERSION, writeUsageCacheFile, dailyManifest } from './usage-csv.js';
import type { ReportResult, ReportTarget } from './usage-reports.js';

export const usageReportCacheLimit = 128 * 1024 * 1024;
type Report = Omit<ReportResult, 'bytes'>;
// Read the two formats accepted before the ranking upgrade until v14 replaces them.
const plainTrees = `octoally-usage-report-12:${USAGE_RULE_VERSION}\n`;
const threeLevels = `octoally-usage-report-13:${USAGE_RULE_VERSION}\n`;
const format = `octoally-usage-report-14:${USAGE_RULE_VERSION}\n`;
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
// The first two levels already include every model at the original precision.
// Keep only the two orders whose first two levels match the current contract.
function upgradeRankings(report:Report){
  const hierarchy=report.hierarchy;
  function trim(orders:NonNullable<Report['hierarchy']>['cycle']){
    for(const [key,view] of Object.entries(orders)){
      if(key==='flat')continue;
      if(key!=='projectuser'&&key!=='userproject'){
        delete orders[key];
        continue;
      }
      for(const rows of [view.rows,...(view.quota_segments??[]).map(segment=>segment.rows)]){
        for(const row of rows??[])for(const child of row.children??[])delete child.children;
      }
      if(view.version)view.version=digest(format+view.version).slice(0,24);
    }
  }
  if(hierarchy){
    trim(hierarchy.cycle);
    for(const item of Object.values(hierarchy.dates)){
      trim(item.orders);
      for(const fact of item.cycleFacts)if('model' in fact)delete fact.model;
    }
  }
  for(const unit of ['day','hour'] as const){
    const ranks=report.rankings?.[unit];
    if(ranks)report.rankings![unit]=ranks.filter(row=>row.kind==='project');
    for(const bucket of report.rankBuckets?.[unit]??[])bucket.rows=bucket.rows.filter(row=>row.kind==='project');
  }
}
const filename = (key: string) => `${digest(key)}.report`;

// Each ranking tree is immutable. Reuse only the encoded bytes of the
// identical object. A snapshot remains self-contained across restarts.
const encoded=new WeakMap<object,{block:string;extra:number}>();
// Measure the expanded report against the same budget used on restore.
// Compression and construction of the restart body can wait until delivery.
const sizes=new WeakMap<object,number>();
export function immutableBytes(value:object){
  let bytes=sizes.get(value);
  if(bytes===undefined){
    bytes=Buffer.byteLength(JSON.stringify(value));
    sizes.set(value,bytes);
  }
  return bytes;
}
export function reportBytes(report:Report){
  const hierarchy=report.hierarchy;
  if(!hierarchy)return Buffer.byteLength(JSON.stringify(report));
  let extra=0;
  const dates=Object.fromEntries(Object.entries(hierarchy.dates).map(([date,item])=>{
    extra+=immutableBytes(item.orders)-2;
    if(item.hours)extra+=immutableBytes(item.hours)-2;
    return [date,{...item,orders:{},hours:item.hours?[]:item.hours}];
  }));
  // Expanded rows and native calendar objects have already been finalized
  // by the quota pass. Charge each immutable element and the separators
  // instead of serializing the entire history again on a minute tick.
  const small={...report,hierarchy:{...hierarchy,dates},
    packed:report.packed&&{...report.packed},
    periods:report.periods&&{...report.periods},rankBuckets:report.rankBuckets&&{...report.rankBuckets}};
  const contents=(rows:object[])=>rows.reduce((sum,row)=>sum+immutableBytes(row),Math.max(0,rows.length-1));
  for(const unit of ['day','hour'] as const){
    extra+=contents(report[unit].rows);
    small[unit]={...report[unit],rows:[]};
    const periods=small.periods?.[unit];
    if(periods){extra+=contents(periods);small.periods![unit]=[];}
    const buckets=small.rankBuckets?.[unit];
    if(buckets){extra+=contents(buckets);small.rankBuckets![unit]=[];}
    // Blocks are base64 strings. Account for JSON quotes and delimiters
    // without serializing the already compressed historical pages again.
    const packed=small.packed?.[unit];
    if(packed){
      for(const block of packed.blocks)extra+=block.length+2;
      extra+=Math.max(0,packed.blocks.length-1);
      small.packed![unit]={...packed,blocks:[]};
    }
  }
  return Buffer.byteLength(JSON.stringify(small))+extra;
}
export function serializeReport(report:Report){
  let extra=0;
  const hierarchy=report.hierarchy;
  if(!hierarchy){
    const body=JSON.stringify(report);
    return {body,bytes:Buffer.byteLength(body)};
  }
  const dates=Object.fromEntries(Object.entries(hierarchy.dates).map(([date,item])=>{
    let cached=encoded.get(item.orders);
    if(!cached){
      // Both structures belong to the same immutable daily generation.
      const raw=JSON.stringify(item.hours?{...item.orders,hours:item.hours}:item.orders);
      const block=engine?.packBlock(raw)??deflateRawSync(raw,{level:1}).toString('base64');
      cached={block,extra:Buffer.byteLength(raw)-block.length-2};
      encoded.set(item.orders,cached);
    }
    extra+=cached.extra;
    return [date,{...item,orders:cached.block,hours:item.hours?undefined:item.hours}];
  }));
  const body=JSON.stringify({...report,hierarchy:{...hierarchy,dates}});
  return {body,bytes:Buffer.byteLength(body)+extra};
}

export type ReportRules={zone:string;inputs:unknown[]};
export function reportDigest(manifest:string,rules:ReportRules){
  return digest(JSON.stringify([manifest,...rules.inputs]));
}
export function restoreContext(account:string,rules:ReportRules,previous=false){
  try{
    const manifest=dailyManifest(account,previous);
    if(!manifest||manifest.timezone!==rules.zone)return;
    return {
      digest:reportDigest(manifest.digest,rules),
      checkpoint:manifest.checkpoint,source:manifest.source,day:manifest.day,
    };
  }catch{return undefined;}
}

/** This cache is rebuilt from usage records and is read and written only by
 * the report worker. The key binds it to the same environment and usage source. */
export function openUsageReportCache(database: string, targets: ReportTarget[]) {
  // Only derived aggregates survive disposal of the shared receipt index.
  const root=join(dirname(database),'usage-csv','reports');
  mkdirSync(root, {mode:0o700, recursive:true});
  if(!lstatSync(root).isDirectory())throw Error('Invalid report directory');
  const retained = new Set(targets.filter(target=>!target.group).map(target => filename(target.key)));
  const sizes = new Map<string, number>();
  let total = 0;
  for (const file of readdirSync(root)) {
    if (!/^[a-f0-9]{64}\.report(?:\.[a-f0-9-]{36}\.tmp)?$/.test(file)) continue;
    try {
      const path = join(root, file);
      const info = lstatSync(path);
      if (!info.isFile()) continue;
      if (retained.has(file)) {
        sizes.set(file, info.size);
        total += info.size;
      } else unlinkSync(path);
    } catch { /* Report generation still works without the cache. */ }
  }

  return {
    read(key: string): ReportResult | undefined {
      const file = filename(key);
      const size = sizes.get(file);
      if (!size || size > usageReportCacheLimit) return;
      try {
        const text = engine?.readSnapshot(join(root,file))??readFileSync(join(root, file), 'utf8');
        const plain=text.startsWith(plainTrees);
        const upgrade=plain||text.startsWith(threeLevels);
        if(!upgrade&&!text.startsWith(format))return;
        const separator = format.length + 64;
        const body = text.slice(separator + 1);
        if (text[separator] !== '\n' || digest(body) !== text.slice(format.length, separator)) return;
        const report = JSON.parse(body) as Report;
        if (report.key !== key || !Array.isArray(report.day?.rows) || !Array.isArray(report.hour?.rows)
          || !Number.isFinite(Date.parse(report.generatedAt))) return;
        let bytes=Buffer.byteLength(body);
        if(!plain)for(const item of Object.values(report.hierarchy?.dates??{})){
          const block:unknown=item.orders;
          if(typeof block!=='string')return;
          const limit=usageReportCacheLimit-bytes+block.length+2;
          if(limit<=0)return;
          const raw=inflateRawSync(Buffer.from(block,'base64'),{maxOutputLength:limit});
          const extra=raw.length-block.length-2;
          const {hours,...orders}=JSON.parse(raw.toString());
          if(hours)item.hours=hours;
          item.orders=orders;
          if(!upgrade)encoded.set(item.orders,{block,extra});
          bytes+=extra;
        }
        if(upgrade){
          upgradeRankings(report);
          bytes=reportBytes(report);
        }
        return {...report,bytes};
      } catch { return undefined; }
    },
    write(key: string, body: string, bytes: number): void {
      const file = filename(key);
      const size = format.length + 65 + bytes;
      const nextTotal = total - (sizes.get(file) ?? 0) + size;
      if (nextTotal > usageReportCacheLimit) return;
      const text=format + digest(body) + '\n' + body;
      if(engine){
        const actual=engine.writeSnapshot(join(root,file),join(root,file+'.'+randomUUID()+'.tmp'),text,usageReportCacheLimit-total+(sizes.get(file)??0));
        total+=actual-(sizes.get(file)??0);
        sizes.set(file,actual);
        return;
      }
      writeUsageCacheFile(join(root,file),text);
      sizes.set(file, size);
      total = nextTotal;
    },
  };
}
