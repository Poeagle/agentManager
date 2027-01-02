import {statisticsSchemas} from '../../../db/statistics-database.js';
import {usageDay} from './usage-time.js';
import {usesUsageDatabase} from './usage-storage.js';
import {recordActivity,type UsageActivity,usageProjectKey,quotaShare,rankingDimensions,rankingOrder,type RankingDimension} from '../../../shared/account-metrics.js';
import {createHash} from 'node:crypto';
import {accountSenders} from './daily-ledger.js';
import {dailyStatement} from '../../daily-usage-facts.js';
import {getDb} from '../../../db/index.js';
import type {AccountCycle,AccountRankingRow,QuotaSegment} from '../../../shared/account-metrics.js';
import {cachedAccountStatus,isGrokSubscription} from './account-status.js';
import {addBreakdown,usageDirectoryPresenter,usageIdentity} from './account-usage.js';
import {getCodexEnvironment} from './environments.js';
import {engine} from '../usage-native.js';
import {receiptPlan,receiptUsdEstimate,usageRateVersion} from './usage-credits.js';
import {usageReportPageSize} from './usage-blocks.js';

export type RankingDay={start_ms?:number;end_ms?:number;date:string;checked_at:string;timezone:string;observed:number|null;partial:boolean;accountUsd?:number|null;report_generated_at?:string;quota_segments?:QuotaSegment[]};
export type CycleQuery={account:string;offset?:number;limit?:number;dimension?:RankingDimension;secondary?:RankingDimension;day?:RankingDay};
// Invalidate closed-day totals when ranking fields change.
export const rankingRulesVersion='shared-subscription-6';
const counters=['input_tokens','cached_input_tokens','output_tokens','reasoning_output_tokens','total_tokens'] as const;

import {directoryUser} from './usage-directory-user.js';
// The hourly report can straddle a reset. Read indexed, deduplicated receipts
// and the subscription window in the same read transaction.
function currentCycle(account:string) {
  const db=getDb(),environment=getCodexEnvironment(account);
  if(!db.prepare("SELECT 1 FROM sqlite_master WHERE name='codex_account_status'").get())return null;
  const status=cachedAccountStatus(account,environment);
  const quota=status.quota;
  const reset=quota?.resetsAt*1000,start=reset-quota?.windowDurationMins*60000;
  const now=Date.now();
  if((environment.kind==='provider'&&!isGrokSubscription(environment))||!status.checked_at||!status.account?.email||
     !(start<=now&&now<reset&&start<=Date.parse(status.checked_at))||!Number.isSafeInteger(quota.windowDurationMins)||quota.windowDurationMins<6*1440)
    return null;
  const identity=usageIdentity(environment);
  const scan=db.prepare(`SELECT u.checked_at,u.partial,u.error FROM codex_usage_status u
    JOIN codex_usage_sources s USING(account) JOIN codex_usage_dedup_status d USING(account)
    WHERE u.account=? AND s.identity=? AND d.ready=1`).get(account,identity) as
    {checked_at:string;partial:number;error:string|null}|undefined;
  const end=Math.min(now,Date.parse(scan?.checked_at??''));
  if(!scan||!(end>=start))return null;
  const cycle:AccountCycle={start_at:new Date(start).toISOString(),reset_at:new Date(reset).toISOString(),
    checked_at:new Date(end).toISOString(),quota_checked_at:status.checked_at,stale:status.stale,
    used_percent:quota.usedPercent,remaining_percent:quota.remainingPercent};
  if(db.prepare(`SELECT 1 FROM codex_quota_samples WHERE account=? AND identity=?
    AND checked_at>=? AND email<>? LIMIT 1`).get(account,identity,cycle.start_at,status.account.email))return null;

  return {cycle,partial:!!(scan.partial||scan.error)};
}

type Weekly=ReturnType<typeof currentCycle>;
type Receipt={hour?:string|null;at_ms:number|null;sender:string|null;allow_directory:number;cwd:string;model:string|null;tier:string|null}
 &Record<typeof counters[number],number|null>;
