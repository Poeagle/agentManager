import {engine} from '../usage-native.js';
import type {QuotaSegment} from '../../../shared/account-metrics.js';
import {accountIndex} from '../../../db/account-index.js';
import {getDb} from '../../../db/index.js';
import {quotaBatches,validQuotaPair,type QuotaEvent,type QuotaSample} from './quota-allocation.js';
import {usageDay} from './usage-time.js';
import {estimateUsageUsd,usdReferenceRateDate,usageRateVersion} from './usage-credits.js';

type Interval = {
  start:string; end:string; reset:number; change:number|null; reason:string|null;
  rateVersion:string; weight:number|null; hours:[string,number][]; rate:string;
};

export function initQuotaLedger(db:ReturnType<typeof getDb>=getDb()){
  db.exec(`CREATE TABLE IF NOT EXISTS codex_usage_intervals(
    account TEXT, identity TEXT, end TEXT, start TEXT, data TEXT NOT NULL,
    PRIMARY KEY(account,identity,end)) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS codex_interval_start ON codex_usage_intervals(account,identity,start);
    CREATE INDEX IF NOT EXISTS codex_pending_intervals ON codex_usage_intervals(account,identity,start)
      WHERE json_extract(data,'$.reason')='pending';
    CREATE INDEX IF NOT EXISTS codex_usage_at ON codex_usage_records(account,julianday(at)) WHERE at IS NOT NULL;`);
}

