import {createHash} from 'node:crypto';
import {subscriptionAlias} from './environments.js';
import {getDb} from '../../../db/index.js';
import {aggregateMetrics, recordActivity, type UsageActivity, type Metrics} from '../../../shared/account-metrics.js';
import {estimateUsageCredits, estimateUsageBreakdown, receiptUsdEstimate} from './usage-credits.js';
import {localHour} from './quota-ledger.js';
import {usageDay,usageTimezone} from './usage-time.js';
import type {UsageReport} from './usage-reports.js';
import type {usageDirectoryPresenter} from './account-usage.js';

const gatewayLabel='模型 API';
type Receipt={customer_key_id:string|null;at:number;cwd:string;sender:string|null;model:string|null;requests:number;tokens:string;estimate:string|null};
type Row=UsageReport['rows'][number];

export function subscriptionEstimate(row:Pick<Receipt,'estimate'|'model'>,tokens:Record<string,number|null>){
  return row.estimate?JSON.parse(row.estimate):receiptUsdEstimate(row.model,null,tokens);
}

function measure(row:Receipt){
  const tokens:Record<string,number|null>=JSON.parse(row.tokens);
  const usd=subscriptionEstimate(row,tokens);
  const credits=estimateUsageCredits(row.model,null,tokens,'subscription');
  return {model:row.model,tokens,actual_quota:null,
    estimated_usd:usd?.amount??null,usd_breakdown:usd?.breakdown,
    usd_coverage:{total:row.requests,covered:usd?row.requests:0},
    estimated_credits:credits,credit_coverage:{total:row.requests,covered:credits==null?0:row.requests},
    cost_breakdown:estimateUsageBreakdown(row.model,null,tokens,'subscription')??undefined};
}

// Lives for one read transaction. Resolve only the dates being rebuilt and
// share the exact same counters and costs with both ranking orders.
export function subscriptionReport(account:string,identity:string,zone:string,checked:string|null,prior?:string){
  const db=getDb();
  if(!checked||account.startsWith('provider:')||
    !db.prepare("SELECT 1 FROM sqlite_master WHERE name='subscription_receipts'").get())return;
  const cutoff=Date.parse(checked);
  const keys=new Map(db.prepare('SELECT id,name FROM customer_model_keys WHERE binding=? ORDER BY id')
    .raw().all('provider:'+subscriptionAlias(account)) as [string,string][]);
  const namesVersion=createHash('sha256').update(JSON.stringify([gatewayLabel,...keys])).digest('hex');
  const query=db.prepare(`SELECT r.customer_key_id,r.at,r.cwd,u.username sender,r.model,r.requests,r.tokens,r.estimate
    FROM subscription_receipts r LEFT JOIN users u ON u.id=r.actor
    WHERE r.account=? AND r.identity=? AND r.at>=? AND r.at<? ORDER BY r.at`);
  // The journal is append-only. A late receipt invalidates the exact local
  // day of the request. Keep the cursor before any not-yet-visible record.
  const saved=prior?JSON.parse(prior):null;
  const reuse=saved&&saved.zone===zone&&saved.identity===identity&&saved.cutoff<=cutoff;
  const revisions=new Map<string,number>(reuse?saved.days:[]);
  let cursor=reuse?saved.cursor:0;
  let deferred=false;
  const versions=db.prepare(`SELECT seq,at FROM subscription_receipts
    WHERE account=? AND identity=? AND seq>? ORDER BY seq`);
  for(const {seq,at} of versions.iterate(account,identity,cursor) as Iterable<{seq:number;at:number}>){
    if(at>cutoff){deferred=true;continue;}
    if(!deferred)cursor=seq;
    revisions.set(usageDay(at,zone),seq);
  }
  if(!revisions.size)return;
  const hour=localHour(zone),local=zone===usageTimezone();
  function* receipts(date:string){
    if(!revisions.has(date))return;
    const midnight=Date.parse(date);
    const next=new Date(midnight+86400000).toISOString().slice(0,10);
    const first=local?Date.parse(date+'T00:00:00'):midnight-86400000;
    const last=local?Date.parse(next+'T00:00:00'):midnight+172800000;
    for(const row of query.iterate(account,identity,first,Math.min(cutoff+1,last)) as Iterable<Receipt>){
      if(usageDay(row.at,zone)!==date)continue;
      // A synthetic report label never creates a platform user or a filesystem path.
      const forwarded=row.customer_key_id!=null||row.cwd==='客户 API'&&row.sender==null;
      const name=forwarded?keys.get(row.customer_key_id??''):undefined;
      yield {...row,sender:forwarded?'agents':row.sender,
        cwd:name?gatewayLabel+'/'+encodeURIComponent(name):forwarded?gatewayLabel:row.cwd,
        customerName:forwarded?name??'未识别的 Key':undefined,
        metrics:measure(row),hour:hour(row.at)};
    }
  }
  function append(day:UsageReport,hourly:UsageReport,changed:Set<string>|undefined,
                  directory:ReturnType<typeof usageDirectoryPresenter>,limit:number){
    const merge=usageMerger(day,hourly,directory,limit);
    for(const date of revisions.keys()){
      if(changed&&!changed.has(date))continue;
      const groups=new Map<string,Group>();
      for(const row of receipts(date)){
        for(const bucket of ['',row.hour]){
          const key=JSON.stringify([row.cwd,bucket]);
          const group=groups.get(key)??{cwd:row.cwd,customerName:row.customerName,hour:bucket,models:new Map<string|null,Metrics>()};
          const old=group.models.get(row.model);
          group.models.set(row.model,old?aggregateMetrics([old,row.metrics]):row.metrics);
          groups.set(key,group);
        }
      }
      for(const group of groups.values())merge.add(date,group);
    }
    merge.finish();
  }
  const versionsByDay=new Map([...revisions].map(([date,seq])=>[date,seq+'-'+namesVersion]));
  return {receipts,append,revisions:versionsByDay,checkpoint:JSON.stringify({zone,identity,cutoff,cursor,days:[...revisions]})};
}
export type SubscriptionReport=ReturnType<typeof subscriptionReport>;

