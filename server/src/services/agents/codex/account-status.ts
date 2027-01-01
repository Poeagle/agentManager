import {initSubscriptionUsage} from './subscription-usage.js';
import {stageQuotaSample} from './usage-archive-data.js';
import {accountIndex,accountIndexState} from '../../../db/account-index.js';
import {getDb} from '../../../db/index.js';
import {broadcastEphemeral,codexAccountStatusUpdatedEvent} from '../../event-store.js';
import {allCodexEnvironments,getCodexEnvironment,engineForEnvironment,sessionEnvironmentId,type CodexEnvironment} from './environments.js';
import {usageIdentity} from './account-usage.js';
import {grokCredentialConfigured, readGrokAllowance, readGrokCredential} from './grok-subscription.js';
import {runInCodexEngine} from './engine-context.js';
import {withCodexConnection} from './stream.js';
import {codexWeeklyQuotaFromResponse} from './quota.js';
import {canControlEnvironment,canUseEnvironment} from '../environment-access.js';
import {codexAccountHandoffReason} from './quota-error.js';
import type {AgentContext} from '../types.js';

const pending=new Map<string,Promise<void>>();
const pendingResets = new Set<string>();
const SAMPLE_MAX_AGE=600000;
export function isGrokSubscription(environment:Pick<CodexEnvironment,'kind'|'provider'>){
 return environment.kind==='provider' && !!environment.provider && grokCredentialConfigured(environment.provider);
}

async function collectGrokStatus(provider:string){
 const email=readGrokCredential(provider)?.email.trim().toLowerCase();
 if(email==null)throw Error('Grok 登录凭证不可用');
 const allowance=await readGrokAllowance(provider);
 if(email!==readGrokCredential(provider)?.email.trim().toLowerCase())throw Error('Grok 账号已变更');
 const quota={...allowance,windowDurationMins:10080,planType:null};
 return {account:{email,plan:null},quota,windows:[quota],resets:null};
}
function officialEndpoint(value:unknown,origin:string):boolean {
 return value==null||typeof value==='string'&&URL.canParse(value)&&new URL(value).origin===origin;
}

type SubscriptionConfig = {
 model_provider?: string;
 model_providers?: Record<string, {env_key?: string; requires_openai_auth?: boolean; base_url?: string}>;
 openai_base_url?: string;
 chatgpt_base_url?: string;
};

export function officialSubscription(type:string,config:SubscriptionConfig|null|undefined):boolean|null {
 if(type!=='chatgpt'&&type!=='chatgptAuthTokens')return false;
 if(!config)return null;
 const provider=config.model_providers?.openai;
 return (config.model_provider==null||config.model_provider==='openai')
  && !provider?.env_key && provider?.requires_openai_auth!==false
  && officialEndpoint(provider?.base_url,'https://api.openai.com')
  && officialEndpoint(config.openai_base_url,'https://api.openai.com')
  && officialEndpoint(config.chatgpt_base_url,'https://chatgpt.com');
}

function usageCreditsFromSnapshot(credits: { balance?: unknown; unlimited?: unknown; hasCredits?: unknown } | null | undefined) {
 const balance = typeof credits?.balance === 'string' && /^\d+(?:\.\d+)?$/.test(credits.balance)
  ? credits.balance : null;
 const unlimited = credits?.unlimited === true;
 if (credits?.balance == null && !unlimited && credits?.hasCredits !== true) return {balance: '0', unlimited};
 return balance !== null || unlimited ? {balance, unlimited} : null;
}

