import {createHash,randomUUID} from 'node:crypto';
import {getDb} from '../../db/index.js';
import type {TokenCostBreakdown} from './types.js';

export type ReceiptCost={unit:string;amount:number;breakdown?:TokenCostBreakdown};

export const insertReceipt = `INSERT INTO subscription_receipts(account,identity,event,at,cwd,actor,model,requests,tokens,estimate,customer_key_id)
 VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(account,identity,event) DO NOTHING`;
export const receiptDigest = (...parts:unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

export function recordApiReceipt(account:string, at:number, cwd:string, actor:string|undefined, model:string,
  tokens:Record<string,number|null>, id:string|undefined, estimate:ReceiptCost|undefined, claudeSource:string|undefined, telemetry:(Attribution & Partial<RequestTiming>) | {origin:'系统探测';status?:never}){
  try {
    // The bridge's message ID also appears in the native Claude transcript.
    const event=claudeSource && id ? 'claude:'+JSON.stringify([claudeSource,id]) : receiptDigest('response',id||randomUUID());
    getDb().prepare(`INSERT INTO subscription_receipts(account,identity,event,at,cwd,actor,model,requests,tokens,estimate,telemetry)
      VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(account,identity,event) DO NOTHING`).run(
      account,telemetry?.status && !Object.keys(tokens).length?'attempt':'api',event,at,cwd,actor??null,
      model,1,JSON.stringify(tokens),estimate?JSON.stringify(estimate):null,telemetry?JSON.stringify({origin:'平台内',...telemetry}):null);
  } catch {
    console.warn('Unable to persist shared API receipt');
  }
}

// Once a bridge message is indexed the native receipt owns attribution.
export const unindexedGatewayReceipt = `CASE WHEN event GLOB 'claude:*' THEN NOT EXISTS(
        SELECT 1 FROM statistics_receipts r WHERE r.source=json_extract(substr(j.event,8),'$[0]')
          AND r.request_id=json_extract(substr(j.event,8),'$[1]') AND r.inherited IS NOT 1
      ) ELSE 1 END`;

export type Attribution = {engine:string;requestId?:string;tab?:string;native?:string|null;turn?:string;effort?:string;project?:string};
// Internal requests carry an engine snapshot; a customer key is never an engine.
export type ForwardUsage = {cwd:string} & (
  | {attribution:Attribution;actor?:string;customerKeyId?:never}
  | {customerKeyId:string;actor?:never;attribution?:never}
);
type TransportEvidence = {failurePhase?:string;failureReason?:string;upstreamRequestId?:string};
export function upstreamRequestId(id:unknown) {
  return typeof id==='string' && /^(?:req[_-][a-zA-Z0-9_-]{6,96}|[a-f\d-]{24,48})$/.test(id) ? id : undefined;
}
export type RequestTiming = Attribution & TransportEvidence & {origin?:'平台内'|'系统探测'|'外部 API';stream:boolean;tools?:number;settled?:boolean;ttft?:number;duration:number;http?:number;retry?:number;
  status:'success'|'failed'|'interrupted'|'unknown';write?:number;logical?:string};

// Only trusted receipt fields participate. Legacy probes and customer forwards used
// reserved non-path labels; an account or model never identifies the calling engine.
export function gatewayIdentity(row:{telemetry:string|null;actor:string|null;cwd:string;customer:number;bridge:number}) {
  const timing:Partial<RequestTiming>|undefined=row.telemetry?JSON.parse(row.telemetry):undefined;
  const engine=timing?.engine || (row.bridge?'claude':undefined);
  const origin=row.customer || (!row.actor && row.cwd==='客户 API') ? '外部 API' :
    !row.actor && row.cwd==='上游探测' ? '系统探测' :
    timing?.origin ?? (row.actor || engine || timing?.tab ? '平台内' : '未确认');
  const engineGroup=engine ?? (origin==='外部 API'||origin==='系统探测' ? origin :
    timing?.origin || timing?.tab || timing?.status ? '归因异常' : '历史未记录');
  return {origin,engine,engineGroup,timing,tools:timing?.tools,settled:timing?.settled,session:timing?.native??undefined,
    turn:timing?.turn,agent:timing?.tab,effort:timing?.effort};
}
export const gatewayEvidence = `j.cwd,j.customer_key_id IS NOT NULL customer,j.event GLOB 'claude:*' bridge`;

// Only normalized diagnostics and counters, never event content or raw headers.
export function requestTimer(account:string|undefined,at:number,cwd:string,actor:string|undefined,model:string,
  origin:Attribution,stream:boolean,claudeSource?:string) {
  const attribution={...origin,requestId:origin.requestId??randomUUID()};
  let ttft:number|undefined,terminal=false,failed=false,settled=false;
  let tools:number|undefined;
  const indices=new Set<number>();
  let invalid=false;
  function toolIndex(i:unknown){
    if(typeof i!=='number'||!Number.isSafeInteger(i)||i<0||i>=4096) invalid=true;
    else indices.add(i);
  }
  let received:{tokens:Record<string,number|null>;id?:string;estimate?:ReceiptCost;write?:number}|undefined;
  return {
    observe(event:any){
      if(!event)return;
      const choice=event.choices?.[0];
      const response=event.type==='response.completed'?event.response:!stream?event:undefined;
      if(Array.isArray(response?.output) && response.output.length<=4096 && response.status!=='incomplete'){
        const calls=new Set<string>();
        for(const item of response.output){
          if(typeof item?.type!=='string'){invalid=true;break;}
          if(item.type==='function_call'||item.type==='custom_tool_call'){
            const id=item.call_id??item.id;
            if(typeof id!=='string'||!id){invalid=true;break;}
            calls.add(id);
          }
        }
        if(!invalid) tools=calls.size;
      }
      if(event.type==='content_block_start' && event.content_block?.type==='tool_use') toolIndex(event.index);
      if(event.type==='message_stop' && !invalid) tools=indices.size;
      if(!stream && event.type==='message' && Array.isArray(event.content))
        tools=event.content.filter((b:any)=>b?.type==='tool_use').length;
      if(event.choices?.length>1) invalid=true;
      if(Array.isArray(choice?.delta?.tool_calls)) for(const call of choice.delta.tool_calls) toolIndex(call?.index);
      if(choice?.finish_reason && !invalid && event.choices.length===1){
        if(Array.isArray(choice.message?.tool_calls)) tools=choice.message.tool_calls.length;
        else if(indices.size || choice.finish_reason==='stop' && !choice.message?.function_call) tools=indices.size;
      }
      if(!stream)return;
      if(ttft===undefined && ((event.type==='response.output_text.delta' && event.delta) ||
        event.delta?.text || choice?.delta?.content || event.candidates?.[0]?.content?.parts?.[0]?.text))
        ttft=Math.max(0,Date.now()-at);
      if(event.type==='response.failed'||event.type==='error'||event.error)failed=true;
      if(event.type==='response.completed'||event.type==='message_stop'||choice?.finish_reason||event.candidates?.[0]?.finishReason)terminal=true;
    },
    record(tokens:Record<string,number|null>,id?:string,estimate?:ReceiptCost,writes?:readonly number[]|null){
      received={tokens,id,estimate,write:writes?.reduce((a,b)=>a+b,0)};
    },
    finish(http?:number,complete=false,retry?:number,evidence?:TransportEvidence){
      if(!account||settled)return;
      settled=true;
      const status=!http||http>=400||failed?'failed':!complete?'interrupted':
        terminal||received?'success':stream?'interrupted':'unknown';
      recordApiReceipt(account,at,cwd,actor,model,received?.tokens??{},received?.id??attribution.requestId,received?.estimate,claudeSource,
        {...attribution,...evidence,status,http,ttft,tools:status==='success'&&!invalid?tools:undefined,duration:Math.max(0,Date.now()-at),stream,retry,write:received?.write});
    },
  };
}
