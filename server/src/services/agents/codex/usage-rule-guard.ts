import {ReplayFailure} from './usage-replay.js';
import {usageAggregates} from './usage-aggregates.js';
import type Database from 'better-sqlite3';
import {tokenFields} from '../../conversation-usage.js';

// The old ledger is internally consistent but cannot be reconstructed in
// full. Do not publish a subset or silently change the original assignment.
export class RetainedUsage extends ReplayFailure {}

type Event={key:string;day:string;cwd:string;model:string|null;tokens:Record<string,number|null>;request_key?:string;echo_tokens?:Record<string,number|null>};
/** A parser upgrade can replace old aggregates only when the retained request
 * projection proves that every old identity and counter is still present. */
export function assertUsageRebuildPreserves(db:Database.Database,account:string,events:Event[]|null):void {
 const unassigned=db.prepare('SELECT 1 FROM codex_usage_unassigned WHERE account=? LIMIT 1').get(account);
 if(unassigned)throw Error('历史记录存在未归属数据');
 if(db.prepare('SELECT 1 FROM codex_usage_records WHERE account=? AND (seen_day IS NULL OR day IS NULL) LIMIT 1').get(account))throw Error('历史请求身份不完整');
 const fresh=events && new Map(events.map(event=>[event.key,event]));
 if(fresh && fresh.size!==events!.length)throw Error('重读请求身份重复');
 let retained:string|undefined;
 if(!fresh){
  // Check every counter independently of the binding. A large number of
  // missing days must not hide even one conflicting receipt.
  const counts=db.prepare(`WITH checks AS (
   SELECT a.day,substr(hex(a.event_id),1,12) sample,CASE
    WHEN b.event_id IS NULL THEN CASE
      WHEN nullif(a.metadata->>'$._session','') IS NULL THEN 'missing_legacy'
      WHEN a.metadata->>'$._session' IN (
        SELECT data->>'$.settings[8]' FROM usage_stage.cursors WHERE data->>'$.settings[8]' IS NOT NULL
      ) THEN 'missing_in_file'
      ELSE 'missing_session' END
    WHEN (${tokenFields.map(k=>`a.${k} IS NOT b.${k}`).join(' OR ')})
     AND (e.id IS NULL OR ${tokenFields.map(k=>`a.${k} IS NOT json_extract(e.data,'$.${k}')`).join(' OR ')}) THEN 'tokens'
    WHEN a.cwd IS NOT b.cwd THEN 'directory'
    WHEN a.day IS NOT b.day THEN 'date'
    WHEN a.model IS NOT b.model THEN 'model' ELSE 'matched' END code
   FROM main.codex_usage_records a LEFT JOIN usage_stage.codex_usage_records b USING(account,event_id)
   LEFT JOIN usage_stage.echoes e ON e.id=b.event_id WHERE a.account=?
  ), daily AS (
   SELECT code,day,count(*) n,min(sample) sample FROM checks GROUP BY code,day
  ), ranked AS (
   SELECT *,row_number() OVER (PARTITION BY code ORDER BY n DESC,day) rank,
     sum(n) OVER (PARTITION BY code) total FROM daily
  ) SELECT * FROM ranked WHERE rank=1`).all(account) as {code:string;day:string;n:number;sample:string;total:number}[];
  const byCode=new Map(counts.map(row=>[row.code,row]));
  const n=(code:string)=>byCode.get(code)?.total??0;
  const conflict=byCode.get('tokens')??byCode.get('directory');
  if(conflict)throw new ReplayFailure(`历史请求的归属或 Token 与缓存不一致（共 ${n('tokens')+n('directory')} 条，${conflict.code} ${conflict.day} ×${conflict.n} #${conflict.sample}）`);
  const missing=n('missing_legacy')+n('missing_session')+n('missing_in_file');
  if(missing||n('model')||n('date')){
   const reason=`已核对 ${n('matched')}，缺少原始回执 ${missing}（无会话标识 ${n('missing_legacy')}，未盘点到会话 ${n('missing_session')}，会话存在但未匹配 ${n('missing_in_file')}），模型不同 ${n('model')}，日期不同 ${n('date')}`;
   if(!n('matched'))throw new ReplayFailure((missing?'部分历史请求无法从原始文件中找到':'历史请求的归属或 Token 与缓存不一致')+'（'+reason+'）');
   retained=reason;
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
 if(retained)throw new RetainedUsage(retained);
}

// Preserve exact issue categories on matching snapshots. Never move
// production cursors, even when the replay read a later append.
export function annotateUsageIssues(db:Database.Database,id:string,checkpoints:Record<string,unknown>){
 const annotate=db.prepare(`UPDATE codex_usage_file_checkpoints SET checkpoint=json_set(checkpoint,'$.issues',json(?))
   WHERE account=? AND file_id=? AND checkpoint->>'offset'=? AND checkpoint->>'modified'=? AND checkpoint->>'errors'=?
   AND checkpoint->>'head'=? AND checkpoint->>'tail'=? AND checkpoint->>'eof'=1`);
 db.transaction(()=>{
  for(const [file,value] of Object.entries(checkpoints)){
   const c=value as {issues?:Record<string,number>;offset:number;modified:string;errors:number;head:string;tail:string;eof:boolean};
   if(c.eof&&c.errors&&c.issues)annotate.run(JSON.stringify(c.issues),id,file,c.offset,c.modified,c.errors,c.head,c.tail);
  }
  const progress=db.prepare('SELECT data FROM codex_usage_progress WHERE account=?').pluck().get(id) as string|undefined;
  if(progress){
   const snapshot=JSON.parse(progress);
   if(snapshot.issues?.legacy){
    const issues=db.prepare(`SELECT j.key,sum(j.value) n FROM codex_usage_file_checkpoints c,
     json_each(c.checkpoint,'$.issues') j WHERE c.account=? GROUP BY j.key`).all(id) as {key:string;n:number}[];
    if(issues.reduce((sum,item)=>sum+item.n,0)===snapshot.errors){
     snapshot.issues=Object.fromEntries(issues.map(({key,n})=>[key,n]));
     db.prepare('UPDATE codex_usage_progress SET data=? WHERE account=?').run(JSON.stringify(snapshot),id);
    }
   }
  }
 })();
}