type Label=ReturnType<ReturnType<typeof usageDirectoryPresenter>>&{key:string;user:string|null;hour?:string|null};
type Fact={project:Label;user:string|null;metrics:AccountRankingRow};

function ledgerReceipts(account:string,day:RankingDay|undefined,weekly:Weekly){
  const db=getDb();
  // The ledger day is already localized. Pad the UTC evidence window for
  // timezone offsets and DST, then select exactly that day in the ledger.
  const start=day?Date.parse(day.date)-86400000:Date.parse(weekly!.cycle.start_at);
  const end=day?Math.min(start+3*86400000,Date.parse(day.checked_at)+1):Date.parse(weekly!.cycle.checked_at)+1;
  const index=usesUsageDatabase(db)?'INDEXED BY '+(day?'codex_usage_detail_days':'usage_analysis_time'):'';
  return dailyStatement(db,`${accountSenders(db)}
    SELECT CAST(round(unixepoch(l.at,'subsec')*1000) AS INTEGER) at_ms,l.hour,u.username sender,
      CASE WHEN s.actor IS NULL AND NOT EXISTS (
        SELECT 1 FROM platform_sessions p WHERE p.native_id=l.metadata->>'$._session'
      ) AND NOT EXISTS (
        SELECT 1 FROM codex_usage_conflicts c WHERE c.account=l.account AND c.event_id=l.event_id
      ) THEN 1 ELSE 0 END allow_directory,l.cwd,l.model,l.tier,l.input_tokens,l.cached_input_tokens,l.output_tokens,l.reasoning_output_tokens,l.total_tokens
    FROM codex_usage_records l ${index}
    LEFT JOIN senders s ON s.event_id=l.event_id LEFT JOIN users u ON u.id=s.actor
    WHERE l.account=@account AND (@account<>'native' OR l.provider IS NOT 'native') AND l.day IS NOT NULL AND ${day?'l.day=@date AND (l.at IS NULL OR julianday(l.at)<=julianday(@last))':`l.at IS NOT NULL
      AND julianday(l.at)>=julianday(@first) AND julianday(l.at)<=julianday(@last) ORDER BY julianday(l.at)`}`)
    .iterate({account,start,end,date:day?.date,first:weekly?.cycle.start_at,last:day?.checked_at??weekly?.cycle.checked_at}) as Iterable<Receipt>;
}

function summarize(receipts:Iterable<Receipt>,directory:ReturnType<typeof usageDirectoryPresenter>){
  if(engine){
    const ids=new Map<string,number>(),prices=new Map<string,number>();
    const projects:Label[]=[],plans:ReturnType<typeof receiptPlan>[]=[],rows:(Receipt&{_project:number;_rate:number})[]=[];

    const now=Date.now();
    for(const receipt of receipts){
      const {cwd,model,tier}=receipt;
      // The native fold groups by its opaque cwd field and sender. Keep the
      // original directory on the label for display and attribution.
      const bucket=JSON.stringify([cwd,receipt.hour]);
      let id=ids.get(bucket);
      if(id===undefined){
        const label=directory(cwd);
        id=projects.push({...label,hour:receipt.hour,key:usageProjectKey(label),user:label.super_agent?null:directoryUser(cwd)})-1;
        ids.set(bucket,id);
      }
      const key=JSON.stringify([model,tier]);
      let rate=prices.get(key);
      if(rate===undefined){
        rate=plans.push(receiptPlan(model,tier,now))-1;
        prices.set(key,rate);
      }
      rows.push({...receipt,cwd:bucket,_project:id,_rate:rate});
    }
    const result=engine.summarizeReceiptBatch
      ?engine.summarizeReceiptBatch(JSON.stringify({projects,plans}),JSON.stringify(rows))
      :engine.summarizeReceipts(JSON.stringify({projects,plans,rows}));
    return JSON.parse(result) as Fact[];
  }
  const facts=new Map<string,Fact>();
  const paths=new Map<string,Label>();
  for(const {sender,allow_directory,cwd,model,tier,at_ms,hour,...tokens} of receipts){
    let project=paths.get(cwd);
    if(!project){
      const label=directory(cwd);
      project={...label,key:usageProjectKey(label),user:!label.super_agent?directoryUser(cwd):null};
      paths.set(cwd,project);
    }
    const inferred=allow_directory?project.user:null;
    const user=sender??inferred;
    const key=JSON.stringify([cwd,user,hour]);
    let fact=facts.get(key);
    if(!fact){
      const metrics:AccountRankingRow={name:'',requests:0,tokens:{},estimated_usd:null,usd_coverage:{covered:0,total:0},actual_quota:null};
      facts.set(key,fact={project:{...project,hour},user,metrics});
    }
    const row=fact.metrics;
    if(at_ms!=null)row.last_active_ms=Math.max(row.last_active_ms??at_ms,at_ms);
    const usd=receiptUsdEstimate(model,tier,tokens);
    row.requests++;
    if(tier==='fast'||tier==='priority'||tier==='ultrafast')row.accelerated_requests=(row.accelerated_requests??0)+1;
    if(inferred)row.directory_requests=(row.directory_requests??0)+1;
    for(const k of counters){
      const value=tokens[k];
      row.tokens[k]=row.tokens[k]===null||value==null||value<0?null:(row.tokens[k]??0)+value;
    }
    row.usd_coverage.total++;
    if(usd!=null){
      row.estimated_usd=(row.estimated_usd??0)+usd.amount;
      row.usd_breakdown=addBreakdown(row.usd_breakdown,usd.breakdown);
      row.usd_coverage.covered++;
    }
  }
  return [...facts.values()];
}

