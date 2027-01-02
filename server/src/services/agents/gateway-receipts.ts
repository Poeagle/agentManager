import {createHash,randomUUID} from 'node:crypto';
import {getDb} from '../../db/index.js';
import type {TokenCostBreakdown} from './types.js';

export type ReceiptCost={unit:string;amount:number;breakdown?:TokenCostBreakdown};

export const insertReceipt = `INSERT INTO subscription_receipts(account,identity,event,at,cwd,actor,model,requests,tokens,estimate,customer_key_id)
 VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(account,identity,event) DO NOTHING`;
export const receiptDigest = (...parts:unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

export function recordApiReceipt(account:string, at:number, cwd:string, actor:string|undefined, model:string,
  tokens:Record<string,number|null>, id?:string, estimate?:ReceiptCost, claudeSource?:string, telemetry?:RequestTiming){
  try {
    // The bridge's message ID also appears in the native Claude transcript.
    const event=claudeSource && id ? 'claude:'+JSON.stringify([claudeSource,id]) : receiptDigest('response',id||randomUUID());
    getDb().prepare(`INSERT INTO subscription_receipts(account,identity,event,at,cwd,actor,model,requests,tokens,estimate,telemetry)
      VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(account,identity,event) DO NOTHING`).run(
      account,telemetry?.status && !Object.keys(tokens).length?'attempt':'api',event,at,cwd,actor??null,
      model,1,JSON.stringify(tokens),estimate?JSON.stringify(estimate):null,telemetry?JSON.stringify(telemetry):null);
  } catch {
    console.warn('Unable to persist shared API receipt');
  }
}

// Once a bridge message is indexed the native receipt owns attribution.
export const unindexedGatewayReceipt = `CASE WHEN event GLOB 'claude:*' THEN NOT EXISTS(
        SELECT 1 FROM statistics_receipts r WHERE r.source=json_extract(substr(j.event,8),'$[0]')
          AND r.request_id=json_extract(substr(j.event,8),'$[1]') AND r.inherited IS NOT 1
      ) ELSE 1 END`;

type Attribution = {engine:string;tab?:string;native?:string|null;turn?:string;effort?:string;project?:string};
export type RequestTiming = Attribution & {stream:boolean;ttft?:number;duration:number;http?:number;retry?:number;
  status:'success'|'failed'|'interrupted'|'unknown';write?:number;logical?:string};

// Keep only numeric timing data, never the event, content or HTTP headers.
export function requestTimer(account:string|undefined,at:number,cwd:string,actor:string|undefined,model:string,
  origin:Attribution,stream:boolean,claudeSource?:string) {
  let ttft:number|undefined,terminal=false,failed=false,settled=false;
  let received:{tokens:Record<string,number|null>;id?:string;estimate?:ReceiptCost;write?:number}|undefined;
  return {
    observe(event:any){
      if(!stream || !event)return;
      const choice=event.choices?.[0];
      if(ttft===undefined && ((event.type==='response.output_text.delta' && event.delta) ||
        event.delta?.text || choice?.delta?.content || event.candidates?.[0]?.content?.parts?.[0]?.text))
        ttft=Math.max(0,Date.now()-at);
      if(event.type==='response.failed'||event.type==='error'||event.error)failed=true;
      if(event.type==='response.completed'||event.type==='message_stop'||choice?.finish_reason||event.candidates?.[0]?.finishReason)terminal=true;
    },
    record(tokens:Record<string,number|null>,id?:string,estimate?:ReceiptCost,writes?:readonly number[]|null){
      received={tokens,id,estimate,write:writes?.reduce((a,b)=>a+b,0)};
    },
    finish(http?:number,complete=false,retry?:number){
      if(!account||settled)return;
      settled=true;
      const status=!http||http>=400||failed?'failed':!complete?'interrupted':
        terminal||received?'success':stream?'interrupted':'unknown';
      recordApiReceipt(account,at,cwd,actor,model,received?.tokens??{},received?.id,received?.estimate,claudeSource,
        {...origin,status,http,ttft,duration:Math.max(0,Date.now()-at),stream,retry,write:received?.write});
    },
  };
}
