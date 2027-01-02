import {perSource,writeStatisticsRows} from '../db/statistics-database.js';
import type Database from 'better-sqlite3';
import {decodedFact} from '../db/statistics-storage.js';
import type {NativeRequestFact} from './agents/session-facts.js';

type Breakdown={input:number;cache:number;output:number;reasoning:number|null};
type Counts=Record<string,number>;
export function emptyMetrics(){
  return {tokens:{} as Record<string,number|null>,valid:0,unassigned:0,native:0,
    reasons:{} as Counts,rates:{} as Counts,units:{} as Counts,
    api_cost:{amount:null as number|null,coverage:{covered:0,total:0},breakdown:undefined as Breakdown|undefined}};
}
export type Metrics=ReturnType<typeof emptyMetrics>;
export function addMetrics(target:Metrics,item:Metrics){
  const cost=target.api_cost,other=item.api_cost;
  for(const [key,value] of Object.entries(item.tokens)){
    const old=target.tokens[key];
    target.tokens[key]=old===null||value===null?null:(old??0)+value;
  }
  for(const field of ['units','rates','reasons'] as const)
    for(const [key,count] of Object.entries(item[field]))target[field][key]=(target[field][key]??0)+count;
  target.valid+=item.valid;
  target.unassigned+=item.unassigned;
  target.native+=item.native;
  if(Object.keys(target.units).length>1){
    cost.amount=null;
    cost.breakdown=undefined;
  }else if(other.amount!==null){
    const a=cost.breakdown,b=other.breakdown;
    if(cost.amount===null)cost.breakdown=b;
    else if(a&&b)cost.breakdown={input:a.input+b.input,cache:a.cache+b.cache,output:a.output+b.output,
      reasoning:a.reasoning==null||b.reasoning==null?null:a.reasoning+b.reasoning};
    else cost.breakdown=undefined;
    cost.amount=(cost.amount??0)+other.amount;
  }
  cost.coverage.covered+=other.coverage.covered;
  cost.coverage.total+=other.coverage.total;
  return target;
}

function receipt(fact:NativeRequestFact){
  const m=emptyMetrics(),t=fact.tokens,c=fact.cost;
  const count=(n:number|null|undefined)=>n!=null&&Number.isSafeInteger(n)&&n>=0?n:null;
  const input=count(t?.input_tokens),output=count(t?.output_tokens),total=count(t?.total_tokens);
  const cached=count(t?.cached_input_tokens),reasoning=count(t?.reasoning_output_tokens);
  const read=cached!==null&&input!==null&&cached<=input?cached:null;
  const short=count(fact.cache_write_tokens?.[0]),long=count(fact.cache_write_tokens?.[1]);
  const ordinary=input!==null&&read!==null&&short!==null&&long!==null?input-read-short-long:null;
  m.valid=Number(input!==null&&output!==null&&read!==null&&input+output===total &&
    (reasoning===null||reasoning<=output) && (ordinary===null||ordinary>=0));
  m.tokens={input_tokens:input,output_tokens:output,total_tokens:total,cached_input_tokens:read,
    reasoning_output_tokens:reasoning,write_5m:short,write_1h:long,ordinary:ordinary!==null&&ordinary>=0?ordinary:null};
  m.api_cost.coverage.total=1;
  if(c?.complete&&c.basis==='api'&&(c.unit==='USD'||c.unit==='CNY')&&c.amount!=null&&Number.isFinite(c.amount)&&c.amount>=0){
    m.api_cost={amount:c.amount,coverage:{covered:1,total:1},breakdown:c.breakdown};
    m.units[c.unit]=1;
    if(fact.pricing)m.rates[`${fact.pricing.version} × ${fact.pricing.multiplier}`]=1;
  }else m.reasons[fact.pricing?.reason??'legacy_unknown']=1;
  return m;
}

export type Hour={source:string;hour:string;revision:string;metrics:string|null};
type Aggregate={local:string;model:string|null;unit:string;metrics:Metrics};
export function hourReader(db:Database.Database,timezone:string){
  const select=perSource(db,schema=>db.prepare(`SELECT ${decodedFact} AS fact,strftime('%Y-%m-%dT%H:00',at,'localtime') AS local
    FROM ${schema}.statistics_receipts r INDEXED BY statistics_by_hour JOIN ${schema}.statistics_templates t ON t.id=r.template
    WHERE source=? AND provider_hour=?`));
  const pending:Hour[]=[];
  function get(row:Hour):Aggregate[]{
    if(row.metrics)return JSON.parse(row.metrics);
    const groups=new Map<string,Aggregate>();
    for(const r of select(row.source).iterate(row.source,row.hour) as Iterable<{fact:string;local:string|null}>){
      const fact=JSON.parse(r.fact) as NativeRequestFact;
      const model=fact.dimensions?.model?.trim()||null,unit=fact.cost?.unit??'',local=r.local??'';
      const key=JSON.stringify([local,model,unit]);
      let group=groups.get(key);
      if(!group){group={local,model,unit,metrics:emptyMetrics()};groups.set(key,group);}
      addMetrics(group.metrics,receipt(fact));
    }
    const values=[...groups.values()];
    pending.push({...row,metrics:JSON.stringify(values)});
    return values;
  }
  // Publish only if the receipt set still matches our read snapshot. Keep write locks short.
  function publish(){
    if(!pending.length||db.readonly)return;
    const save=perSource(db,schema=>db.prepare(`UPDATE ${schema}.provider_usage_hours SET timezone=@timezone,metrics=@metrics WHERE source=@source AND hour=@hour AND revision=@revision`));
    const discard=perSource(db,schema=>db.prepare(`DELETE FROM ${schema}.provider_usage_hours WHERE source=@source AND hour=@hour AND revision=@revision`));
    const batch=(rows:Hour[])=>writeStatisticsRows(db,rows,group=>{
      for(const row of group){
        if(row.metrics==='[]')discard(row.source).run(row);
        else save(row.source).run({...row,timezone});
      }
    });
    for(let i=0;i<pending.length;i+=128)batch(pending.slice(i,i+128));
  }
  return {get,publish};
}
