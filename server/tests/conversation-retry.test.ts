import {normalizeCodexRetry} from '../src/services/agents/codex/retry.js';
import {codexQuotaExhausted} from '../src/services/agents/codex/quota-error.js';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import Database from 'better-sqlite3';
import {retryableConversationError} from '../src/services/agents/codex/conversation-error.js';
import {ConversationRetryManager,RetrySuperseded,type ConversationRetryFrame,type RetryDependencies} from '../src/services/conversation-retry.js';
import type {ConversationStreamFrame,observeCodexConversation} from '../src/services/agents/codex/stream.js';
const quota={message:"You've hit your usage limit. Try again later.",codexErrorInfo:'UsageLimitExceeded'};
const capacity={message:'Selected model is at capacity. Please try a different model.',codexErrorInfo:'ServerOverloaded'};
let db:Database.Database,manager:ConversationRetryManager,allowed:boolean;
let native:{state:string;turn:any;queued:boolean};
let emit:((frame:ConversationStreamFrame)=>void),failed:((turnId:string,error:unknown,willRetry:boolean)=>void)|undefined;
let start:ReturnType<typeof vi.fn>,frames:ConversationRetryFrame[],stops:ReturnType<typeof vi.fn>,inspect:ReturnType<typeof vi.fn>;
function create(retryable?:RetryDependencies['retryable'],quotaHandoff?:RetryDependencies['quotaHandoff']){return new ConversationRetryManager(db,{retryable:retryable??((_native,error)=>retryableConversationError(error)),quotaHandoff,allowed:()=>allowed,inspect,start,observe:((_id,callback,onFailure)=>{emit=callback;failed=onFailure;return Object.assign(stops,{respond:vi.fn()});}) as typeof observeCodexConversation});}
const failure=()=>manager.failure('session','user','native','initial',capacity,false);
const status=()=>frames.at(-1)?.retry;
const readJob=()=>JSON.parse((db.prepare('SELECT data FROM conversation_retries ORDER BY rowid DESC LIMIT 1').get() as {data:string}).data);
async function settle(){await Promise.resolve();await Promise.resolve();await Promise.resolve();}
async function failRetry(){native.turn={...native.turn,status:'failed',error:capacity};native.state='idle';failed!(native.turn.id,capacity,false);await settle();}
function snapshot(){emit({type:'snapshot',turn_id:native.turn.id,started_at:null,completed_at:new Date().toISOString(),messages:[],busy:false,connected:true,interactions:[],activities:[],compaction:null,stage:'idle'});}
beforeEach(()=>{
 vi.useFakeTimers();db=new Database(':memory:');allowed=true;frames=[];stops=vi.fn();
 native={state:'idle',turn:{id:'initial',status:'failed',error:capacity,items:[]},queued:false};
 inspect=vi.fn(async()=>normalizeCodexRetry(structuredClone(native)));start=vi.fn(async(_id,_failed,clientId)=>{native={state:'active',turn:{id:`retry-${start.mock.calls.length}`,status:'inProgress',items:[{type:'userMessage',clientId}]},queued:false};return native.turn.id;});
 manager=create();manager.subscribe('session','native',frame=>frames.push(structuredClone(frame)));
});
afterEach(()=>{manager.close();db.close();vi.useRealTimers();});
describe('bounded durable conversation retries',()=>{
 it('accepts provider-specific retry classification without requiring a native vendor error format',()=>{
  manager.close();manager=create((_native,error)=>(error as {temporary?:boolean}).temporary===true);manager.subscribe('session','native',frame=>frames.push(structuredClone(frame)));
  manager.failure('session','user','native','initial',{message:'暂时繁忙',temporary:true},false);
  expect(status()).toMatchObject({status:'waiting',attempt:0});expect(start).not.toHaveBeenCalled();
 });
 it('does not mistake an async final-phase question for a final answer before or during retries',async()=>{
  const question={type:'agentMessage',phase:'final_answer',delivery:'async',questions:[{title:'哪个目录？',options:['A','B']}],text:'哪个目录？'};
  native.turn.items=[question];failure();await vi.advanceTimersByTimeAsync(10000);
  expect(start).toHaveBeenCalledTimes(1);expect(status()).toMatchObject({status:'running',attempt:1});
  native.turn.items.push(question);await failRetry();await vi.advanceTimersByTimeAsync(20000);
  expect(start).toHaveBeenCalledTimes(2);expect(status()).toMatchObject({status:'running',attempt:2});
 });
 it('spreads startup subscriptions across batches and never restores superseded or closed monitors',async()=>{
  const monitor=vi.spyOn(manager,'monitor');
  const bindings=Array.from({length:100},(_,i)=>({sessionId:String(i),userId:'owner',nativeId:'native-'+i}));
  manager.restoreMonitors(bindings);
  expect(monitor.mock.calls.length).toBeGreaterThan(0);
  expect(monitor.mock.calls.length).toBeLessThan(bindings.length);
  manager.monitor('99','owner','replacement');
  await vi.advanceTimersByTimeAsync(2500);
  expect(monitor.mock.calls.filter(([id])=>id==='99')).toEqual([['99','owner','replacement']]);
  expect(monitor).toHaveBeenCalledTimes(100);
  manager.restoreMonitors(bindings.map(binding=>({...binding,sessionId:'other-'+binding.sessionId})));
  manager.close();
  monitor.mockClear();
  await vi.advanceTimersByTimeAsync(1000);
  expect(monitor).not.toHaveBeenCalled();
 });
 it('detects future errors in a server monitor without a browser subscription',async()=>{
  manager.monitor('session','user','native');failed!('initial',capacity,false);await vi.advanceTimersByTimeAsync(10000);expect(start).toHaveBeenCalledTimes(1);
 });
 it('retains the monitor lease while the shared native connection recovers',async()=>{
  manager.monitor('session','user','native');emit({type:'unavailable',reason:'recovering',retrying:true,reconnect:false});await settle();
  expect(stops).not.toHaveBeenCalled();failed!('initial',capacity,false);await vi.advanceTimersByTimeAsync(10000);expect(start).toHaveBeenCalledTimes(1);
 });
 it('waits 10/20/40 seconds and stops after exactly three retries despite repeated failure events',async()=>{
  failure();failure();expect(status()).toMatchObject({attempt:0,status:'waiting'});await vi.advanceTimersByTimeAsync(9999);expect(start).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);expect(start).toHaveBeenCalledTimes(1);expect(status()).toMatchObject({attempt:1,status:'running'});
  await failRetry();await vi.advanceTimersByTimeAsync(19999);expect(start).toHaveBeenCalledTimes(1);await vi.advanceTimersByTimeAsync(1);expect(start).toHaveBeenCalledTimes(2);
  await failRetry();await vi.advanceTimersByTimeAsync(40000);expect(start).toHaveBeenCalledTimes(3);await failRetry();expect(status()).toMatchObject({attempt:3,status:'exhausted'});
  manager.failure('session','user','native',native.turn.id,capacity,false);failure();await vi.advanceTimersByTimeAsync(600000);expect(start).toHaveBeenCalledTimes(3);
 });
 it.each(['restart','reconnect'])('checks revoked access before restoring a %s observer',async mode=>{
  failure();
  const previous=emit;
  if(mode==='restart')manager.close();
  else emit({type:'unavailable',reason:'recovering',retrying:false,reconnect:true});
  allowed=false;
  if(mode==='restart')manager=create();
  else await vi.advanceTimersByTimeAsync(2500);
  expect(emit).toBe(previous);
  expect(readJob()).toMatchObject({status:'cancelled',stop_reason:'access_changed',next_retry_at:null});
  await vi.advanceTimersByTimeAsync(20000);
  expect(inspect).not.toHaveBeenCalled();
  expect(start).not.toHaveBeenCalled();
 });
 it('shares one budget across page reloads and browser subscriptions',async()=>{
  failure();await vi.advanceTimersByTimeAsync(4000);manager.close();manager=create();const restored:ConversationRetryFrame[]=[];const unsubscribe=manager.subscribe('session','native',frame=>restored.push(frame));failure();unsubscribe();
  await vi.advanceTimersByTimeAsync(5999);expect(start).not.toHaveBeenCalled();await vi.advanceTimersByTimeAsync(1);expect(start).toHaveBeenCalledTimes(1);expect(readJob()).toMatchObject({attempt:1,status:'running'});
 });
 it('continues a retry job after every browser disconnects',async()=>{
  const unsubscribe=manager.subscribe('session','native',()=>{});failure();unsubscribe();await vi.advanceTimersByTimeAsync(10000);expect(start).toHaveBeenCalledTimes(1);
  native.state='idle';native.turn.status='completed';snapshot();await settle();expect(readJob().status).toBe('succeeded');expect(stops).toHaveBeenCalled();
 });
 it.each([true,false])('ignores native retry notifications and permanent failures (native retry %s)',async willRetry=>{
  manager.failure('session','user','native','initial',willRetry?capacity:{message:'Login required'},willRetry);await vi.advanceTimersByTimeAsync(60000);expect(start).not.toHaveBeenCalled();expect(frames).toEqual([]);
 });
 it.each(['active','notLoaded'])('does not interfere with a %s native thread',async state=>{
  failure();native.state=state;await vi.advanceTimersByTimeAsync(10000);expect(start).not.toHaveBeenCalled();expect(status()?.status).toBe('cancelled');
 });
 it.each(['queued','newer','final','permission'])('cancels when %s supersedes the failure',async reason=>{
  failure();if(reason==='queued')native.queued=true;if(reason==='newer')native.turn.id='manual';if(reason==='permission')allowed=false;if(reason==='final')native.turn.items=[{type:'agentMessage',phase:'final_answer',text:'Already done'}];
  await vi.advanceTimersByTimeAsync(10000);expect(start).not.toHaveBeenCalled();expect(status()).toMatchObject({status:'cancelled',attempt:0,stop_reason:({queued:'queued_input',newer:'newer_turn',final:'final_answer',permission:'access_changed'})[reason]});
 });
 it('cancels immediately on a manual turn or queued message and does not interrupt it',async()=>{
  failure();native.turn.id='manual';snapshot();await vi.advanceTimersByTimeAsync(10000);expect(status()?.status).toBe('cancelled');expect(start).not.toHaveBeenCalled();
  manager.failure('session','user','native','another',capacity,false);emit({type:'queue',messages:[{id:'queued',role:'user',text:'new message',timestamp:null}]});await vi.advanceTimersByTimeAsync(10000);expect(start).not.toHaveBeenCalled();
 });
 it('can stop a pending retry explicitly',async()=>{
  failure();manager.cancel('session','other-native');expect(status()?.status).toBe('waiting');manager.cancel('session','native');await vi.advanceTimersByTimeAsync(10000);expect(status()?.status).toBe('cancelled');expect(start).not.toHaveBeenCalled();
 });
 it('never blindly resubmits a timed out dispatch, including after restart',async()=>{
  start.mockRejectedValue(new Error('response lost'));failure();await vi.advanceTimersByTimeAsync(10000);expect(status()).toMatchObject({attempt:1,status:'unknown'});manager.close();manager=create();failure();await vi.advanceTimersByTimeAsync(100000);expect(start).toHaveBeenCalledTimes(1);
 });
 it('recovers a persisted submitting job only if the native correlation id confirms acceptance',async()=>{
  failure();const job=readJob();job.status='submitting';job.attempt=1;job.client_id='recover-id';db.prepare('UPDATE conversation_retries SET data=?').run(JSON.stringify(job));manager.close();
  native={state:'active',turn:{id:'accepted',status:'inProgress',items:[{type:'userMessage',clientId:'recover-id'}]},queued:false};manager=create();await settle();expect(readJob()).toMatchObject({status:'running',retry_turn_id:'accepted',attempt:1});expect(start).not.toHaveBeenCalled();
 });
 it('does not resume an uncertain dispatch if its correlation cannot be found',async()=>{
  failure();const job=readJob();job.status='submitting';job.attempt=1;job.client_id='lost';db.prepare('UPDATE conversation_retries SET data=?').run(JSON.stringify(job));manager.close();manager=create();await settle();expect(readJob().status).toBe('unknown');await vi.advanceTimersByTimeAsync(100000);expect(start).not.toHaveBeenCalled();
 });
 it('treats interrupted and permanent failures in a retry as terminal',async()=>{
  failure();await vi.advanceTimersByTimeAsync(10000);native.state='idle';native.turn.status='interrupted';snapshot();await settle();expect(status()?.status).toBe('cancelled');await vi.advanceTimersByTimeAsync(100000);expect(start).toHaveBeenCalledTimes(1);
 });
 it('does not start with revoked permissions',async()=>{allowed=false;failure();await vi.advanceTimersByTimeAsync(100000);expect(start).not.toHaveBeenCalled();expect(frames).toEqual([]);});
 it('continues an explicitly quota-failed turn once even without a browser',async()=>{
  const run=vi.fn(async()=>{});
  manager.close();manager=create(undefined,{matches:(_session,error)=>codexQuotaExhausted(error),run});
  manager.monitor('session','user','native');
  native.turn.error=quota;
  failed!('initial',quota,true);
  expect(run).not.toHaveBeenCalled();
  failed!('initial',quota,false);failed!('initial',quota,false);
  await vi.advanceTimersByTimeAsync(0);
  expect(run).toHaveBeenCalledOnce();
  expect(run.mock.calls[0]?.[0]).toMatchObject({native_id:'native',root_turn_id:'initial',action:'quota_handoff'});
  expect(readJob()).toMatchObject({status:'succeeded'});
  expect(start).not.toHaveBeenCalled();
  manager.close();manager=create(undefined,{matches:(_session,error)=>codexQuotaExhausted(error),run});
  manager.failure('session','user','native','initial',quota,false);
  await vi.advanceTimersByTimeAsync(10000);
  expect(run).toHaveBeenCalledOnce();
 });
 it('checks a newer quota failure after the superseded handoff settles, without sending twice',async()=>{
  let rejectPrevious!:(error:Error)=>void;
  const previous=new Promise<never>((_resolve,reject)=>{rejectPrevious=reject;});
  const run=vi.fn(async()=>{}).mockReturnValueOnce(previous);
  manager.close();manager=create(undefined,{matches:(_session,error)=>codexQuotaExhausted(error),run});
  manager.monitor('session','user','native');
  failed!('initial',quota,false);
  failed!('follow-up',quota,false);
  failed!('initial',quota,false);
  failed!('follow-up',quota,false);
  expect(run).toHaveBeenCalledOnce();
  rejectPrevious(new RetrySuperseded('newer_turn'));
  await vi.advanceTimersByTimeAsync(0);
  expect(run).toHaveBeenCalledTimes(2);
  expect(run.mock.calls[1]?.[0]).toMatchObject({root_turn_id:'follow-up'});
  expect(readJob()).toMatchObject({root_turn_id:'follow-up',status:'succeeded'});
 });
 it('recognizes subscription exhaustion without treating generic throttling or API billing as a switch signal',()=>{
  expect(codexQuotaExhausted(quota)).toBe(true);
  expect(codexQuotaExhausted({message:'Request failed',codexErrorInfo:{usageLimitExceeded:{}}})).toBe(true);
  expect(codexQuotaExhausted({message:"You've hit your usage limit. Upgrade to Pro."})).toBe(true);
  for(const message of ['429 Rate limit exceeded','Rate limit reached, check your billing','insufficient_quota','Server overloaded','Invalid credentials'])
   expect(codexQuotaExhausted({message})).toBe(false);
 });
 it('only classifies explicit temporary service overloads',()=>{
  expect(retryableConversationError(capacity)).toBe(true);for(const message of ['Unauthorized','Rate limit reached, check your billing','Invalid model','Network request timed out'])expect(retryableConversationError({message})).toBe(false);
 });
});