function mergeMetrics(row:AccountRankingRow,metrics:AccountRankingRow,level:RankingDimension){
  if(metrics.last_active_ms!=null)
    row.last_active_ms=Math.max(row.last_active_ms??metrics.last_active_ms,metrics.last_active_ms);
  row.requests+=metrics.requests;
  if(metrics.accelerated_requests)row.accelerated_requests=(row.accelerated_requests??0)+metrics.accelerated_requests;
  if(level==='user'&&metrics.directory_requests)row.directory_requests=(row.directory_requests??0)+metrics.directory_requests;
  for(const k of counters){
    const value=metrics.tokens[k];
    row.tokens[k]=row.tokens[k]===null||value==null?null:(row.tokens[k]??0)+value;
  }
  row.usd_coverage.total+=metrics.requests;
  if(metrics.estimated_usd!=null){
    row.estimated_usd=(row.estimated_usd??0)+metrics.estimated_usd;
    if(metrics.usd_breakdown)row.usd_breakdown=addBreakdown(row.usd_breakdown,metrics.usd_breakdown);
    row.usd_coverage.covered+=metrics.usd_coverage.covered;
  }
}

// Store at most one aggregate per hour, directory, project and sender, including
// shared requests and both sides of a mid-hour reset. Never publish raw receipts.
function hourlyFacts(facts:Fact[]){
  const grouped=new Map<string,Fact>();
  for(const {project,user,metrics} of facts){
    if(!project.hour||!Number.isFinite(Date.parse(project.hour)))continue;
    const key=JSON.stringify([project.hour,project.key,project.cwd,user]);
    const prior=grouped.get(key);
    if(prior)mergeMetrics(prior.metrics,metrics,'user');
    else{
      if(grouped.size>=20000)return null;
      grouped.set(key,{project,user,metrics:structuredClone(metrics)});
    }
  }
  return [...grouped.values()];
}

