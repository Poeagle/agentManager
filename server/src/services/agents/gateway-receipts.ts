import {createHash,randomUUID} from 'node:crypto';
import {getDb} from '../../db/index.js';
import type {TokenCostBreakdown} from './types.js';

export type ReceiptCost={unit:string;amount:number;breakdown?:TokenCostBreakdown};

export const insertReceipt = `INSERT INTO subscription_receipts(account,identity,event,at,cwd,actor,model,requests,tokens,estimate,customer_key_id)
 VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(account,identity,event) DO NOTHING`;
export const receiptDigest = (...parts:unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

export function recordApiReceipt(account:string, at:number, cwd:string, actor:string|undefined, model:string,
  tokens:Record<string,number|null>, id?:string, estimate?:ReceiptCost){
  try {
    getDb().prepare(insertReceipt).run(account,'api',receiptDigest('response',id||randomUUID()),at,cwd,actor??null,
      model,1,JSON.stringify(tokens),estimate?JSON.stringify(estimate):null,null);
  } catch {
    console.warn('Unable to persist shared API receipt');
  }
}
