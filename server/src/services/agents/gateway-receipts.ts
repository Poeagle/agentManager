import {createHash,randomUUID} from 'node:crypto';
import {getDb} from '../../db/index.js';
import type {TokenCostBreakdown} from './types.js';

export type ReceiptCost={unit:string;amount:number;breakdown?:TokenCostBreakdown};

export const insertReceipt = `INSERT INTO subscription_receipts(account,identity,event,at,cwd,actor,model,requests,tokens,estimate,customer_key_id)
 VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(account,identity,event) DO NOTHING`;
export const receiptDigest = (...parts:unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

export function recordApiReceipt(account:string, at:number, cwd:string, actor:string|undefined, model:string,
  tokens:Record<string,number|null>, id?:string, estimate?:ReceiptCost, claudeSource?:string){
  try {
    // The bridge's message ID also appears in the native Claude transcript.
    const event=claudeSource && id ? 'claude:'+JSON.stringify([claudeSource,id]) : receiptDigest('response',id||randomUUID());
    getDb().prepare(insertReceipt).run(account,'api',event,at,cwd,actor??null,
      model,1,JSON.stringify(tokens),estimate?JSON.stringify(estimate):null,null);
  } catch {
    console.warn('Unable to persist shared API receipt');
  }
}

// Once a bridge message is indexed the native receipt owns attribution.
export const unindexedGatewayReceipt = `CASE WHEN event GLOB 'claude:*' THEN NOT EXISTS(
        SELECT 1 FROM statistics_receipts r WHERE r.source=json_extract(substr(j.event,8),'$[0]')
          AND r.request_id=json_extract(substr(j.event,8),'$[1]') AND r.inherited IS NOT 1
      ) ELSE 1 END`;