export function initAccountStatus(){
 const db=getDb();
 initSubscriptionUsage(db);
 db.exec('CREATE TABLE IF NOT EXISTS codex_account_status(account TEXT PRIMARY KEY,identity TEXT NOT NULL,data TEXT,checked_at TEXT,error TEXT)');
 if(!accountIndex(db.name))initSampleTable(db);
}
export function initSampleTable(db:ReturnType<typeof getDb>){db.exec(`CREATE TABLE IF NOT EXISTS codex_quota_samples(account TEXT NOT NULL,identity TEXT NOT NULL,email TEXT NOT NULL,checked_at TEXT NOT NULL,reset_at REAL NOT NULL,used REAL NOT NULL,PRIMARY KEY(account,checked_at)); CREATE INDEX IF NOT EXISTS codex_quota_samples_account ON codex_quota_samples(account,identity,checked_at);`);}
export function notifyAccountStatus(){
 broadcastEphemeral({type:codexAccountStatusUpdatedEvent});
}
/** The scheduler and quota handoffs share one in-flight collection per account. */
export async function collectAccountStatus(id:string,collectionStartedAt=new Date().toISOString(),notify=notifyAccountStatus):Promise<void>{
 if(pending.has(id))return pending.get(id)!;
 const task=(async()=>{
  const e=getCodexEnvironment(id);if(!e.enabled||e.kind==='provider'&&!isGrokSubscription(e))return;
  const source=usageIdentity(e),db=getDb();
  try{
   const data=e.kind==='provider'?await collectGrokStatus(e.provider!):await runInCodexEngine(await engineForEnvironment(id),()=>withCodexConnection(async request=>{
    const auth=await request('account/read',{});
    if(!auth.account||auth.account.type==='apiKey')return {account:{email:null,plan:null},windows:[],resets:null,quota:null,reason:'not_applicable'};
    const [limits,runtime]=await Promise.all([request('account/rateLimits/read',{}),request('config/read',{}).catch(()=>null)]);
    const official_subscription=officialSubscription(auth.account.type,runtime?.config);
    const raw=limits.rateLimitResetCredits,snapshot=limits.rateLimitsByLimitId?.codex??limits.rateLimits;
    let quota=null;try{quota=codexWeeklyQuotaFromResponse(limits);}catch{/* Reset cards may be available without a weekly window. */}
    const finite=(v:unknown)=>typeof v==='number'&&Number.isFinite(v)?v:null;
    return {official_subscription,account:{email:typeof auth.account.email==='string'?auth.account.email:null,plan:typeof auth.account.planType==='string'?auth.account.planType:typeof snapshot?.planType==='string'?snapshot.planType:null},quota,
     usageCredits:snapshot ? usageCreditsFromSnapshot(snapshot.credits) : null,
     windows:[snapshot?.primary,snapshot?.secondary].filter(w=>w&&Number.isFinite(w.usedPercent)).map(w=>({usedPercent:w.usedPercent,windowDurationMins:finite(w.windowDurationMins),resetsAt:finite(w.resetsAt)})),resets:raw&&Number.isInteger(raw.availableCount)&&raw.availableCount>=0?{availableCount:raw.availableCount,credits:Array.isArray(raw.credits)?raw.credits.slice(0,100).map((c:any)=>({expiresAt:finite(c.expiresAt),grantedAt:finite(c.grantedAt),status:typeof c.status==='string'?c.status:null})):null}:null};
   }));
   const latest=getCodexEnvironment(id);
   if(!latest.enabled||usageIdentity(latest)!==source||e.kind==='provider'&&!isGrokSubscription(latest))return;
   const checkedAt=new Date().toISOString();
   if(data.quota)data.quota.checkedAt=checkedAt;
   db.transaction(()=>{
    db.prepare('INSERT OR REPLACE INTO codex_account_status VALUES(?,?,?,?,NULL)').run(id,source,JSON.stringify({...data,collection_started_at:collectionStartedAt}),checkedAt);
    const weekly=data.windows.find(w=>w.windowDurationMins===data.quota?.windowDurationMins);
    if(data.account.email&&weekly&&weekly.resetsAt!=null&&weekly.resetsAt*1000>Date.parse(checkedAt)&&weekly.usedPercent>=0&&weekly.usedPercent<=100)
    {
     const sample=[id,source,data.account.email,checkedAt,weekly.resetsAt,weekly.usedPercent];
     if(accountIndex(db.name))stageQuotaSample(sample);
     // The restore worker owns the index writer. Its replay or the next
     // publication consumes this durable sample even if startup is interrupted.
     if(accountIndexState==='ready')db.prepare('INSERT OR IGNORE INTO codex_quota_samples VALUES(?,?,?,?,?,?)').run(...sample);
    }
   })();
  }catch{
   db.prepare("INSERT INTO codex_account_status(account,identity,error) VALUES(?,?,'账号状态采集失败，保留上次成功数据') ON CONFLICT(account) DO UPDATE SET data=CASE WHEN identity=excluded.identity THEN data ELSE NULL END,checked_at=CASE WHEN identity=excluded.identity THEN checked_at ELSE NULL END,identity=excluded.identity,error=excluded.error").run(id,source);
  }
  notify();
 })();pending.set(id,task);try{await task;}finally{pending.delete(id);}
}
export function cachedAccountStatus(id:string,environment=getCodexEnvironment(id)){
 const row=getDb().prepare('SELECT data,checked_at,error FROM codex_account_status WHERE account=? AND identity=?').get(id,usageIdentity(environment)) as {data:string|null;checked_at:string|null;error:string|null}|undefined;
 const data=row?.data?JSON.parse(row.data):{account:{email:null,plan:null},windows:[],resets:null,quota:null};
 if(environment.kind==='provider'&&row?.data&&data.account?.email!==readGrokCredential(environment.provider!)?.email.trim().toLowerCase()){
  return {account:{email:null,plan:null},windows:[],resets:null,quota:null,usageCredits:null,checked_at:null,error:null,stale:true,pending:true};
 }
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
    if(!current.enabled||usageIdentity(current)!==usageIdentity(environment)||auth.account?.email?.trim().toLowerCase()!==email)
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
  return {outcome,refreshed,status};
 } finally {
  pendingResets.delete(email);
 }
}