function rank({account,offset=0,limit=usageReportPageSize,dimension,secondary,day}:CycleQuery,weekly:Weekly,facts:Fact[]){
  const period=day?{view:'day',date:day.date,start_ms:day.start_ms,end_ms:day.end_ms,checked_at:day.checked_at,timezone:day.timezone,
    observed:day.observed,report_generated_at:day.report_generated_at,quota_segments:day.quota_segments,cycle:null}:{view:'cycle',cycle:weekly?.cycle??null};
  const unavailable={...period,dimension,partial:true,rows:[],version:null,total_rows:0,next_offset:null};
  if(!day&&!weekly)return unavailable;
  const observed=day?day.observed:weekly!.cycle.used_percent;
  // Do not expand legacy view=cycle responses unless a dimension is requested.
  const levels:RankingDimension[]=dimension?rankingOrder(dimension):['project'];
  type Bucket={row:AccountRankingRow;directories?:Set<string>;children:Map<string|null,Bucket>};
  const groups=new Map<string|null,Bucket>();
  let count=0;
  for(const {project,user,metrics} of facts){
    const keys={project:project.key,user};
    let buckets=groups;
    for(const level of levels){
      const key=keys[level];
      let bucket=buckets.get(key);
      if(!bucket){
        if(++count>20000)return {...unavailable,overflow:true};
        const name=level==='project'?project.project_name:user??'未归属';
        const row:AccountRankingRow={name,requests:0,tokens:{},estimated_usd:null,usd_coverage:{covered:0,total:0},actual_quota:null};
        if(level==='user'&&user==null)row.unattributed=true;
        bucket={row,children:new Map()};
        buckets.set(key,bucket);
      }
      const {row}=bucket;
      buckets=bucket.children;
      if(day&&level==='project'&&!project.super_agent)(bucket.directories??=new Set()).add(project.cwd);
      mergeMetrics(row,metrics,level);
    }
  }
  // Allocate before sorting or pagination, regardless of when the meter ticked.
  let total=0;
  for(const {row} of groups.values())total+=row.estimated_usd??0;
  const denominator=day?.accountUsd===undefined?total:day.accountUsd??0;
  const mismatch=Math.abs(total-denominator)>1e-9*Math.max(1,denominator);
  let partial=!!(weekly?.partial||day?.partial||mismatch||observed==null||total<=0&&observed>0);
  function finish(buckets:Map<string|null,Bucket>):AccountRankingRow[]{
    const rows:AccountRankingRow[]=[];
    for(const {row,children,directories} of buckets.values()){
      if(directories?.size===1)row.cwd=directories.values().next().value;
      else if(directories)row.directory_count=directories.size;
      row.actual_quota=quotaShare(row.estimated_usd,denominator,observed);
      if(row.unattributed||row.tokens.total_tokens==null||row.usd_coverage.covered<row.requests)partial=true;
      if(children.size)row.children=finish(children);
      rows.push(row);
    }
    return rows.sort((a,b)=>(b.actual_quota??-1)-(a.actual_quota??-1)
      ||(b.estimated_usd??-1)-(a.estimated_usd??-1)||(b.tokens.total_tokens??-1)-(a.tokens.total_tokens??-1));
  }
  const rows=finish(groups);
  const version=createHash('sha256').update(JSON.stringify([account,period,levels,partial,rows])).digest('hex').slice(0,24);
  return {...period,dimension,secondary,partial,version,rows:rows.slice(offset,offset+limit),total_rows:rows.length,
    next_offset:offset+limit<rows.length?offset+limit:null};
}

type Ranking=ReturnType<typeof rank>;
type Orders=Record<string,Ranking>;
type DateIndex={day:RankingDay;signature:string;orders:Orders;hours?:Fact[]|null};
export type RankingIndex={dates:Record<string,DateIndex>;cycle:Orders};

type ActivityRow=UsageActivity & {date:string;cwd:string;hour?:string|null};

// Use the same verified receipts as the account ranking. An hour boundary
// from a historical rollup is not evidence of a request at that instant.
export function applyProjectActivity(index:RankingIndex,days:ActivityRow[],hours:ActivityRow[]){
  for(const rows of [days,hours]){
    let date:string|undefined;
    const activity=new Map<string,UsageActivity>();
    for(let i=0;i<rows.length;i++){
      const row=rows[i];
      if(date!==row.date){
        date=row.date;
        activity.clear();
        for(const {project,metrics} of index.dates[date]?.hours??[]){
          const key=rows===days?project.cwd:Date.parse(project.hour!)+'|'+project.cwd;
          const item=activity.get(key)??{};
          recordActivity(item,metrics.last_active_ms);
          activity.set(key,item);
        }
      }
      const key=rows===days?row.cwd:Date.parse(row.hour??'')+'|'+row.cwd;
      const timestamp=activity.get(key)?.last_active_ms;
      if(timestamp===row.last_active_ms)continue;
      // Reused rows also belong to the preceding immutable snapshot.
      const copy={...row};
      if(timestamp==null)delete copy.last_active_ms;
      else copy.last_active_ms=timestamp;
      rows[i]=copy;
    }
  }
}

