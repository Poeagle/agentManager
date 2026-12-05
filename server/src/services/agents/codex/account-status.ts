import {getDb} from '../../../db/index.js';
import {allCodexEnvironments,getCodexEnvironment,engineForEnvironment,sessionEnvironmentId,type CodexEnvironment} from './environments.js';
import {localHome} from './account-files.js';
import {runInCodexEngine} from './engine-context.js';
import {withCodexConnection} from './stream.js';
import {codexWeeklyQuotaFromResponse} from './quota.js';
import {canControlEnvironment,canUseEnvironment} from '../environment-access.js';
import {codexQuotaExhausted} from './quota-error.js';
import type {AgentContext} from '../types.js';

const pending=new Map<string,Promise<void>>();
const pendingResets = new Set<string>();
const exhaustedAccounts=new Map<string,number>();
const lastHandoffRefresh=new Map<string,number>();
const SAMPLE_MAX_AGE=600000;
const HANDOFF_REFRESH_COOLDOWN=30000;
const HANDOFF_REFRESH_WAIT=8000;
const identity=(e:CodexEnvironment)=>JSON.stringify(e.kind==='account'?[e.connection?.username,e.connection?.codexHome]:['native',localHome(e)]);
function officialEndpoint(value:unknown,origin:string):boolean {
 return value==null||typeof value==='string'&&URL.canParse(value)&&new URL(value).origin===origin;
}

type SubscriptionConfig = {
 model_provider?: string;
 model_providers?: Record<string, {env_key?: string; requires_openai_auth?: boolean; base_url?: string}>;
 openai_base_url?: string;
 chatgpt_base_url?: string;
};

function officialSubscription(type:string,config:SubscriptionConfig|null|undefined):boolean|null {
 if(type!=='chatgpt'&&type!=='chatgptAuthTokens')return false;
 if(!config)return null;
 const provider=config.model_providers?.openai;
 return (config.model_provider==null||config.model_provider==='openai')
  && !provider?.env_key && provider?.requires_openai_auth!==false
  && officialEndpoint(provider?.base_url,'https://api.openai.com')
  && officialEndpoint(config.openai_base_url,'https://api.openai.com')
  && officialEndpoint(config.chatgpt_base_url,'https://chatgpt.com');
}

function usageCreditsFromSnapshot(credits: { balance?: unknown; unlimited?: unknown } | null | undefined) {
 const balance = typeof credits?.balance === 'string' && /^\d+(?:\.\d+)?$/.test(credits.balance)
  ? credits.balance : null;
 const unlimited = credits?.unlimited === true;
 return balance !== null || unlimited ? {balance, unlimited} : null;
}