export function localHour(timezone:string){
  const formatter=new Intl.DateTimeFormat('en-CA',{timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',hourCycle:'h23',timeZoneName:'longOffset'});
  return (time:number)=>{
    const p=Object.fromEntries(formatter.formatToParts(time).map(part=>[part.type,part.value]));
    return p.year+'-'+p.month+'-'+p.day+'T'+p.hour+':00:00'+(p.timeZoneName==='GMT'?'+00:00':p.timeZoneName.replace('GMT',''));
  };
}

// A moving deadline at zero is distinguishable from a decrease. Neither
// proves that the two samples cover the same window, so both remain gaps.
function windowReason(before:Pick<QuotaSample,'used'|'reset_at'>,after:Pick<QuotaSample,'used'|'reset_at'>){
  if(after.used<before.used)return 'rollback';
  if(before.used===0&&after.used===0&&after.reset_at>before.reset_at+1)return 'zero_shift';
  return 'window';
}

export function* computeIntervals(samples:QuotaSample[],events:Iterable<QuotaEvent>,covered:string|null,timezone:string){
  const hour=localHour(timezone);
  const rate=usdReferenceRateDate(),rateVersion=usageRateVersion();
  for(const {before,after,start,end,batch} of quotaBatches(samples,events)){
    const valid=validQuotaPair(before,after,start,end);
    const change=valid?after.used-before.used:null;
    const item:Interval={start:before.checked_at,end:after.checked_at,reset:after.reset_at,change,rate,rateVersion,weight:null,reason:null,hours:[]};
    if(change===null){
      item.reason=before.email!==after.email?'identity':end-start>900000?'gap':windowReason(before,after);
      yield item;continue;
    }
    if(!covered||!(Date.parse(covered)>=end))item.reason='pending';
    else if(!batch.length)item.reason='no_receipt';
    if(engine&&!item.reason){
      const prices=batch.map(e=>[e.hour,e.estimatedUsd??estimateUsageUsd(e.model,e.tier,JSON.parse(e.tokens))]);
      const result=JSON.parse(engine.intervalWeights(JSON.stringify(prices),change)) as Pick<Interval,'hours'|'weight'>|null;
      if(result){yield {...item,...result};continue;}
      item.reason='unknown_weight';
    }
    const weights=new Map<string,number>();
    let total=0;
    if(!item.reason)for(const e of batch){
      const value=e.estimatedUsd??estimateUsageUsd(e.model,e.tier,JSON.parse(e.tokens));
      if(value==null||!Number.isFinite(value)||value<0||!e.hour){item.reason='unknown_weight';break;}
      const key=e.hour;
      total+=value;
      weights.set(key,(weights.get(key)??0)+value);
    }
    if(!item.reason&&total<=0)item.reason='unknown_weight';
    if(!item.reason)item.weight=total;
    const hours=new Map<string,number>();
    if(!item.reason)for(const [h,weight] of weights)hours.set(h,weights.size===1?change:change*weight/total);
    // Unknown placement is recorded once at the observation endpoint.
    if(!hours.size)hours.set(hour(end),change);
    item.hours=[...hours];
    yield item;
  }
}

function* timed(account:string,first:string,last:string,timezone:string):Generator<QuotaEvent>{
  const db=getDb();
  const native=db.prepare(`SELECT at,day,hour,cwd,model,tier,tokens FROM codex_usage_dedup_events
    WHERE account=? AND (account<>'native' OR provider IS NOT 'native') AND day BETWEEN ? AND ?
      AND at IS NOT NULL AND julianday(at)>julianday(?) AND julianday(at)<=julianday(?)
    ORDER BY julianday(at)`).iterate(account,usageDay(Date.parse(first),timezone),usageDay(Date.parse(last),timezone),first,last) as IterableIterator<QuotaEvent>;
  if(!account.startsWith('provider:')||!db.prepare("SELECT 1 FROM sqlite_master WHERE name='subscription_receipts'").get()){
    yield* native;
    return;
  }
  // A bridge request is recorded once in this journal even after Claude indexes
  // the reply. Merge chronologically so a minute crossing midnight splits correctly.
  const gateway=db.prepare(`SELECT at,cwd,model,tokens,
    CASE WHEN estimate->>'$.unit'='USD' THEN estimate->>'$.amount' END estimatedUsd
    FROM subscription_receipts WHERE account=? AND identity='api' AND at>? AND at<=? ORDER BY at`)
    .iterate(account,Date.parse(first),Date.parse(last)) as Iterable<{at:number;cwd:string;model:string|null;tokens:string;estimatedUsd:number|null}>;
  const hourAt=localHour(timezone);
  let next=native.next();
  try{
    for(const row of gateway){
      while(!next.done&&Date.parse(next.value.at)<=row.at){
        yield next.value;
        next=native.next();
      }
      const hour=hourAt(row.at);
      yield {...row,at:new Date(row.at).toISOString(),day:hour.slice(0,10),hour,tier:null,estimatedUsd:row.estimatedUsd??undefined};
    }
    while(!next.done){yield next.value;next=native.next();}
  }finally{native.return?.();}
}

// Reopen the first affected pair, including the sample immediately before a
// late receipt. Never age an endpoint out until its adjoining pair is durable.
export function publishQuotaIntervals(account:string,timezone:string,dirty?:string,onUpgrade?:(firstDay:string)=>void){
  const db=getDb();
  if(!db.prepare("SELECT 1 FROM pragma_table_list WHERE name='codex_quota_samples'").get())return;
  const source=db.prepare('SELECT identity FROM codex_account_status WHERE account=?').pluck().get(account) as string|undefined;
  const ledgerSource=db.prepare('SELECT identity FROM codex_usage_sources WHERE account=?').pluck().get(account);
  if(!source||ledgerSource&&ledgerSource!==source)return;
  const boundary=db.prepare('SELECT started_at FROM codex_usage_scan_boundary WHERE account=?').pluck().get(account) as string|undefined;
  const last=db.prepare('SELECT max(end) FROM codex_usage_intervals WHERE account=? AND identity=?').pluck().get(account,source) as string|null;
  const pending=db.prepare("SELECT min(start) FROM codex_usage_intervals WHERE account=? AND identity=? AND json_extract(data,'$.reason')='pending'").pluck().get(account,source) as string|null;
  // The last row is replaced in the final page. An interrupted upgrade
  // therefore retries from the retained baseline. Keep older archives intact.
  const upgrade=last && db.prepare("SELECT data->>'$.rateVersion' FROM codex_usage_intervals WHERE account=? AND identity=? AND end=?").pluck().get(account,source,last)!==usageRateVersion();
  let from=upgrade?null:pending??last;
  if(dirty&&from){
    // A request at the exact sample time belongs to the pair ending
    // there. Include its strictly earlier endpoint, even across midnight.
    const first=accountIndex(db.name)&&dirty!=='0001-01-01'
      ?db.prepare(`SELECT min(first_at) FROM account_ram.changed WHERE account=? AND day<>''
        HAVING min(day)=?`).pluck().get(account,dirty) as string|undefined:undefined;
    const before=first?db.prepare(`SELECT max(checked_at) FROM codex_quota_samples
      WHERE account=? AND identity=? AND checked_at<?`).pluck().get(account,source,first) as string|null:null;
    const prior=before??new Date(Date.parse(dirty+'T00:00:00Z')-86400000).toISOString();
    if(prior<from)from=prior;
  }
  const samples=db.prepare(`SELECT checked_at,reset_at,email,used FROM codex_quota_samples
    WHERE account=? AND identity=? AND checked_at>=? ORDER BY checked_at`).all(account,source,from??'') as QuotaSample[];
  if(samples.length<2)return;
  if(upgrade)onUpgrade?.(usageDay(Date.parse(samples[0].checked_at),timezone));
  const save=db.prepare('INSERT OR REPLACE INTO codex_usage_intervals VALUES(?,?,?,?,?)');
  const commit=db.transaction((batch:Interval[])=>{
    for(const item of batch)save.run(account,source,item.end,item.start,JSON.stringify(item));
  });
  for(let i=0;i<samples.length-1;i+=512){
    const page=samples.slice(i,i+513);
    const events=timed(account,page[0].checked_at,page.at(-1)!.checked_at,timezone);
    commit([...computeIntervals(page,events,boundary??null,timezone)]);
  }
}

export function quotaSummary(account:string,timezone:string,source:string,readSamples:QuotaSample[]|(()=>QuotaSample[]),covered:string|null,
  legacy:unknown[][]=[],cutoff?:string|null,cachePrefix=false){
  const date=cutoff?usageDay(Date.parse(cutoff),timezone):null;
  const clock=date?new Intl.DateTimeFormat('en-GB',{timeZone:timezone,hour:'2-digit',minute:'2-digit',hourCycle:'h23'}):null;
  const segments:QuotaSegment[]=clock?[{start:'00:00',end:clock.format(Date.parse(cutoff!)),quota:null}]:[];
  const db=getDb(),hours=new Map<string,number>();
  const gap_reasons={identity:0,gap:0,zero_shift:0,rollback:0,window:0};
  const unallocated_reasons={identity:0,pending:0,no_receipt:0,unknown_weight:0};
  // Older intervals stored a single 'window' category. Refine it only
  // while both original samples are available, without rewriting history.
  const original=db.prepare("SELECT 1 FROM pragma_table_list WHERE name='codex_quota_samples'").get()
    ?db.prepare('SELECT used,reset_at FROM codex_quota_samples WHERE account=? AND identity=? AND checked_at=?')
    :null;
  const sample=(at:string)=>original?.get(account,source,at) as Pick<QuotaSample,'used'|'reset_at'>|undefined;
  let identity_changes=0;
  let start:string|null=null,end:string|null=null,gaps=0,unallocated=0,seconds=0,observed=0;
  // Archived samples without an active window predate non-weekly collection.
  const active=clock&&db.prepare("SELECT 1 FROM sqlite_master WHERE name='codex_account_status'").get()
    ?db.prepare(`SELECT data->>'$.quota.resetsAt' reset, data->>'$.quota.windowDurationMins' minutes
      FROM codex_account_status WHERE account=? AND identity=?`).get(account,source) as {reset:number;minutes:number}|undefined
    :undefined;
  let lastDeadline:number|undefined;
  let priorDeadline:number|undefined;
  function add(item:Interval){
    const beforeDeadline=lastDeadline;
    lastDeadline=item.reset;
    end=item.end;start??=item.start;
    if(item.change===null){
      gaps++;
      // The new deadline identifies the reset even mid-hour. A
      // rollback alone, or a moving deadline at zero, is not evidence.
      const minutes=active?.minutes&&Math.abs(active.reset-item.reset)<=1?active.minutes:10080;
      const reset=(item.reset-minutes*60)*1000;
      // The provider can keep reporting the old week for several polls.
      // Only a new deadline can backdate a split beyond the latest pair.
      const previousDeadline=beforeDeadline??(clock?sample(item.start)?.reset_at:undefined);
      const advanced=previousDeadline!=null&&item.reset>previousDeadline+1;
      // An isolated zero can temporarily advertise a new week. If the old
      // deadline returns, remove that boundary without bridging the gap.
      if(priorDeadline!=null&&Math.abs(item.reset-priorDeadline)<=1&&item.end<=cutoff!){
        const transient=segments.pop()!;
        const previous=segments.at(-1)!;
        previous.end=transient.end;
        previous.partial=true;
        if(transient.quota!=null)previous.quota=(previous.quota??0)+transient.quota;
        priorDeadline=undefined;
      }else if(clock && item.reason!=='zero_shift' && item.reason!=='identity' &&
         (reset>Date.parse(item.start)||advanced) && reset>(segments.at(-1)?.start_ms??0) &&
         reset<=Date.parse(item.end) && reset<=Date.parse(cutoff!) &&
         usageDay(reset,timezone)===date){
        const time=clock.format(reset);
        if(time!=='00:00'){
          const previous=segments.at(-1)!;
          priorDeadline=previousDeadline;
          segments.push({start:time,end:previous.end,start_ms:reset,quota:null});
          previous.end=time;
        }
      }else if(date && item.end<=cutoff! && usageDay(Date.parse(item.end),timezone)===date){
        segments.at(-1)!.partial=true;
      }
      let reason=item.reason;
      if(reason==='window'){
        const before=sample(item.start),after=sample(item.end);
        if(before&&after)reason=windowReason(before,after);
      }
      if(reason==='identity')identity_changes++;
      gap_reasons[reason==='gap'||reason==='identity'||reason==='zero_shift'||reason==='rollback'?reason:'window']++;
      return;
    }
    seconds+=(Date.parse(item.end)-Date.parse(item.start))/1000;
    observed+=item.change;
    if(item.reason!=='pending')for(const [hour,value] of item.hours){
      hours.set(hour,(hours.get(hour)??0)+value);
      if(date&&hour.startsWith(date)){
        const current=segments.at(-1)!;
        current.quota=(current.quota??0)+value;
      }
    }
    if(item.reason){
      unallocated+=item.change;
      const reason=item.reason==='pending'||item.reason==='no_receipt'?item.reason:'unknown_weight';
      unallocated_reasons[reason]+=item.change;
    }
  }
  // Keep the historical checkpoint and one recent checkpoint per account.
  // Trigger invalidation covers both sides of edits. A correction today
  // can discard the recent slot without forcing all older days to replay.
  let before='';
  if(cachePrefix&&date&&clock&&accountIndex(db.name)){
    const history=new Date(Date.parse(date)-86400000).toISOString();
    const recent=new Date(Math.floor(Date.parse(cutoff!)/300000)*300000-300000).toISOString();
    const saved=db.prepare(`SELECT before,body FROM account_ram.quota_prefix
      WHERE account=? AND identity=? AND zone=? AND day=? AND before<=? ORDER BY before DESC LIMIT 1`)
      .get(account,source,timezone,date,recent) as {before:string;body:string}|undefined;
    if(saved){
      before=saved.before;
      const prefix=JSON.parse(saved.body);
      ({start,end,gaps,unallocated,seconds,observed,identity_changes,lastDeadline,priorDeadline}=prefix);
      Object.assign(gap_reasons,prefix.gap_reasons);
      Object.assign(unallocated_reasons,prefix.unallocated_reasons);
      for(const [hour,value] of prefix.hours)hours.set(hour,value);
      const until=segments[0].end;
      segments.splice(0,1,...prefix.segments);
      segments.at(-1)!.end=until;
    }
    for(const [slot,limit] of [history,recent].entries()){
      if(limit<=before)continue;
      const old=db.prepare('SELECT data FROM codex_usage_intervals WHERE account=? AND identity=? AND end>=? AND end<? ORDER BY end');
      for(const value of old.pluck().iterate(account,source,before,limit))add(JSON.parse(value as string));
      before=limit;
      const body=JSON.stringify({start,end,gaps,unallocated,seconds,observed,identity_changes,
        gap_reasons,unallocated_reasons,hours:[...hours],segments,lastDeadline,priorDeadline});
      if(Buffer.byteLength(body)<=1024*1024)
        db.prepare('INSERT OR REPLACE INTO account_ram.quota_prefix VALUES(?,?,?,?,?,?,?)').run(account,source,timezone,before,body,date,slot);
    }
  }
  const suffix=db.prepare('SELECT data FROM codex_usage_intervals WHERE account=? AND identity=? AND end>=? ORDER BY end');
  for(const raw of suffix.pluck().iterate(account,source,before))add(JSON.parse(raw as string));
  const samples=end?[]:typeof readSamples==='function'?readSamples():readSamples;
  if(samples.length>1){
    lastDeadline=samples[0].reset_at;
    for(const item of computeIntervals(samples,timed(account,samples[0].checked_at,samples.at(-1)!.checked_at,timezone),covered,timezone))add(item);
  }
  // A reused directory cannot prove which login owns each request.
  if(identity_changes){
    unallocated=observed;
    Object.assign(unallocated_reasons,{identity:observed,pending:0,no_receipt:0,unknown_weight:0});
  }
  const firstDay=start?usageDay(Date.parse(start),timezone):null;
  let inherited=0;
  for(const [h,q] of legacy)if(typeof h==='string'&&typeof q==='number'&&(!firstDay||h.slice(0,10)<firstDay)){
    hours.set(h,q);inherited+=q;
  }
  return {segments:!identity_changes&&segments.length>1?segments:undefined,hours:[...hours].sort(([a],[b])=>a.localeCompare(b)).map(([hour,quota])=>({hour,quota,...(!firstDay||hour.slice(0,10)<firstDay?{legacy:true}:{})})),
    range:{start:start as string|null,end:end as string|null,gaps,gap_reasons,identity_changes,seconds,observed,unallocated,unallocated_reasons,legacy:inherited}};
}