function permutations(account:string,day:RankingDay|undefined,weekly:Weekly,facts:Fact[]){
  if(engine)return JSON.parse(engine.accountRankingOrders(JSON.stringify({account,day,weekly,facts}))) as Orders;
  const orders:Orders={};
  const query={account,day,limit:20000};
  if(!day)orders.flat=rank(query,weekly,facts);
  for(const dimension of rankingDimensions){
    const secondary=rankingOrder(dimension)[1];
    orders[dimension+secondary]=rank({...query,dimension,secondary},weekly,facts);
  }
  return orders;
}

// Split before aggregation so a project appearing on both sides has two
// independent trees. The full day still uses its own account denominator.
function dailyOrders(account:string,day:RankingDay,receipts:Iterable<Receipt>,directory:ReturnType<typeof usageDirectoryPresenter>,
  extra:Fact[]=[]){
  const segments=day.quota_segments;
  if(!segments?.length||segments.slice(1).some(s=>s.start_ms==null)){
    const facts=summarize(receipts,directory).concat(extra);
    return {facts,orders:permutations(account,day,null,facts)};
  }
  const buckets=segments.map(()=>[] as Receipt[]),undated:Receipt[]=[];
  for(const receipt of receipts){
    const time=receipt.at_ms;
    if(time==null){undated.push(receipt);continue;}
    let index=segments.length-1;
    while(index>0&&time<segments[index].start_ms!)index--;
    buckets[index].push(receipt);
  }
  const parts=buckets.map(bucket=>summarize(bucket,directory));
  for(const fact of extra){
    let index=segments.length-1;
    while(index>0&&fact.metrics.last_active_ms!<segments[index].start_ms!)index--;
    parts[index].push(fact);
  }
  const facts=parts.flat();
  if(undated.length)facts.push(...summarize(undated,directory));
  const orders=permutations(account,day,null,facts);
  const bySegment=segments.map((segment,index)=>permutations(account,{
    ...day,observed:segment.quota,accountUsd:undefined,quota_segments:undefined,
    partial:day.partial||!!segment.partial||!!undated.length,
  },null,parts[index]));
  for(const [key,order] of Object.entries(orders)){
    const views=bySegment.map(group=>group[key]);
    if(undated.length)order.partial=true;
    order.quota_segments=segments.map((segment,index)=>({...segment,rows:views[index].rows}));
    if(order.version)order.version=createHash('sha256').update(JSON.stringify([order.version,...views.map(v=>v.version)])).digest('hex').slice(0,24);
  }
  return {facts,orders,parts};
}

export type RankingReceipt={cwd:string;at:number;hour:string;sender:string|null;requests:number;
  metrics:Pick<AccountRankingRow,'tokens'|'estimated_usd'|'usd_breakdown'|'usd_coverage'>;
  customerName?:string;customer_key_id?:string|null};