export function initAccountStatus(){getDb().exec(`CREATE TABLE IF NOT EXISTS codex_account_status(account TEXT PRIMARY KEY,identity TEXT NOT NULL,data TEXT,checked_at TEXT,error TEXT); CREATE TABLE IF NOT EXISTS codex_quota_samples(account TEXT NOT NULL,identity TEXT NOT NULL,email TEXT NOT NULL,checked_at TEXT NOT NULL,reset_at REAL NOT NULL,used REAL NOT NULL,PRIMARY KEY(account,checked_at)); CREATE INDEX IF NOT EXISTS codex_quota_samples_account ON codex_quota_samples(account,identity,checked_at);`);}
/** The scheduler and quota handoffs share one in-flight collection per account. */
export async function collectAccountStatus(id:string,collectionStartedAt=new Date().toISOString()):Promise<void>{
 if(pending.has(id))return pending.get(id)!;
 const task=(async()=>{
  const e=getCodexEnvironment(id);if(!e.enabled||e.kind==='provider')return;
  const source=identity(e),db=getDb();
  try{
   const data=await runInCodexEngine(await engineForEnvironment(id),()=>withCodexConnection(async request=>{
    const auth=await request('account/read',{});
    if(!auth.account||auth.account.type==='apiKey')return {account:{email:null,plan:null},windows:[],resets:null,quota:null,reason:'not_applicable'};
    const [limits,runtime]=await Promise.all([request('account/rateLimits/read',{}),request('config/read',{}).catch(()=>null)]);
    const official_subscription=officialSubscription(auth.account.type,runtime?.config);
    const raw=limits.rateLimitResetCredits,snapshot=limits.rateLimitsByLimitId?.codex??limits.rateLimits;
    let quota=null;try{quota=codexWeeklyQuotaFromResponse(limits);}catch{/* Reset cards may be available without a weekly window. */}
    const finite=(v:unknown)=>typeof v==='number'&&Number.isFinite(v)?v:null;
    return {official_subscription,account:{email:typeof auth.account.email==='string'?auth.account.email:null,plan:typeof auth.account.planType==='string'?auth.account.planType:typeof snapshot?.planType==='string'?snapshot.planType:null},quota,
     usageCredits:usageCreditsFromSnapshot(snapshot?.credits),
     windows:[snapshot?.primary,snapshot?.secondary].filter(w=>w&&Number.isFinite(w.usedPercent)).map(w=>({usedPercent:w.usedPercent,windowDurationMins:finite(w.windowDurationMins),resetsAt:finite(w.resetsAt)})),resets:raw&&Number.isInteger(raw.availableCount)&&raw.availableCount>=0?{availableCount:raw.availableCount,credits:Array.isArray(raw.credits)?raw.credits.slice(0,100).map((c:any)=>({expiresAt:finite(c.expiresAt),grantedAt:finite(c.grantedAt),status:typeof c.status==='string'?c.status:null})):null}:null};
   }));
   const latest=getCodexEnvironment(id);
   if(!latest.enabled||identity(latest)!==source)return;
   const checkedAt=new Date().toISOString();
   if(data.quota)data.quota.checkedAt=checkedAt;
   db.transaction(()=>{
    db.prepare('INSERT OR REPLACE INTO codex_account_status VALUES(?,?,?,?,NULL)').run(id,source,JSON.stringify({...data,collection_started_at:collectionStartedAt}),checkedAt);
    const weekly=data.windows.find(w=>w.windowDurationMins===10080);
    if(data.account.email&&weekly&&weekly.resetsAt!=null&&weekly.resetsAt*1000>Date.parse(checkedAt)&&weekly.usedPercent>=0&&weekly.usedPercent<=100)
     db.prepare('INSERT OR IGNORE INTO codex_quota_samples VALUES(?,?,?,?,?,?)').run(id,source,data.account.email,checkedAt,weekly.resetsAt,weekly.usedPercent);
    db.prepare('DELETE FROM codex_quota_samples WHERE checked_at < ?').run(new Date(Date.parse(checkedAt)-90*86400000).toISOString());
   })();
  }catch{
   db.prepare("INSERT INTO codex_account_status(account,identity,error) VALUES(?,?,'账号状态采集失败，保留上次成功数据') ON CONFLICT(account) DO UPDATE SET data=CASE WHEN identity=excluded.identity THEN data ELSE NULL END,checked_at=CASE WHEN identity=excluded.identity THEN checked_at ELSE NULL END,identity=excluded.identity,error=excluded.error").run(id,source);
  }
 })();pending.set(id,task);try{await task;}finally{pending.delete(id);}
}
export function cachedAccountStatus(id:string,environment=getCodexEnvironment(id)){
 const row=getDb().prepare('SELECT data,checked_at,error FROM codex_account_status WHERE account=? AND identity=?').get(id,identity(environment)) as {data:string|null;checked_at:string|null;error:string|null}|undefined;
 const data=row?.data?JSON.parse(row.data):{account:{email:null,plan:null},windows:[],resets:null,quota:null};
 const stale=!!row?.error||!!row?.checked_at&&Date.now()-Date.parse(row.checked_at)>SAMPLE_MAX_AGE;
 return {...data,usageCredits:data.usageCredits??null,quota:data.quota?{...data.quota,...stale?{stale:true}:{}}:null,checked_at:row?.checked_at??null,error:row?.error??null,stale,pending:!row?.data};
}
export function publicAccountStatus(id:string) {
 const {quota:_,reason:__,official_subscription:___,...status}=cachedAccountStatus(id);
 return status;
}

type ResetOutcome = 'reset' | 'alreadyRedeemed' | 'nothingToReset' | 'noCredit' | 'unknown';
const resetOutcomes:readonly unknown[]=['reset','alreadyRedeemed','nothingToReset','noCredit'];