type Group=UsageActivity & {cwd:string;customerName?:string;hour:string;models:Map<string|null,Metrics>};
export function usageMerger(day:UsageReport,hourly:UsageReport,directory:ReturnType<typeof usageDirectoryPresenter>,limit:number){
  const positions=new Map<string,number>();
  for(const report of [day,hourly])report.rows.forEach((row,index)=>{
    positions.set(JSON.stringify([row.date,row.cwd,('hour' in row&&row.hour)||'']),index);
  });
  function add(date:string,group:Group){
    const report=group.hour?hourly:day;
    const rows:Row[]=report.rows;
    const label=group.customerName?{cwd:group.cwd,project_name:group.customerName}:directory(group.cwd);
    const key=JSON.stringify([date,label.cwd,group.hour]);
    const index=positions.get(key)??-1;
    const old=rows[index];
    for(const model of old?.models??[]){
      const extra=group.models.get(model.model);
      group.models.set(model.model,extra?aggregateMetrics([model,extra]):model);
    }
    const models=[...group.models].map(([model,values])=>({...values,model,actual_quota:null}));
    const totals=aggregateMetrics(models);
    const next={...label,...totals,date,models,...group.hour?{hour:group.hour,requests:totals.usd_coverage!.total}:{}};
    const activity:UsageActivity={};
    recordActivity(activity,old?.last_active_ms);
    recordActivity(activity,group.last_active_ms);
    Object.assign(next,activity);
    if(index>=0)rows[index]=next as Row;
    else positions.set(key,rows.push(next as Row)-1);
  }
  function finish(){
    for(const report of [day,hourly]){
      const rows:Row[]=report.rows;
      rows.sort((a,b)=>b.date.localeCompare(a.date)||String('hour' in b?b.hour:'').localeCompare(String('hour' in a?a.hour:''))||a.cwd.localeCompare(b.cwd));
      if(rows.length>limit){report.partial=true;rows.length=limit;}
    }
  }
  return {add,finish};
}
