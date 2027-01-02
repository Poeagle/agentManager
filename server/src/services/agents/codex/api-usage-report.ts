import {receiptDimensions,receiptCostBreakdown,tokenColumns} from '../../../db/statistics-storage.js';
import {apiUsageHistory,type UsageWindow} from '../api-usage-history.js';
import {registerUsageLedger,ledgerMatch} from './usage-sources.js';
import {unindexedGatewayReceipt} from '../gateway-receipts.js';
import {getDb} from '../../../db/index.js';
import {aggregateMetrics,recordActivity,type UsageActivity,type Metrics} from '../../../shared/account-metrics.js';
import {providerSources,providerUsageIncomplete,readProviderUsage} from '../../provider-usage.js';
import {keyInventory} from '../api-keys.js';
import type {AgentCostEstimate} from '../types.js';
import {usageDirectoryPresenter} from './account-usage.js';
import {localHour} from './quota-ledger.js';
import {cachedEngineBalance} from './engine-balance.js';
import {priceRepairBatchSize,yieldPriceRepair} from '../session-fact-values.js';
import {codexApiEstimate,codexApiPricing} from './statistics-cost.js';
import {usageDay} from './usage-time.js';
import {usageMerger} from './subscription-report.js';
import type {UsageReport} from './usage-reports.js';
import type {RankingReceipt} from './account-cycle.js';

type Receipt={sender:string|null;account:string;at:number;cwd:string;model:string|null;tokens:string;requests:number;estimate:string|null};

// Resolve each original binding independently, even in a merged wallet.
function receiptPricer(){
  const prices=new Map<string,ReturnType<typeof codexApiPricing>>();
  return (row:Receipt,tokens:Metrics['tokens'])=>{
    if(row.estimate)return JSON.parse(row.estimate) as AgentCostEstimate;
    // Legacy turn totals lack individual request sizes and model identities.
    if(!row.model||row.requests!==1)return null;
    if(!prices.has(row.account))prices.set(row.account,codexApiPricing(row.account));
    const price=prices.get(row.account);
    if(!price)return null;
    const cost=codexApiEstimate(price,price.provider,row.model,null,new Date(row.at).toISOString(),tokens);
    return cost.complete?cost:null;
  };
}

export async function repairApiReceipts(signal:AbortSignal){
  const {repairSettlementModels}=await import('./subscription-usage.js');
  await repairSettlementModels(signal);
  const db=getDb();
  if(!db.prepare("SELECT 1 FROM sqlite_master WHERE name='subscription_receipts'").get())return 0;
  const read=db.prepare(`SELECT seq,account,at,model,tokens,requests,estimate FROM subscription_receipts
    WHERE seq>? AND identity='api' AND estimate IS NULL AND requests=1 AND model IS NOT NULL
    ORDER BY seq LIMIT ${priceRepairBatchSize}`);
  const save=db.prepare('UPDATE subscription_receipts SET estimate=? WHERE seq=? AND estimate IS NULL');
  const price=receiptPricer();
  const starts=new Map<string,number>();
  let cursor=0,changed=0;
  while(!signal.aborted){
    starts.clear();
    const rows=read.all(cursor) as (Receipt & {seq:number})[];
    const updates=rows.flatMap(row=>{
      cursor=row.seq;
      const route=row.account.slice('provider:'.length);
      if(!starts.has(route))starts.set(route,apiUsageHistory([route]).starts.get(route)??0);
      if(row.at<starts.get(route)!)return [];
      const cost=price(row,JSON.parse(row.tokens));
      return cost?[{seq:row.seq,estimate:JSON.stringify(cost)}]:[];
    });
    db.transaction(()=>{
      for(const row of updates)changed+=save.run(row.estimate,row.seq).changes;
    })();
    if(rows.length<priceRepairBatchSize)break;
    await yieldPriceRepair(updates.length>0);
  }
  return changed;
}

export function claudeEnvironment(route:string){
  return 'claude-provider:'+(route.startsWith('_claude_')?route.slice(8):'_codex_'+route);
}