function subscriptionEmail(environment: CodexEnvironment): string | null {
 const status=cachedAccountStatus(environment.id,environment);
 return status.official_subscription===true ? status.account?.email?.trim().toLowerCase() || null : null;
}

export function codexSubscriptionHandoffReason(context: AgentContext,error: unknown) {
 const reason=codexAccountHandoffReason(error);
 if(!reason)return;
 const environment=getCodexEnvironment(sessionEnvironmentId(context.session));
 if(!environment.enabled||environment.kind==='provider')return;
 const status=cachedAccountStatus(environment.id,environment);
 if(status.official_subscription!==false&&status.reason!=='not_applicable')return reason;
}

export function codexHandoffAccounts(context: AgentContext) {
 const userId=context.actorUserId;
 if(!userId)return [];
 const source=sessionEnvironmentId(context.session);
 return allCodexEnvironments()
  .filter(environment=>environment.enabled&&environment.kind!=='provider'&&environment.id!==source&&
   canUseEnvironment('codex',environment.id,userId)&&canControlEnvironment(environment.id,userId,'codex'))
  .map(({id,name})=>({id,label:name}));
}

export async function verifyCodexHandoffAccount(context: AgentContext,targetId: string): Promise<void> {
 const engine=await engineForEnvironment(targetId);
 await runInCodexEngine(engine,()=>withCodexConnection(async request=>{
  const [auth,runtime]=await Promise.all([request('account/read',{}),request('config/read',{})]);
  const email=typeof auth.account?.email==='string'?auth.account.email.trim().toLowerCase():null;
  if(!email||officialSubscription(auth.account?.type,runtime?.config)!==true)
   throw Error('备用账号未确认使用官方 Codex 订阅');
  if(email===subscriptionEmail(getCodexEnvironment(sessionEnvironmentId(context.session))))
   throw Error('备用配置使用同一个 Codex 订阅账号');
 }));
}

function preferredSubscription(userId:string,background:boolean):CodexEnvironment|undefined {
 if(!getDb().prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='codex_account_status'").get())return undefined;
 return allCodexEnvironments(true).find(environment=>{
  if(!environment.enabled||!canUseEnvironment('codex',environment.id,userId))return false;
  const status=cachedAccountStatus(environment.id,environment);
  if(status.official_subscription!==true||!status.account?.email?.trim())return false;
  // Skip only a fresh, confirmed limit before dispatch. Rounded usage, missing
  // samples and elapsed reset windows cannot establish exhaustion.
  return !background || !status.checked_at || status.stale ||
   !status.windows?.some((window:{usedPercent:number;resetsAt:number|null})=>
    window.usedPercent>=100 && window.resetsAt!=null && window.resetsAt*1000>Date.now());
 });
}

export function preferredChannelCodexAccount(userId:string) {
 return preferredSubscription(userId,false);
}

export function preferredBackgroundCodexAccount(userId:string) {
 return preferredSubscription(userId,true);
}

export function quotaSamples(id:string){
 const db=getDb();
 if(!db.prepare("SELECT 1 FROM pragma_table_list WHERE type='table' AND name='codex_quota_samples'").get())return [];
 return db.prepare('SELECT checked_at,reset_at,used,email FROM codex_quota_samples WHERE account=? AND identity=? ORDER BY checked_at').all(id,usageIdentity(getCodexEnvironment(id))) as Array<{checked_at:string;reset_at:number;used:number;email:string}>;
}
export async function stopAccountStatus(){await Promise.allSettled([...pending.values()]);}