export async function redeemAccountReset(id:string,expectedEmail:string,idempotencyKey:string) {
 const environment=getCodexEnvironment(id);
 const email=expectedEmail.trim().toLowerCase();
 if(pendingResets.has(email))return {rejected:'busy'} as const;
 pendingResets.add(email);
 try {
  let submitted=false;
  let outcome:ResetOutcome='unknown';
  try {
   const result=await runInCodexEngine(await engineForEnvironment(id),()=>withCodexConnection(async request=>{
    const [auth,runtime]=await Promise.all([request('account/read',{}),request('config/read',{})]);
    const current=getCodexEnvironment(id);
    if(!current.enabled||identity(current)!==identity(environment)||auth.account?.email?.trim().toLowerCase()!==email)
     return {rejected:'accountChanged'} as const;
    if(officialSubscription(auth.account?.type,runtime?.config)!==true)
     return {rejected:'unsupported'} as const;
    submitted=true;
    const response=await request('account/rateLimitResetCredit/consume',{idempotencyKey});
    return {outcome:response?.outcome};
   }));
   if('rejected' in result&&result.rejected)return {rejected:result.rejected};
   if(resetOutcomes.includes(result.outcome))outcome=result.outcome;
  } catch {
   if(!submitted)return {rejected:'unavailable'} as const;
  }

  // A collection that started before redemption may still contain the old windows.
  await pending.get(id);
  await collectAccountStatus(id);
  const status=publicAccountStatus(id);
  const refreshed=!status.pending&&!status.stale&&status.account?.email?.trim().toLowerCase()===email;
  if(outcome==='reset'||outcome==='alreadyRedeemed')exhaustedAccounts.delete(email);
  return {outcome,refreshed,status};
 } finally {
  pendingResets.delete(email);
 }
}

function officialAccount(environment: CodexEnvironment,allowStale=false) {
 if(!environment.enabled||environment.kind==='provider')return null;
 const status=cachedAccountStatus(environment.id,environment);
 if(status.official_subscription!==true||(!allowStale&&status.stale)||!status.checked_at)return null;
 const email=typeof status.account?.email==='string'?status.account.email.trim().toLowerCase():null;
 return email?{status,email}:null;
}
export function codexSubscriptionExhausted(context: AgentContext, error: unknown) {
 // A definitive rejection can trigger an account refresh even if identity data is stale.
 return codexQuotaExhausted(error)&&!!officialAccount(getCodexEnvironment(sessionEnvironmentId(context.session)),true);
}
export function observeCodexExhaustion(context: AgentContext) {
 markCodexAccountExhausted(getCodexEnvironment(sessionEnvironmentId(context.session)));
}
export function markCodexAccountExhausted(environment: CodexEnvironment) {
 const account=officialAccount(environment,true);
 if(!account)return;
 const now=Date.now();
 for(const [key,time] of exhaustedAccounts)if(now-time>SAMPLE_MAX_AGE)exhaustedAccounts.delete(key);
 exhaustedAccounts.set(account.email,now);
}
function remainingQuota(status: ReturnType<typeof cachedAccountStatus>, now: number) {
 const windows=status.windows as Array<{usedPercent:number;resetsAt:number|null}>;
 if(!windows.length)return null;
 const current=windows.filter(window=>window.resetsAt===null?window.usedPercent<100:window.resetsAt*1000>now);
 const remaining=Math.min(...current.map(window=>Math.max(0,100-window.usedPercent)));
 // Positive capacity requires every reported window to have a current sample.
 return remaining===0||current.length===windows.length?remaining:null;
}

function allowedHandoffTarget(environment: CodexEnvironment,userId: string) {
 return environment.enabled&&environment.kind!=='provider'&&
   canUseEnvironment('codex',environment.id,userId)&&canControlEnvironment(environment.id,userId);
}

/** One bounded refresh before giving up on a handoff. Other tabs can join the
 * same collection, including a collection already started by the scheduler. */