// A rotation may split an hour. Use the original receipt and its recorded
// tariff, never a current model price or an entire hourly bucket.
export function* windowReceipts(window:UsageWindow,agent:'codex'|'claude',onGap:(at:number)=>void){
  const {route,from,until}=window;
  const db=registerUsageLedger(getDb());
  const codex=agent==='codex';
  const account=route==='native'?route:'provider:'+route;
  const environment=codex?account:claudeEnvironment(route);
  const sources=providerSources(db,{agent,environments:JSON.stringify([environment])});
  if(!sources.length)return;
  const rows=db.prepare(`SELECT r.request_id id,r.at_ms at,r.amount,r.tool_calls tools,r.details,${tokenColumns.map(k=>'r.'+k)},
      t.shape->>'$.dimensions.model' model,t.shape->>'$.cost.unit' unit,
      ${codex?'l.cwd AS cwd, l.event_id IS NOT NULL':'NULL AS cwd, 1'} AS verified
    FROM session_statistics_sources s CROSS JOIN statistics_receipts r USING(source)
    JOIN statistics_templates t ON t.id=r.template
    ${codex?`LEFT JOIN codex_usage_records l ON ${ledgerMatch()} AND l.provider=@route`:''}
    WHERE s.source=@source AND r.at_ms>=@from AND r.at_ms<@until AND r.inherited IS NOT 1
      AND t.shape->>'$.cost.basis'='api'`);
  for(const source of sources){
    for(const row of rows.iterate({source:source.source,from,until,account,route}) as Iterable<{
      id:string;at:number;model:string|null;cwd:string|null;verified:number;tools:number;details:Buffer;unit:string;amount:number|null
    } & Record<string,unknown>>){
      if(!row.verified){onGap(row.at);continue;}
      const tokens=Object.fromEntries(tokenColumns.map(k=>[k,row[k] as number|null]));
      const cost= row.unit==='USD'||row.unit==='CNY' ? {unit:row.unit,amount:row.amount,
        basis:'api' as const,complete:row.amount!=null,breakdown:receiptCostBreakdown(row.details)}:null;
      const meta=source as typeof source & {native_id?:string;binding_tab?:string};
      yield {origin:source.platform?'平台内':'平台外',tools:row.tools,...receiptDimensions(row.details),source:source.source,id:row.id,session:meta.native_id,agent:meta.binding_tab,project:source.project??undefined,at:row.at,cwd:row.cwd??source.cwd??'',model:row.model,tokens,cost};
    }
  }
}

