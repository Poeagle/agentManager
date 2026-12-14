import {ReplayFailure} from './usage-replay.js';
import {usageAggregates} from './usage-aggregates.js';
import type Database from 'better-sqlite3';
import {tokenFields} from '../../conversation-usage.js';

type Event={key:string;day:string;cwd:string;model:string|null;tokens:Record<string,number|null>;request_key?:string;echo_tokens?:Record<string,number|null>};
/** A parser upgrade can replace old aggregates only when the retained request
 * projection proves that every old identity and counter is still present. */
export function assertUsageRebuildPreserves(db:Database.Database,account:string,events:Event[]|null):void {
 const unassigned=db.prepare('SELECT 1 FROM codex_usage_unassigned WHERE account=? LIMIT 1').get(account);
 if(unassigned)throw Error('历史记录存在未归属数据');
 if(db.prepare('SELECT 1 FROM codex_usage_records WHERE account=? AND (seen_day IS NULL OR day IS NULL) LIMIT 1').get(account))throw Error('历史请求身份不完整');
 const fresh=events && new Map(events.map(event=>[event.key,event]));
 if(fresh && fresh.size!==events!.length)throw Error('重读请求身份重复');
 if(!fresh){
  // Compare both the primary receipt and its legacy cumulative echo. Group
  // mismatches without exposing directory names, raw ids or source contents.
  const mismatch=db.prepare(`WITH checks AS (
   SELECT a.day,substr(hex(a.event_id),1,12) sample,CASE
    WHEN b.event_id IS NULL THEN 'missing'
    WHEN a.day IS NOT b.day OR a.cwd IS NOT b.cwd OR a.model IS NOT b.model THEN 'binding'
    WHEN (${tokenFields.map(k=>`a.${k} IS NOT b.${k}`).join(' OR ')})
     AND (e.id IS NULL OR ${tokenFields.map(k=>`a.${k} IS NOT json_extract(e.data,'$.${k}')`).join(' OR ')}) THEN 'tokens' END code
   FROM main.codex_usage_records a LEFT JOIN usage_stage.codex_usage_records b USING(account,event_id)
   LEFT JOIN usage_stage.echoes e ON e.id=b.event_id WHERE a.account=?
  ) SELECT code,day,count(*) n,min(sample) sample,sum(count(*)) OVER () total FROM checks
    WHERE code IS NOT NULL GROUP BY code,day ORDER BY n DESC,day LIMIT 3`).all(account) as {code:string;day:string;n:number;sample:string;total:number}[];
  if(mismatch.length){
   const reason=mismatch[0].code==='missing'?'部分历史请求无法从原始文件中找到':'历史请求的归属或 Token 与缓存不一致';
   throw new ReplayFailure(`${reason}（共 ${mismatch[0].total} 条，${mismatch.map(r=>`${r.code} ${r.day} ×${r.n} #${r.sample}`).join('，')}）`);
  }
 }
 const groups=new Map<string,{requests:number;tokens:Record<string,number|null>}>();
 const keyFor=(day:string,cwd:string,model:string|null,tokens:Record<string,number|null>)=>JSON.stringify([day,cwd,model,tokenFields.map(k=>tokens[k]===null?0:1).join('')]);
 for(const row of db.prepare('SELECT event_key,day,cwd,model,tokens FROM codex_usage_dedup_events WHERE account=?').iterate(account) as Iterable<{event_key:string;day:string;cwd:string;model:string|null;tokens:string}>){
  const prior=JSON.parse(row.tokens) as Record<string,number|null>;
  if(fresh){
   const next=fresh.get(row.event_key);
   if(!next)throw Error('部分历史请求无法从原始文件中找到');
   const original=next.request_key&&next.echo_tokens?next.echo_tokens:next.tokens;
   if(next.day!==row.day||next.cwd!==row.cwd||next.model!==row.model||
     tokenFields.some(k=>next.tokens[k]!==prior[k])&&tokenFields.some(k=>original[k]!==prior[k]))throw Error('历史请求的归属或 Token 与缓存不一致');
  }
  const key=keyFor(row.day,row.cwd,row.model,prior),group=groups.get(key)||{requests:0,tokens:Object.fromEntries(tokenFields.map(k=>[k,prior[k]===null?null:0]))};
  group.requests++;
  for(const field of tokenFields){if(group.tokens[field]!==null){const value=prior[field];if(typeof value!=='number'||!Number.isSafeInteger(value)||value<0)throw Error('历史计数不可验证');group.tokens[field]!+=value;if(!Number.isSafeInteger(group.tokens[field]))throw Error('历史计数超限');}}
  groups.set(key,group);
 }
 for(const row of usageAggregates(account)){
  const prior=JSON.parse(row.tokens) as Record<string,number|null>,key=keyFor(row.day,row.cwd,row.model,prior),group=groups.get(key),requests=prior.requests??1;
  if(!group||!Number.isSafeInteger(requests)||requests!<0||requests!>group.requests)throw Error('历史聚合无法核对');
  group.requests-=requests!;
  for(const field of tokenFields){if(group.tokens[field]!==null){const value=prior[field];if(typeof value!=='number'||!Number.isSafeInteger(value)||value<0||value>group.tokens[field]!)throw Error('历史聚合无法核对');group.tokens[field]!-=value;}}
 }
 if([...groups.values()].some(group=>group.requests!==0||tokenFields.some(field=>group.tokens[field]!==null&&group.tokens[field]!==0)))throw Error('历史聚合无法核对');
}
