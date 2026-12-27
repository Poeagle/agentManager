import {parentPort} from 'node:worker_threads';
import {inflateRawSync} from 'node:zlib';
import type {UsageRank} from '../shared/account-metrics.js';
import type {UsageReport} from './agents/codex/usage-reports.js';
import {accumulateRanks,type ProjectUsage,type RankRange} from './agents/codex/usage-blocks.js';

type Row=UsageReport['rows'][number];
export type BlockQuery=
  | {kind:'page';blocks:string[];offset:number;count:number}
  | {kind:'rank';blocks:string[];rows:ProjectUsage[];unit:'day'|'hour';range:RankRange};
export type BlockReply={kind:'page';json:string}|{kind:'rank';rows:UsageRank[]}|{overflow:true};

function unpack(block:string) {
  const data=inflateRawSync(Buffer.from(block,'base64'),{maxOutputLength:16*1024*1024});
  return data.toString();
}

function decode(block:string):Row[] {
  const rows=JSON.parse(unpack(block));
  if(!Array.isArray(rows))throw Error('Invalid usage block');
  return rows;
}

function read(query:BlockQuery):BlockReply {
  if(query.kind==='page'){
    const parts:string[]=[];
    let remaining=query.count;
    for(const [index,block] of query.blocks.entries()){
      const start=index?0:query.offset;
      const raw=unpack(block);
      const page=JSON.parse(raw);
      if(!Array.isArray(page))throw Error('Invalid usage page');
      const length=Math.min(remaining,page.length-start);
      if(length<=0)throw Error('Invalid usage offset');
      // The producer serializes each block as a compact JSON array. Validate
      // the complete frame before joining, including restored disk snapshots.
      parts.push(!start&&length===page.length&&raw.startsWith('[')&&raw.endsWith(']')
        ?raw.slice(1,-1):JSON.stringify(page.slice(start,start+length)).slice(1,-1));
      remaining-=length;
    }
    if(remaining)throw Error('Incomplete usage page');
    return {kind:'page',json:'['+parts.join(',')+']'};
  }
  const groups=new Map<string,UsageRank>();
  const {unit,range}=query;
  const {from,to}=range;
  function add(row:ProjectUsage) {
    if((!from||row.date>=from)&&(!to||row.date<=to))accumulateRanks(groups,row,unit,range);
  }
  query.rows.forEach(add);
  for(const block of query.blocks)decode(block).forEach(add);
  return {kind:'rank',rows:[...groups.values()]};
}

parentPort!.on('message',({id,query}:{id:number;query:BlockQuery})=>{
  try { parentPort!.postMessage({id,result:read(query)}); }
  catch(error) {
    parentPort!.postMessage({id,result:(error as {statusCode?:number}).statusCode===413?{overflow:true}:undefined});
  }
});