// Codex is already in the base report. A Claude bridge receipt supplements
// the native projection only until its matching message has been indexed.
export function appendApiUsage(ids:string[],day:UsageReport,hourly:UsageReport,limit:number,recovered:Record<string,number>={},
  ranking?:Map<string,RankingReceipt[]>){
  const accounts=new Set(ids.filter(id=>id.startsWith('provider:')));
  if(ids.includes('native')&&cachedEngineBalance('native').auth_mode==='api')accounts.add('provider:native');
  if(!accounts.size)return;
  const db=getDb();
  for(const group of keyInventory().all){
    if(!group.some(key=>accounts.has('provider:'+key.route)))continue;
    for(const key of group)accounts.add('provider:'+key.route);
  }
  const routes=[...accounts].map(id=>id.slice('provider:'.length));
  const {starts,closed}=apiUsageHistory(routes);
  const environments=ranking?[]:routes.filter(route=>!starts.has(route)).map(claudeEnvironment);
  const hourAt=localHour(day.timezone);
  const groups=new Map<string,UsageActivity & {date:string;hour:string;cwd:string;models:Map<string|null,Metrics>}>();
  const currency=('api_pricing' in hourly&&hourly.api_pricing?.currency)||codexApiPricing([...accounts][0])?.unit||'USD';
  // Only source failures and truncation affect the entire snapshot. Keep
  // receipt gaps on the same local hour as the corresponding project row.
  const partialHours=new Set<string>();
  let partial=false,rankingCount=0;
  function add(hour:string,cwd:string,model:string|null,tokens:Metrics['tokens'],requests:number,
    cost:AgentCostEstimate|null,covered=cost?.amount!=null?requests:0,at?:number,valid=requests,sender:string|null=null){
    const date=hour.slice(0,10);
    const usd=cost?.unit==='USD'?cost:null;
    const billed=cost?.unit===currency?cost:null;
    const metrics={tokens,estimated_usd:usd?.amount??null,usd_breakdown:usd?.breakdown,
      usd_coverage:{total:requests,covered:usd?covered:0},credit_coverage:{total:requests,covered:0},
      api_cost:{amount:billed?.amount??null,coverage:{total:requests,covered:billed?covered:0},breakdown:billed?.breakdown}};
    if(ranking&&at!=null){
      if(++rankingCount>limit)throw Error('Subscription ranking receipt limit exceeded');
      const entries=ranking.get(date)??[];
      entries.push({at,hour,cwd,sender,requests,metrics});
      ranking.set(date,entries);
    }
    const incomplete=!cwd||billed?.amount==null||covered<requests||valid<requests||tokens.total_tokens==null;
    for(const bucket of ['',hour]){
      const key=JSON.stringify([date,cwd,bucket]);
      let group=groups.get(key);
      if(!group){
        if(groups.size>=limit*2){partial=true;continue;}
        group={date,hour:bucket,cwd,models:new Map()};
        groups.set(key,group);
      }
      if(bucket&&incomplete)partialHours.add(hour);
      recordActivity(group,at);
      const previous=group.models.get(model);
      group.models.set(model,previous?aggregateMetrics([previous,metrics]):metrics);
    }
  }
  function countRecovered(at:number,requests:number){
    const date=hourAt(at).slice(0,10);
    recovered[date]=(recovered[date]??0)+requests;
  }
  const cutoff=ranking&&day.checked_at?Date.parse(day.checked_at)+1:Number.MAX_SAFE_INTEGER;
  const current=routes.map(route=>({route,from:starts.get(route)??0,until:cutoff}));
  if(db.prepare("SELECT 1 FROM sqlite_master WHERE name='subscription_receipts'").get()){
    const price=receiptPricer();
    const rows=db.prepare(`SELECT account,at,cwd,model,tokens,requests,estimate,
      ${ranking?'(SELECT username FROM users WHERE id=j.actor)':'NULL'} sender FROM subscription_receipts j
      WHERE account=? AND identity='api' AND at>=? AND at<? AND ${unindexedGatewayReceipt} ORDER BY at DESC`);
    for(const {route,from,until} of [...current,...closed]){
      for(const row of rows.iterate('provider:'+route,from,until) as Iterable<Receipt>){
        const tokens=JSON.parse(row.tokens);
        const historical=until!==cutoff;
        if(historical)countRecovered(row.at,row.requests);
        const cost=historical&&!row.estimate?null:price(row,tokens);
        add(hourAt(row.at),row.cwd,row.model,tokens,row.requests,cost,undefined,row.at,row.requests,row.sender);
      }
    }
  }
  for(const window of [...closed,...current.filter(item=>ranking||item.from>0)]){
    const agents=window.until===cutoff?['claude'] as const:['codex','claude'] as const;
    for(const agent of agents){
      for(const row of windowReceipts(window,agent,at=>partialHours.add(hourAt(at)))){
        if(window.until!==cutoff)countRecovered(row.at,1);
        add(hourAt(row.at),row.cwd,row.model,row.tokens,1,row.cost,undefined,row.at);
      }
    }
  }
  if(db.prepare("SELECT 1 FROM session_statistics_sources WHERE agent='claude' AND environment IN (SELECT value FROM json_each(?)) LIMIT 1")
    .get(JSON.stringify(environments))){
    const claude=readProviderUsage(db,'claude',environments,'hour');
    partial ||= providerUsageIncomplete(claude.initialized,claude.sources)||!!claude.inventory?.failed;
    for(const row of claude.rows){
      if(!row.hour){partial=true;continue;}
      const {amount,coverage,breakdown}=row.api_cost;
      const units=Object.keys(row.units);
      const unit=units.length===1?units[0]:undefined;
      add(hourAt(Date.parse(row.hour)),row.cwd,row.models[0].model,row.tokens,coverage.total,
        unit==='USD'||unit==='CNY'?{unit,amount,breakdown,basis:'api',complete:coverage.covered===coverage.total}:null,
        coverage.covered,undefined,row.valid);
    }
  }
  if(groups.size){
    const merge=usageMerger(day,hourly,usageDirectoryPresenter(),limit);
    for(const group of groups.values())merge.add(group.date,group);
    merge.finish();
  }
  const gaps=[...partialHours];
  // A Key used by Codex alone still needs API pricing on its daily report.
  for(const report of [day,hourly]){
    report.partial ||= partial;
    if(groups.size){
      report.partial ||= !report.initialized;
      report.initialized=true;
      report.checked_at??=new Date().toISOString();
    }
    const timezone=('api_pricing' in report&&report.api_pricing?.timezone)||report.timezone;
    const date=usageDay(Date.now(),timezone);
    const todayRows=report.rows.filter(row=>row.date===date);
    const cost=aggregateMetrics(todayRows).api_cost;
    if(cost?.coverage.covered){
      const total=todayRows.reduce((sum,row)=>sum+row.usd_coverage.total,0);
      const today={...cost,coverage:{...cost.coverage,total},date,
        partial:report.partial||cost.coverage.covered<total||gaps.some(hour=>hour.startsWith(date))};
      Object.assign(report,{api_pricing:{currency,timezone,today}});
    }
  }
  return gaps.length?gaps:undefined;
}