export function buildRankingIndex(account:string,days:RankingDay[],previous?:RankingIndex,
  timings?:{historyMs:number},
  shared?:{receipts:(date:string)=>Iterable<RankingReceipt>;revisions?:Map<string,string>}):RankingIndex{
  const weekly=currentCycle(account),directory=usageDirectoryPresenter();
  const db=getDb(),dates:RankingIndex['dates']={};
  const cycleStart=weekly?.cycle.start_at;
  const start=Date.parse(cycleStart??''),end=Date.parse(weekly?.cycle.checked_at??'');
  function sharedFacts(date:string):Fact[]{
    if(!shared)return [];
    const facts:Fact[]=[];
    for(const {cwd,at,hour,sender,requests,metrics,customerName,customer_key_id} of shared.receipts(date)){
      const label=customerName?{cwd,project_name:customerName}:directory(cwd);
      const key=customerName?JSON.stringify(['customer',customer_key_id]):usageProjectKey(label);
      facts.push({project:{...label,key,hour,user:null},user:sender,
        metrics:{name:'',requests,last_active_ms:at,tokens:metrics.tokens,actual_quota:null,
          estimated_usd:metrics.estimated_usd,usd_breakdown:metrics.usd_breakdown,usd_coverage:metrics.usd_coverage}});
    }
    return facts;
  }
  const within=(f:Fact)=>f.metrics.last_active_ms!>=start&&f.metrics.last_active_ms!<=end;
  const sql=usesUsageDatabase(db);
  // The statistics index also receives delayed platform evidence. Invalidate
  // neighbouring local dates when a UTC receipt bucket changes.
  const evidence=new Map<number,string>();
  // A source cannot cross shards. Join locally before reducing the
  // per-day counts so SQLite never materializes the global source view.
  const historyStart=performance.now();
  const schemas=statisticsSchemas(db);
  if(sql){
    // A sender correction can leave counts, amounts and last activity
    // unchanged. Include the source, receipt version and live/retained owner.
    const sources=dailyStatement(db,schemas.map(schema=>`SELECT d.day,s.source,s.revision,hex(v.revision),
      d.requests,d.last_ms,t.id,t.created_by_user_id,t.project_id,
      (SELECT group_concat(h.owner_id) FROM session_tab_usage_sources h WHERE h.source=s.source)
      FROM ${schema}.statistics_daily d JOIN ${schema}.session_statistics_sources s USING(source)
      LEFT JOIN ${schema}.statistics_report_versions v USING(source)
      LEFT JOIN sessions t ON t.native_session_id=s.native_id AND t.agent_id=s.agent
        AND coalesce(t.agent_environment_id,'native')=s.environment
      WHERE s.agent='codex' AND s.environment=@account`).join(' UNION ALL ')+' ORDER BY 1,2,7');
    let date:number|undefined,hash=createHash('sha256');
    for(const row of sources.raw().iterate({account}) as Iterable<[number,...unknown[]]>){
      if(row[0]!==date){
        if(date!=null)evidence.set(date,hash.digest('hex'));
        date=row[0];
        hash=createHash('sha256');
      }
      hash.update(JSON.stringify(row));
    }
    if(date!=null)evidence.set(date,hash.digest('hex'));
  }else{
    const revisions=dailyStatement(db,`SELECT day,sum(n) n,sum(requests) requests,max(last) last FROM (
      ${schemas.map(schema=>`SELECT d.day,count(*) n,sum(d.requests) requests,max(d.last_ms) last
        FROM ${schema}.statistics_daily d JOIN ${schema}.session_statistics_sources s USING(source)
        WHERE s.agent='codex' AND s.environment=@account GROUP BY d.day`).join(' UNION ALL ')}
      ) GROUP BY day`);
    for(const row of revisions.iterate({account}) as Iterable<{day:number;n:number;requests:number;last:number}>)
      evidence.set(row.day,JSON.stringify([row.n,row.requests,row.last]));
  }
  // CSV identified a closed date by its content hash. On SQLite the
  // collector tracks local dates and the write triggers also cover repairs
  // to individual receipts, even if the monetary total stays unchanged.
  const dayVersions=new Map<string,string>();
  const windows=new Map<number,string>();
  if(sql&&days.length){
    for(const [day,revision] of db.prepare('SELECT day,revision FROM codex_usage_day_versions WHERE account=?')
      .raw().iterate(account) as Iterable<[string,string]>)dayVersions.set(day,revision);
    for(const [utc,version] of db.prepare(`SELECT CAST(hour/24 AS INTEGER),group_concat(hex(revision),'')
      FROM (SELECT hour,revision FROM usage_hours WHERE account=? ORDER BY hour) GROUP BY 1`)
      .raw().iterate(account) as Iterable<[number,string]>)windows.set(utc,createHash('sha256').update(version).digest('hex'));
  }
  const reusableSql=sql&&!db.prepare('SELECT 1 FROM codex_usage_conflicts WHERE account=? LIMIT 1').get(account);
  const context=createHash('sha256').update(JSON.stringify([rankingRulesVersion,usageRateVersion(),days[0]?.timezone,dayVersions.get('*'),
    db.prepare('SELECT name,path FROM projects ORDER BY id').all(),
    db.prepare('SELECT id,username FROM users ORDER BY id').all()])).digest('hex');
  // Preserve the full platform-session window even on small refreshes.
  // Restrict the expensive receipt join to the local dates being checked.
  const latest=days[0];
  const cutoff=latest?Date.parse(latest.checked_at):NaN;
  const openDate=latest?usageDay(cutoff,latest.timezone):'';
  // The ledger already uses the report timezone. Padding this intersection
  // by a UTC day would reprice yesterday whenever a zero-use window slides.
  const cycleFirst=weekly&&latest?usageDay(start,latest.timezone):'';
  const cycleLast=weekly&&latest?usageDay(end,latest.timezone):'';
  if(timings)timings.historyMs=performance.now()-historyStart;
  for(const day of days){
    const date=day.date,utc=Date.parse(date)/86400000;
    const prior=previous?.dates[date];
    const change=[evidence.get(utc-1),evidence.get(utc),evidence.get(utc+1)];
    const signature=JSON.stringify([context,dayVersions.get(date),shared?.revisions?.get(date),
      date>=openDate,day.observed,day.accountUsd,day.partial,change,
      windows.get(utc-1),windows.get(utc),windows.get(utc+1),day.quota_segments,reusableSql]);
    if(reusableSql&&date<openDate&&prior?.signature===signature){
      dates[date]={...prior,day};
      continue;
    }
    const daily=dailyOrders(account,day,ledgerReceipts(account,day,null),directory,sharedFacts(date));
    dates[date]={day,signature,orders:daily.orders,hours:hourlyFacts(daily.facts)};
  }
  const facts=weekly?summarize(ledgerReceipts(account,undefined,weekly),directory):[];
  if(weekly&&shared)for(const day of days)
    if(day.date>=cycleFirst&&day.date<=cycleLast)facts.push(...sharedFacts(day.date).filter(within));
  const index={dates,cycle:permutations(account,undefined,weekly,facts)};
  return index;
}

