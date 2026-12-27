import {getDb} from '../db/index.js';
import {agentForSession,getAgent} from './agents/registry.js';
import {canUseEnvironment} from './agents/environment-access.js';
import {consistentUsage,factId} from './agents/session-fact-values.js';
import type {AgentContext,BoundaryUsage} from './agents/types.js';
import {receiptCostBreakdown} from '../db/statistics-storage.js';
import {publicTokenCounters,tokenFields} from './conversation-usage.js';
import {CREDITS_PER_USD,reportCostBreakdown} from './session-usage-report.js';

type Binding = {source:string;agent:string;environment:string;complete:number};
type Receipt = BoundaryUsage['tokens'] & {position:number;tool_calls:number;details:unknown;at_ms:number|null;
  unit:string|null;amount:number|null;complete:number|null;basis?:string};

function binding(source:string):Binding|undefined {
  return getDb().prepare(`SELECT source,agent,environment,
    caught_up AND json_extract(summary,'$.status')='complete' AS complete
    FROM session_statistics_sources WHERE source=?`).get(source) as Binding|undefined;
}

function firstInput(source:string) {
  const row=getDb().prepare(`SELECT input_tokens FROM statistics_receipts
    WHERE source=? AND inherited IS NOT 1 ORDER BY position LIMIT 1`)
    .get(source) as Pick<Receipt,'input_tokens'>|undefined;
  return row?.input_tokens ?? null;
}

// Native file positions distinguish adjacent requests even when timestamps coincide.
// Decode price details only for requested segments. Skip inherited receipts.
async function segments(context:AgentContext, current:Binding, ends:number[]) {
  const db=getDb(), result=new Map<number,BoundaryUsage>();
  const cuts=db.prepare(`SELECT position FROM session_statistics_events
    WHERE source=? AND evidence='native' AND json_extract(fact,'$.action')='compact'
      AND json_extract(fact,'$.state')='completed' ORDER BY position`).all(current.source) as {position:number}[];
  const wanted=new Set(ends);
  const last=Number.MAX_SAFE_INTEGER;
  cuts.push({position:last});
  // One ordered pass for the entire requested page, including the first input
  // after each mark. Do not re-scan a long conversation for every compaction.
  const intervals=new Map<number,{from:number;to:number;timed:boolean;after:number}>();
  const receipts=db.prepare(`SELECT position,${tokenFields},tool_calls,details,at_ms,unit,amount,complete,basis
    FROM statistics_request_details WHERE source=? AND inherited IS NOT 1 ORDER BY position`);
  let index=0;
  for(const row of receipts.iterate(current.source) as Iterable<Receipt>){
    while(cuts[index].position<row.position){
      const previous=result.get(cuts[index++].position);
      if(previous)previous.after_tokens=row.input_tokens;
    }
    const end=cuts[index].position;
    if(!wanted.has(end))continue;
    let usage=result.get(end);
    if(!usage){
      usage={before_tokens:null,after_tokens:null,total_tokens:null,costs:[],
        requests:0,tool_calls:0,tokens:publicTokenCounters(row),
        complete:!!current.complete,estimated_quota_percent:null};
      result.set(end,usage);
      intervals.set(end,{from:Infinity,to:-Infinity,timed:true,after:cuts[index-1]?.position??-1});
    }
    // Never derive a cache rate from counters covering different sets of requests.
    if(usage.requests)for(const field of tokenFields){
      const prior=usage.tokens[field],value=row[field];
      usage.tokens[field]=prior==null||value==null?null:prior+value;
    }
    if(!consistentUsage(row)){
      usage.tokens.cached_input_tokens=null;
      usage.complete=false;
    }
    usage.requests++;
    usage.tool_calls+=row.tool_calls;
    const period=intervals.get(end)!;
    usage.before_tokens=row.total_tokens;
    if(row.total_tokens!=null)usage.total_tokens=(usage.total_tokens??0)+row.total_tokens;
    else usage.complete=false;
    if(row.at_ms==null)period.timed=false;
    else {period.from=Math.min(period.from,row.at_ms);period.to=Math.max(period.to,row.at_ms);}
    if(row.amount==null||!row.unit){usage.complete=false;continue;}
    const cost=usage.costs.find(item=>item.unit===row.unit&&item.basis===row.basis);
    const price={unit:row.unit,basis:row.basis,amount:row.amount,complete:!!row.complete,
      breakdown:receiptCostBreakdown(row.details)};
    if(!cost)usage.costs.push(price);
    else {
      cost.breakdown=reportCostBreakdown(cost,price);
      cost.amount=(cost.amount??0)+row.amount;
      cost.complete &&= price.complete;
    }
  }
  const owner=context.session.created_by_user_id;
  if(!owner||!canUseEnvironment(current.agent,current.environment,owner))return result;
  for(const [end,usage] of result){
    const {from,to,timed,after}=intervals.get(end)!;
    const [cost]=usage.costs;
    if(!timed||!(cost?.unit==='credits'||cost?.unit==='USD'&&cost.basis==='public_usd_reference')||!cost.complete||cost.amount==null||usage.costs.length!==1)continue;
    const hour=3600000;
    const bounds={start_at:new Date(Math.floor(from/hour)*hour).toISOString(),
      end_at:new Date((Math.floor(to/hour)+1)*hour).toISOString()};
    usage.estimated_quota_percent=await getAgent(current.agent).statistics.estimateQuotaShare?.(
      current.environment,bounds,cost.unit==='credits'?cost.amount/CREDITS_PER_USD:cost.amount,{source:current.source,after,through:end}).catch(()=>null) ?? null;
  }
  return result;
}

export function nativeBoundaryUsage(context:AgentContext, offsets:number[]){
  const current=binding(factId(agentForSession(context.session).descriptor.id,
    context.session.agent_environment_id||'native',context.nativeId));
  return current && segments(context,current,offsets);
}

function retained({session}:AgentContext,source:string){
  return getDb().prepare(`SELECT 1 FROM session_tab_usage_sources
    WHERE tab_id=? AND source=? AND owner_id IS ? AND project_id IS ?`)
    .get(session.id,source,session.created_by_user_id,session.project_id??null);
}

export function retainedArchiveSource(context:AgentContext,key:string){
  // Archive source keys are JSON tuples of agent, environment and native identity.
  const source=factId(...JSON.parse(key));
  return retained(context,source) ? source : undefined;
}

export async function archivedBoundaryUsage(context:AgentContext,key:string,next:string,current:string,offsets:number[]){
  const source=retainedArchiveSource(context,key);
  if(!source)return;
  const previous=binding(source);
  if(!previous)return;
  const end=Number.MAX_SAFE_INTEGER;
  const measurements=await segments(context,previous,[...offsets,end]);
  const usage=measurements.get(end);
  const following=factId(...JSON.parse(next));
  if(usage && (next===current || retained(context,following)))usage.after_tokens=firstInput(following);
  return measurements;
}