export async function refreshCodexHandoffQuota(context: AgentContext): Promise<void> {
 const userId=context.actorUserId;
 if(!userId)return;
 const source=getCodexEnvironment(sessionEnvironmentId(context.session));
 const knownSource=officialAccount(source,true);
 if(!knownSource)return;
 const targets=allCodexEnvironments().filter(environment=>environment.id!==source.id&&allowedHandoffTarget(environment,userId));
 if(!targets.length)return;
 const now=Date.now();
 for(const [id,attempted] of lastHandoffRefresh){
  if(now-attempted>=HANDOFF_REFRESH_COOLDOWN)lastHandoffRefresh.delete(id);
 }
 const refresh=(environment: CodexEnvironment)=>{
  const inFlight=pending.get(environment.id);
  if(inFlight)return inFlight;
  const key=JSON.stringify([environment.id,identity(environment)]);
  if(lastHandoffRefresh.has(key))return;
  lastHandoffRefresh.set(key,now);
  return collectAccountStatus(environment.id);
 };
 const work=targets.filter(environment=>{
  const status=cachedAccountStatus(environment.id,environment);
  return status.stale||status.pending
    ||status.official_subscription==null&&status.reason!=='not_applicable';
 }).map(refresh);
 if(knownSource.status.stale&&canUseEnvironment('codex',source.id,userId))work.push(refresh(source));
 let timer: ReturnType<typeof setTimeout>|undefined;
 try {
  await Promise.race([
   Promise.allSettled(work),
   new Promise<void>(resolve=>{timer=setTimeout(resolve,HANDOFF_REFRESH_WAIT);timer.unref();}),
  ]);
 } finally {clearTimeout(timer);}
}

export function codexHandoffAccounts(context: AgentContext) {
 const userId=context.actorUserId;
 if(!userId)return [];
 const currentId=sessionEnvironmentId(context.session),now=Date.now();
 const environments=allCodexEnvironments();
 const current=environments.find(environment=>environment.id===currentId);
 const source=current&&officialAccount(current);
 if(!source)return [];
 const candidates=environments.flatMap(environment=>{
  if(environment.id===currentId||!allowedHandoffTarget(environment,userId))return [];
  const account=officialAccount(environment);
  if(!account||account.email===source.email)return [];
  const exhaustedAt=exhaustedAccounts.get(account.email);
  if(exhaustedAt!==undefined&&now-exhaustedAt<=SAMPLE_MAX_AGE)return [];
  return [{id:environment.id,label:environment.name,remaining:remainingQuota(account.status,now)??0}];
 });
 candidates.sort((a,b)=>b.remaining-a.remaining||a.id.localeCompare(b.id));
 return candidates.map(({id,label})=>({id,label}));
}

/** Initial account selection for a channel model run. This is not a session handoff. */
export function rankedChannelCodexAccounts(userId: string): CodexEnvironment[] {
 if (!getDb().prepare("SELECT 1 FROM sqlite_master WHERE name='codex_account_status' AND type='table'").get()) return [];
 const now = Date.now();
 const ranked = allCodexEnvironments().flatMap(environment => {
  if (!canUseEnvironment('codex', environment.id, userId)) return [];
  const account = officialAccount(environment, true);
  if (!account) return [];
  const exhaustedAt = exhaustedAccounts.get(account.email);
  if (exhaustedAt !== undefined && now - exhaustedAt <= SAMPLE_MAX_AGE) return [];
  return [{environment, email: account.email, remaining: account.status.stale ? -1 : remainingQuota(account.status, now) ?? -1}];
 }).sort((a,b) => b.remaining - a.remaining || a.environment.id.localeCompare(b.environment.id));
 const seen = new Set<string>();
 return ranked.flatMap(entry => {
  if (seen.has(entry.email)) return [];
  seen.add(entry.email);
  return [entry.environment];
 });
}

export function quotaSamples(id:string){
 const db=getDb();
 if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='codex_quota_samples'").get())return [];
 return db.prepare('SELECT checked_at,reset_at,used,email FROM codex_quota_samples WHERE account=? AND identity=? ORDER BY checked_at').all(id,identity(getCodexEnvironment(id))) as Array<{checked_at:string;reset_at:number;used:number;email:string}>;
}
export async function stopAccountStatus(){await Promise.allSettled([...pending.values()]);}