export function rankingPage(index:RankingIndex|undefined,query:CycleQuery,failed:boolean){
  const {day,dimension,secondary,offset=0,limit=usageReportPageSize}=query;
  if(day?.start_ms!=null&&day.end_ms!=null){
    const {start_ms,end_ms}=day;
    const facts=index?.dates[day.date]?.hours;
    if(facts===null)return {...rank(query,null,[]),overflow:true};
    if(facts)return rank(query,null,facts.filter(({project})=>{
      const at=Date.parse(project.hour!);
      return at>=start_ms&&at<=end_ms;
    }));
    return {...rank(query,null,[]),report_pending:!index&&!failed};
  }
  const orders=day?index?.dates[day.date]?.orders:index?.cycle;
  const key=dimension?dimension+rankingOrder(dimension)[1]:'flat';
  const view=orders?.[key];
  if(!view||view.cycle&&Date.parse(view.cycle.reset_at)<=Date.now())
    return {...rank(query,null,[]),report_pending:!index&&!failed};
  // Each segment contains a subset of the day's keys, so the day cursor
  // always covers every segment even when the ranking order differs.
  const refreshed=day?{checked_at:day.checked_at,report_generated_at:day.report_generated_at,
    quota_segments:view.quota_segments?.map(segment=>({...segment,rows:segment.rows?.slice(offset,offset+limit)}))}:{};
  return {...view,...refreshed,secondary,partial:view.partial||failed,rows:view.rows.slice(offset,offset+limit),
    next_offset:offset+limit<view.total_rows?offset+limit:null};
}

// Single-period reconciliation used by the independent ledger checks.
export function accountCycle(query:CycleQuery){
  const weekly=query.day?null:currentCycle(query.account);
  const facts=query.day||weekly?summarize(ledgerReceipts(query.account,query.day,weekly),usageDirectoryPresenter()):[];
  return rank(query,weekly,facts);
}
