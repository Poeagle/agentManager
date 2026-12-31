import { inputErrorFields } from './agent-docs-inputs.js';
import {subscriptionAlias} from '../services/agents/codex/environments.js';
import {uniqueKeyChoices,keyInventory,library} from '../services/agents/api-keys.js';
import {rankingDimensions} from '../shared/account-metrics.js';
import {tryRunUsageJob} from '../services/agents/codex/usage-collection-jobs.js';
import {accountConfigFiles} from '../services/agents/codex/account-config-files.js';
import {accountUsageSources,initAccountUsage} from '../services/agents/codex/account-usage.js';
import {sharedKeyAccounts,readAccountRanking,readUsageRankings,readUsageReport,refreshUsageReports,usageReportPageSize,usageTargetForEnvironments} from '../services/agents/codex/usage-reports.js';
import {cachedAccountStatus,initAccountStatus,publicAccountStatus,redeemAccountReset} from '../services/agents/codex/account-status.js';
import {walletRepresentatives,managedWallet,readSharedWallet,collectEngineBalance,cachedEngineBalance,cachedEngineModelCatalog,initEngineBalance} from '../services/agents/codex/engine-balance.js';
import {grokCredentialConfigured, readGrokAllowance} from '../services/agents/codex/grok-subscription.js';
import {geminiCredentialConfigured} from '../services/agents/codex/gemini-subscription.js';
import {invalidateAccountProbes,readCodexAccountDetails} from '../services/agents/codex/account-details.js';
import {environmentTabs,environmentUsage,closeEnvironmentTabs} from '../services/agents/codex/environment-usage.js';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import type { FastifyPluginAsync, onSendHookHandler } from 'fastify';
import {z} from 'zod';
import {getDb} from '../db/index.js';
import {providerReports} from '../services/provider-reports.js';
import {claudeKeyRoute,claudeEnvironmentId,claudeUsageEngines,visibleClaudeEnvironments} from '../services/agents/claude/providers.js';
import {requirePermission,userHasPermission,userRoleIds} from '../services/rbac.js';
import {userOwnsProject,stillAuthorizedRead,selectsOnly,isAdmin,userCanUseSessionTool,userCanUseToolForProject} from '../auth.js';
import {allCodexEnvironments,getCodexEnvironment,environmentConnection,visibleCodexEnvironments,saveCodexEnvironment,deleteCodexEnvironment,preflightEnvironment,sessionEnvironmentId} from '../services/agents/codex/environments.js';
import {assertEnvironmentUse,canControlEnvironment,canUseEnvironment,canUseSessionEnvironment,environmentGrant,environmentAccessChanged} from '../services/agents/environment-access.js';
import {revokeUserConnections} from '../services/user-connections.js';
import {readAgentManagement} from '../services/agents/management-store.js';
import {readEngineModelsForEnvironment} from '../services/agents/codex/controls.js';
import {getSession,killSession} from '../services/session-manager.js';
import {transferCodexEnvironment} from '../services/agents/codex/environment-transfer.js';
import {validateAccountConnection,probeAccountConnection} from '../services/agents/codex/account-transport.js';

const gzipReport = promisify(gzip);
const compressUsageReport: onSendHookHandler = async (request, reply, payload) => {
  if (reply.statusCode !== 200 || typeof payload !== 'string' || Buffer.byteLength(payload) < 16 * 1024) return payload;
  const vary = String(reply.getHeader('vary') ?? '').split(',').map(value => value.trim()).filter(Boolean);
  if (!vary.some(value => value === '*' || value.toLowerCase() === 'accept-encoding')) {
    reply.header('Vary', [...vary, 'Accept-Encoding'].join(', '));
  }
  const encodings = new Map((request.headers['accept-encoding'] ?? '').toLowerCase().split(',').map(entry => {
    const [coding, ...parameters] = entry.split(';').map(value => value.trim());
    const weight = parameters.find(value => /^q\s*=/.test(value))?.split('=')[1];
    return [coding, weight === undefined ? 1 : Number(weight)] as const;
  }));
  if (!((encodings.get('gzip') ?? encodings.get('*') ?? 0) > 0)) return payload;
  const compressed = await gzipReport(payload, { level: 3 });
  reply.header('Content-Encoding', 'gzip');
  return compressed;
};

const errorStatus=(e:unknown)=>Number((e as {statusCode?:number})?.statusCode)||409;
const usageDate = z.iso.date().optional();
const column=z.enum(['label','cwd','input','cached','uncached','hit','reasoning','output','total']);
const encoded=z.string().max(4096).transform((text,ctx)=>{
  try{return JSON.parse(text) as unknown;}catch{ctx.addIssue({code:'custom',message:'Invalid JSON'});return z.NEVER;}
});
const bound=z.string().max(32).refine(value=>Number.isFinite(Number(value))).optional();
const providerQuery=z.strictObject({
  granularity:z.enum(['day','hour']).default('day'),dimension:z.enum(['hour','day','week','month','total','project']).optional(),
  from:usageDate,to:usageDate,search:z.string().max(256).optional(),project:z.string().max(256).optional(),model:z.string().max(256).optional(),
  sort:column.optional(),direction:z.enum(['asc','desc']).optional(),page:z.coerce.number().int().min(0).max(10_000_000).optional(),
  limit:z.coerce.number().int().min(1).max(100).optional(),version:z.string().regex(/^[a-f0-9]{24}$/).optional(),
  filters:encoded.pipe(z.partialRecord(column,z.strictObject({min:bound,max:bound,text:z.string().max(256).optional()}))).optional(),
  parent:encoded.pipe(z.array(z.string().max(512)).max(1)).optional(),
}).refine(q=>(!q.from||!q.to||q.from<=q.to)&&(!q.parent?.length||q.version));
const usagePageNumber = z.string().regex(/^\d{1,4}$/).transform(Number);
const accountInsightsQuery = z.object({
 dimension:z.enum(rankingDimensions).optional(),
 secondary:z.enum(rankingDimensions).optional(),
 view: z.enum(['periods','rankings','cycle']).optional(),
 since:z.string().regex(/^[a-f0-9]{24}$/).optional(),
 include_rankings:z.enum(['true','false']).transform(v=>v==='true').optional(),
 start_ms:z.string().regex(/^-?\d{1,15}$/).transform(Number).optional(),
 end_ms:z.string().regex(/^-?\d{1,15}$/).transform(Number).optional(),
 granularity: z.enum(['day', 'hour']).optional(),
 from: usageDate,
 to: usageDate,
 limit: usagePageNumber.pipe(z.number().min(1).max(usageReportPageSize)).optional(),
 offset: z.string().regex(/^\d{1,6}$/).transform(Number).optional(),
 version: z.string().regex(/^[a-f0-9]{24}$/).optional(),
}).refine(q => !q.from || !q.to || q.from <= q.to)
  .refine(q=>!q.secondary||q.dimension&&q.dimension!==q.secondary)
  .refine(q=>!q.dimension||q.view==='cycle'||(!q.view&&q.from&&q.from===q.to&&(!q.granularity||q.granularity==='hour'&&q.start_ms!=null)&&q.include_rankings==null))
  .refine(q=>q.view!=='cycle'||!q.from&&!q.to&&!q.granularity&&q.include_rankings==null)
  .refine(q=>!q.include_rankings||q.view==='periods')
  .refine(q=>!q.since||q.view==='periods'&&!q.from&&!q.to&&q.limit==null&&q.offset==null&&!q.version)
  .refine(q=>q.start_ms==null&&q.end_ms==null||(q.view==='rankings'||q.dimension&&q.granularity==='hour')&&q.start_ms!=null&&q.end_ms!=null&&q.start_ms<=q.end_ms);

function reportMembers(userId:string,id:string,group=false){
 const environments=allCodexEnvironments();
 const allowed=(e:typeof environments[number])=>e.enabled && canUseEnvironment('codex',e.id,userId);
 if(group)return environments.filter(e=>{
   if(!allowed(e))return false;
   const balance=cachedEngineBalance(e.id);
   return balance.auth_mode==='api'&&balance.groupKey===id;
 });
 const readable=(e:typeof environments[number])=>allowed(e)&&(e.kind!=='native'||canControlEnvironment(e.id,userId,'codex'));
 const account=environments.find(e=>e.id===id && readable(e));
 if(!account)return [];
 if(account.kind==='account')return [account];
 const shared=sharedKeyAccounts(environments).find(members=>members.includes(account));
 return shared?.every(readable)?shared:[account];
}

function stillVisibleReport(target:ReturnType<typeof usageTargetForEnvironments>,userId:string,group?:string) {
 const members=reportMembers(userId,group??target.ids[0],target.group);
 return members.length===target.ids.length&&usageTargetForEnvironments(members,target.group).key===target.key;
}

async function accountReport(req:import('fastify').FastifyRequest,reply:import('fastify').FastifyReply,
 target:ReturnType<typeof usageTargetForEnvironments>,query:z.infer<typeof accountInsightsQuery>,envelope:object){
 const {granularity='day',view,dimension,secondary,...options}=query;
 reply.header('Cache-Control','private, no-store');

 const metadataOnly=selectsOnly(req,'usage.version','usage.total_rows','usage.partial','usage.next_offset',
   'usage.initialized','usage.view','usage.report_generated_at','usage.timezone','usage.summary.total_tokens');
 let encoded:string|undefined;
 if(options.since&&target.group)return reply.code(400).send({error:'仅单个账号支持按日期增量读取'});
 if(view==='cycle'&&target.group)return reply.code(400).send({error:'本轮排名仅适用于单个订阅账号'});
 if(dimension&&(target.group||getCodexEnvironment(target.ids[0]).kind==='provider'||cachedEngineBalance(target.ids[0]).auth_mode==='api'))
   return reply.code(400).send({error:'分层排名仅适用于单个订阅账号'});
 const usage=view==='cycle'||dimension?readAccountRanking(target,{dimension,secondary,date:options.from,start_ms:options.start_ms,end_ms:options.end_ms,limit:options.limit,offset:options.offset}):
   view==='rankings'?await readUsageRankings(target,granularity,options):
   await readUsageReport(target,granularity,{...options,view,metadataOnly,encodedRows:json=>{encoded=json;}});
 if((target.ids.length>1||encoded||dimension||view==='rankings'||view==='cycle')&&(!stillAuthorizedRead(req)||!isAdmin(req.user!.id)||
     !userHasPermission(req.user!.id,'agent_api')||!stillVisibleReport(target,req.user!.id,(req.params as {group?:string}).group))){
   return reply.code(403).send({error:'账号访问权限已变更'});
 }
 if('cycle' in usage){
   if('overflow' in usage)return reply.code(413).send({error:'排名条目过多'});
   if(options.version&&options.version!==usage.version)return reply.code(409).send({error:'排名报表已更新，请重试'});
 }
 if(!encoded)return {...envelope,usage};
 // Only the worker can supply the validated array. Keep authorization,
 // per-request metadata and the gzip response hook on the regular route.
 const {rows:_,...metadata}=usage;
 reply.type('application/json; charset=utf-8');
 return JSON.stringify(envelope).slice(0,-1)+',"usage":'+JSON.stringify(metadata).slice(0,-1)+',"rows":'+encoded+'}}';
}

const resetCreditRequest=z.strictObject({
 expected_email:z.string().trim().min(1).max(320),
 request_id:z.uuid(),
});

function managedEnvironments() {
  const codex = allCodexEnvironments().map(({id,name,kind,enabled}) => ({id,name,kind,enabled,agent_id:'codex'}));
  const claude = readAgentManagement('claude').providers.map(provider => ({
    id:`claude-provider:${provider.id}`, name:provider.name, enabled:provider.enabled,
    kind:provider.id==='anthropic'?'native':'provider', agent_id:'claude',
  }));
  return [...codex,...claude];
}

// Group for display only. Grants still belong to the original environment IDs.
function engineAccessBindings() {
 const environments=managedEnvironments();
 const ids=new Set(environments.map(env=>env.id));
 const {all,labels}=keyInventory();
 const keys=new Map<string,{key_group_id:string;source_agent_id?:string;grant_id?:string}>();
 for(const members of all){
  const key_group_id='provider:'+members[0].route;
  for(const {route,agent,local} of members){
   const source={key_group_id,...(agent!==library&&{source_agent_id:agent})};
   // A forwarded environment with its own managed source delegates access to that source.
   const grant_id=local&&ids.has(local)?local:undefined;
   keys.set('provider:'+route,{...source,grant_id});
   if(grant_id)keys.set(grant_id,source);
  }
 }
 return environments.map(env=>({
  ...env,...keys.get(env.id),name:labels.get(env.id)??env.name,
 }));
}

type UsageRebuild = {state:'running'|'completed'|'failed'; error?:string};

export const codexEnvironmentRoutes:FastifyPluginAsync=async app=>{
  // Keep the published Codex metadata route for clients predating session.launch_models.
  const modelsQuery = z.strictObject({project_id:z.string().trim().min(1),environment_id:z.string().trim().min(1)});
  app.get<{Querystring:{project_id?:string;environment_id?:string}}>('/scheduled-tasks/codex-models',async(req,reply)=>{
    const input=modelsQuery.safeParse(req.query);
    if (!input.success) return reply.code(400).send({error:'缺少或无效的查询参数',fields:inputErrorFields(input.error)});
    const {project_id,environment_id}=input.data;
    if (!getDb().prepare('SELECT 1 FROM projects WHERE id=?').get(project_id) || !userOwnsProject(req.user!.id,project_id)) return reply.code(404).send({error:'找不到可访问的项目'});
    if (!userCanUseToolForProject(req.user!.id,project_id,'session','codex')) return reply.code(403).send({error:'无权使用该项目'});
    // The environment adapter intentionally hides missing, disabled and private engines alike.
    if (!canUseEnvironment('codex',environment_id,req.user!.id)) return reply.code(404).send({error:'找不到可访问的环境'});
    try { return {models:await readEngineModelsForEnvironment(environment_id)}; } catch(e) { return reply.code((e as {statusCode?:number}).statusCode || 503).send({error:e instanceof Error?e.message:'读取模型失败'}); }
  });

 const reports=providerReports('claude');
 const rebuilds = new Map<string, {status:UsageRebuild; collection:Promise<void>; completion:Promise<void>}>();
 app.addHook('onClose', async () => {
   await reports.stop();
   await Promise.allSettled([...rebuilds.values()].map(rebuild => rebuild.completion));
 });
 initAccountUsage();
 initAccountStatus();
 initEngineBalance();
 const describe=<Environment extends Pick<ReturnType<typeof allCodexEnvironments>[number],'id'|'kind'|'provider'>>(environment:Environment)=>{
  const balance=cachedEngineBalance(environment.id);
  const providerId=environment.kind==='provider'?environment.provider:undefined;
  const grok=providerId?grokCredentialConfigured(providerId):false;
  const gemini=providerId?geminiCredentialConfigured(providerId):false;
  return {...environment,auth_mode:grok?'grok':gemini?'gemini':balance.auth_mode,balance_group:balance.groupKey??null,
   source:environment.kind==='native'?'managed_host':environment.kind==='provider'?'managed_provider':'system_user'};
 };
 app.get('/claude/environments',async(req,reply)=>{
  if(!requirePermission(req,reply,'agent_api','read'))return;
  return {
   current:'anthropic',
   environments:uniqueKeyChoices(visibleClaudeEnvironments(req.user!.id).map(item=>item.kind==='native'?{...item,id:'anthropic',api_key_id:'_claude_anthropic'}:{...item,api_key_id:claudeKeyRoute(item.provider)}),undefined,undefined,true),
  };
 });
 const claudeProvider = (id:string,userId:string) => visibleClaudeEnvironments(userId).find(item=>item.id===claudeEnvironmentId(id));
 app.get<{Params:{id:string}}>('/claude/environments/:id/insights',{onSend:compressUsageReport},async(req,reply)=>{
  if(!requirePermission(req,reply,'agent_api','read'))return;
  if(req.user!.role!=='admin')return reply.code(403).send({error:'仅管理员可查看 Provider 用量'});
  const provider=claudeProvider(req.params.id,req.user!.id);
  if(!provider)return reply.code(404).send({error:'Provider 不存在或无权访问'});
  const query=providerQuery.safeParse(req.query);
  if(!query.success)return reply.code(400).send({error:'无效的报表范围、筛选或分页参数'});
  reply.header('Cache-Control','private, no-store');
  const engine=claudeUsageEngines(req.user!.id).find(item=>item.id===provider.id);
  const {granularity,...options}=query.data;
  const body=await reports.read(req.user!.id,[provider.id,...(engine?.aliases??[])],granularity,options);
  if(!isAdmin(req.user!.id)||!userHasPermission(req.user!.id,'agent_api')||!claudeProvider(req.params.id,req.user!.id))
    return reply.code(403).send({error:'Provider 访问权限已变更'});
  return reply.type('application/json').send(body);
 });
 app.get<{Params:{id:string}}>('/claude/environments/:id/balance',async(req,reply)=>{
  if(!requirePermission(req,reply,'agent_api','read'))return;
  if(req.user!.role!=='admin')return reply.code(403).send({error:'仅管理员可查看 Provider 余额'});
  const provider=claudeProvider(req.params.id,req.user!.id);
  if(!provider)return reply.code(404).send({error:'Provider 不存在或无权访问'});
  const query=z.strictObject({refresh:z.literal('1').optional()}).safeParse(req.query);
  if(!query.success)return reply.code(400).send({error:'无效的刷新参数'});
  reply.header('Cache-Control','private, no-store');
  const route=claudeKeyRoute(provider.provider);
  const wallet=await readSharedWallet(route==='native'?'native':'provider:'+route,!!query.data.refresh);
  if(!isAdmin(req.user!.id)||!userHasPermission(req.user!.id,'agent_api')||!claudeProvider(req.params.id,req.user!.id))
    return reply.code(403).send({error:'Provider 访问权限已变更'});
  return wallet;
 });
 app.get<{Params:{id:string}}>('/codex/environments/:id/insights',{onSend:compressUsageReport},async(req,reply)=>{
  if(!requirePermission(req,reply,'agent_api','read'))return;
  const accounts=reportMembers(req.user!.id,req.params.id);
  if(!accounts.length)return reply.code(404).send({error:'账号不存在或无权访问'});
  if(req.user!.role!=='admin')return reply.code(403).send({error:'仅管理员可查看账号详情'});
  const query = accountInsightsQuery.safeParse(req.query);
  if (!query.success) return reply.code(400).send({ error: '无效的用量日期、粒度或分页参数' });
  return accountReport(req,reply,usageTargetForEnvironments(accounts,false),query.data,
    {sources:accounts.map(accountUsageSources),rebuild:rebuilds.get(req.params.id)?.status});
 });
 app.get<{Params:{id:string}}>('/codex/environments/:id/reset-credits',async(req,reply)=>{
  if(!requirePermission(req,reply,'agent_api','read'))return;
  const account=visibleCodexEnvironments(req.user!.id).find(e=>e.id===req.params.id&&e.enabled&&e.kind!=='provider');
  if(!account||account.kind==='native'&&!canControlEnvironment(account.id,req.user!.id,'codex'))return reply.code(404).send({error:'账号不存在或无权访问'});
  if(req.user!.role!=='admin')return reply.code(403).send({error:'仅管理员可查看账号详情'});
  reply.header('Cache-Control','private, no-store');
  return publicAccountStatus(account.id);
 });
 app.post<{Params:{id:string}}>('/codex/environments/:id/reset-credits/redeem',async(req,reply)=>{
  if(!requirePermission(req,reply,'agent_api','read'))return;
  const account=visibleCodexEnvironments(req.user!.id).find(e=>e.id===req.params.id&&e.enabled&&e.kind!=='provider');
  if(!account||!canControlEnvironment(account.id,req.user!.id,'codex'))return reply.code(404).send({error:'账号不存在或无权控制'});
  if(req.user!.role!=='admin'||req.apiKeyGrants||req.headers.authorization)
   return reply.code(403).send({error:'请由管理员在网页账号详情中确认重置'});
  const input=resetCreditRequest.safeParse(req.body);
  if(!input.success)return reply.code(400).send({error:'无效的重置请求'});
  reply.header('Cache-Control','private, no-store');
  const result=await redeemAccountReset(account.id,input.data.expected_email,input.data.request_id);
  switch(result.rejected) {
   case 'busy':return reply.code(409).send({error:'此账号已有重置请求正在处理'});
   case 'accountChanged':return reply.code(409).send({error:'Codex 登录账号已变更，请刷新并确认账号'});
   case 'unsupported':return reply.code(409).send({error:'此 Codex 环境不支持订阅额度重置'});
   case 'unavailable':return reply.code(503).send({error:'暂时无法核对 Codex 账号，请稍后重试'});
   default:return result;
  }
 });
 app.get<{Params:{id:string}}>('/users/:id/codex-environments',async(req,reply)=>{
  if(!requirePermission(req,reply,'users','read')||!requirePermission(req,reply,'settings','read'))return;
  const user=getDb().prepare('SELECT id,role,disabled FROM users WHERE id=?').get(req.params.id) as {id:string;role:string;disabled:number}|undefined;
  if(!user)return reply.code(404).send({error:'用户不存在'});
  return {environments:engineAccessBindings().map(e=>({...e,access:environmentGrant(e.grant_id??e.id,user.id),
    effective:!user.disabled&&e.enabled&&canUseEnvironment(e.agent_id,e.id,user.id),
    can_control:!user.disabled&&e.enabled&&canControlEnvironment(e.id,user.id,e.agent_id),
  })),administrator:user.role==='admin'};
 });
 app.put<{Params:{id:string};Body:{entries?:unknown}}>('/users/:id/codex-environments',async(req,reply)=>{
  if(!requirePermission(req,reply,'users','write')||!requirePermission(req,reply,'settings','write'))return;
  const user=getDb().prepare('SELECT id,role FROM users WHERE id=?').get(req.params.id) as {id:string;role:string}|undefined;
  if(!user)return reply.code(404).send({error:'用户不存在'});
  if(user.role==='admin')return reply.code(400).send({error:'管理员始终可以使用已配置的 Engine'});
  if(userRoleIds(user.id).some(id=>id!=='member')&&!requirePermission(req,reply,'roles','write'))return;
  const entries=req.body?.entries, valid=new Set(managedEnvironments().map(e=>e.id));
  if(!Array.isArray(entries)||entries.length>200||entries.some(e=>!e||typeof e!=='object'||typeof e.id!=='string'||!valid.has(e.id)||!['inherit','allow','use','deny'].includes(e.access))||new Set(entries.map(e=>e.id)).size!==entries.length)return reply.code(400).send({error:'Engine 授权无效'});
  const db=getDb();
  const remove=db.prepare('DELETE FROM agent_environment_user_access WHERE environment_id=? AND user_id=?');
  const save=db.prepare(`INSERT INTO agent_environment_user_access(environment_id,user_id,allowed,can_control) VALUES(?,?,?,?)
    ON CONFLICT(environment_id,user_id) DO UPDATE SET allowed=excluded.allowed,can_control=excluded.can_control`);
  db.transaction(()=>{
    for(const entry of entries) {
      if(entry.access==='inherit') remove.run(entry.id,user.id);
      else save.run(entry.id,user.id,Number(entry.access!=='deny'),Number(entry.access==='allow'));
    }
  })();
  revokeUserConnections(user.id);
  environmentAccessChanged();
  const affected=getDb().prepare(`SELECT id FROM sessions WHERE created_by_user_id=? AND status IN ('pending','running','detached','released')`).all(user.id) as Array<{id:string}>;
  const denied=affected.map(row=>getSession(row.id)).filter((session):session is NonNullable<typeof session>=>
    !!session&&!canUseSessionEnvironment(session,user.id));
  const stopped=await Promise.allSettled(denied.map(session=>killSession(session.id)));
  const failures=denied.filter((_,index)=>{const result=stopped[index];return result.status==='rejected'||result.value!==true;}).map(session=>session.id);
  if(failures.length)return reply.code(503).send({error:'Engine 授权已更新，但部分运行会话未能停止',session_ids:failures});
  return {ok:true};
 });
 app.get<{Querystring:{management?:string}}>('/codex/environments',async(req,reply)=>{
  if(req.query.management==='true'){
   if(!requirePermission(req,reply,'settings','write'))return;
   return {environments:allCodexEnvironments().map(describe),users:getDb().prepare('SELECT id,username,display_name,role FROM users WHERE disabled=0 ORDER BY username').all()};
  }
  if(!requirePermission(req,reply,'agent_api','read'))return;
  const environments=uniqueKeyChoices(visibleCodexEnvironments(req.user!.id).map(environment => {
   const summary=describe(environment);
   const canReadPlan=summary.auth_mode!=='api' && environment.kind!=='provider' &&
     (environment.kind!=='native'||canControlEnvironment(environment.id,req.user!.id,'codex'));
   const plan=canReadPlan ? cachedAccountStatus(environment.id).account?.plan : null;
   return {...summary,can_control:canControlEnvironment(environment.id,req.user!.id,'codex'),api_key_id:environment.provider??(summary.auth_mode==='api'?'native':subscriptionAlias(environment.id)),subscription_plan:typeof plan==='string'&&plan.trim() ? plan.trim().slice(0,40) : null};
  }),undefined,undefined,true);
  if(req.user!.role!=='admin')return {environments};
  const representatives=walletRepresentatives(environments);
  return {environments:environments.map(e=>({...e,wallet_key_id:representatives.get(e.id)}))};
 });
 app.get<{Params:{id:string};Querystring:{refresh?:string}}>('/codex/environments/:id/balance',async(req,reply)=>{
  if(!requirePermission(req,reply,'agent_api','read'))return;
  const e=visibleCodexEnvironments(req.user!.id).find(e=>e.id===req.params.id&&e.enabled);
  if(!e||e.kind==='native'&&!canControlEnvironment(e.id,req.user!.id,'codex'))return reply.code(404).send({error:'环境不存在或无权访问'});
  if(req.user!.role!=='admin')return reply.code(403).send({error:'仅管理员可查看余额'});
  if(req.query.refresh!==undefined&&req.query.refresh!=='1')return reply.code(400).send({error:'refresh 须为 1'});
  if(req.query.refresh==='1'&&managedWallet(e)){
    await collectEngineBalance(e.id);
    if(!isAdmin(req.user!.id)||!userHasPermission(req.user!.id,'agent_api')||!canUseEnvironment('codex',e.id,req.user!.id)
      ||e.kind==='native'&&!canControlEnvironment(e.id,req.user!.id,'codex'))
      return reply.code(403).send({error:'环境访问权限已变更'});
  }
  reply.header('Cache-Control','private, no-store');return cachedEngineBalance(e.id);
 });
 app.get<{Params:{group:string};Querystring:{granularity?:string}}>('/codex/balance-groups/:group/insights',{onSend:compressUsageReport},async(req,reply)=>{
  if(!requirePermission(req,reply,'agent_api','read'))return;
  if(req.user!.role!=='admin')return reply.code(403).send({error:'仅管理员可查看余额详情'});
  if(!/^[a-f0-9]{64}$/.test(req.params.group))return reply.code(404).send({error:'上游不存在或无权访问'});
  const members=reportMembers(req.user!.id,req.params.group,true);
  if(!members.length||members.length>100)return reply.code(404).send({error:'上游不存在或无权访问'});
  const query=accountInsightsQuery.safeParse(req.query);
  if(!query.success)return reply.code(400).send({error:'无效的用量日期、粒度或分页参数'});
  return accountReport(req,reply,usageTargetForEnvironments(members,true),query.data,
    {sources:members.map(accountUsageSources)});
 });
 app.get<{Params:{id:string}}>('/codex/environments/:id/grok-allowance',async(req,reply)=>{
  if(!requirePermission(req,reply,'agent_api','read'))return;
  const environment=visibleCodexEnvironments(req.user!.id).find(item=>item.id===req.params.id&&item.kind==='provider'&&item.enabled);
  if(!environment?.provider)return reply.code(404).send({error:'Grok 订阅不存在或无权访问'});
  reply.header('Cache-Control','private, no-store');
  try{return {allowance:await readGrokAllowance(environment.provider)};}
  catch(error){
   const status=Number((error as {statusCode?:number}).statusCode);
   return reply.code(status===404?404:502).send({error:error instanceof Error?error.message:'读取 Grok 订阅额度失败'});
  }
 });
 app.get<{Params:{id:string}}>('/codex/environments/:id/quota',async(req,reply)=>{
  if(!requirePermission(req,reply,'agent_api','read'))return;
  const account=visibleCodexEnvironments(req.user!.id).find(e=>e.id===req.params.id&&(e.kind==='account'||e.kind==='native')&&e.enabled);
  if(!account)return reply.code(404).send({error:'账号不存在或无权访问'});
  // The implicit host environment is visible for creation, but its account is private.
  if(account.kind==='native'&&!canControlEnvironment(account.id,req.user!.id,'codex'))return {quota:null,reason:'not_applicable'};
  reply.header('Cache-Control','private, no-store');
  const status=cachedAccountStatus(account.id);
  if(status.reason==='not_applicable')return {quota:null,reason:'not_applicable',message:'此账号未登录 ChatGPT，无法读取订阅额度'};
  if(status.quota)return {quota:status.quota};
  return reply.code(503).send({quota:null,reason:'unavailable',error:status.error||'等待后台每分钟采集账号额度'});
 });
 app.get<{Params:{id:string};Querystring:{file?:string}}>('/codex/environments/:id/config-files',async(req,reply)=>{
  if(!requirePermission(req,reply,'settings',req.params.id==='native'?'read':'write'))return;
  if(req.params.id==='native'&&req.query.file&&!canControlEnvironment('native',req.user!.id,'codex'))return reply.code(403).send({error:'无权查看该账号配置文件'});
  reply.header('Cache-Control','private, no-store');try{return await accountConfigFiles(req.params.id,req.query.file?'read':'list',req.query.file);}catch(e){return reply.code(errorStatus(e)).send({error:e instanceof Error?e.message:'读取文件失败'});}
 });
 app.put<{Params:{id:string};Body:{file?:string;content?:unknown;revision?:unknown}}>('/codex/environments/:id/config-files',async(req,reply)=>{
  if(!requirePermission(req,reply,'settings','write'))return;
  reply.header('Cache-Control','private, no-store');try{
   const result=await accountConfigFiles(req.params.id,'write',req.body?.file,req.body?.content,req.body?.revision);
   invalidateAccountProbes();
   return result;
  }catch(e){return reply.code(errorStatus(e)).send({error:e instanceof Error?e.message:'保存文件失败'});}
 });
 app.get<{Params:{id:string};Querystring:{refresh?:string}}>('/codex/environments/:id/details',async(req,reply)=>{
  if(!requirePermission(req,reply,'settings',req.params.id==='native'?'read':'write'))return;
  try {
   if (selectsOnly(req,'details.id')) {
     const account=getCodexEnvironment(req.params.id);
     if (account.enabled && !account.retired && (account.kind==='native' || account.kind==='account')) {
       return reply.header('Cache-Control','private, no-store').send({details:{id:account.id}});
     }
   }
   const details=await readCodexAccountDetails(req.params.id,req.query.refresh==='true');
   if(req.params.id==='native'&&!canControlEnvironment('native',req.user!.id,'codex'))details.authentication={...details.authentication,email:null,plan:null};
   reply.header('Cache-Control','private, no-store');return {details};
  }catch(error){return reply.code(errorStatus(error)).send({error:error instanceof Error?error.message:'无法读取该用户的 Codex 详情',stage:(error as {stage?:string}).stage||'account_details'});}
 });
 app.get<{Params:{id:string}}>('/codex/environments/:id/usage',async(req,reply)=>{if(!requirePermission(req,reply,'settings','write'))return;try{getCodexEnvironment(req.params.id);
   if (selectsOnly(req,'tabs.id')) return {tabs:environmentTabs(req.params.id).map(({id})=>({id}))};
   return await environmentUsage(req.params.id);}catch(e){return reply.code(errorStatus(e)).send({error:e instanceof Error?e.message:'读取占用情况失败'});}});
 app.post<{Params:{id:string};Querystring:{background?:string}}>('/codex/environments/:id/insights/rebuild',async(req,reply)=>{
  if(!requirePermission(req,reply,'settings','write')||!requirePermission(req,reply,'agent_api','write'))return;
  if(req.user!.role!=='admin')return reply.code(403).send({error:'仅管理员可重建用量统计'});
  try{
   if (req.query.background !== undefined && !['true','false'].includes(req.query.background))
     return reply.code(400).send({error:'background must be true or false'});
   const {id} = getCodexEnvironment(req.params.id);
   let rebuild = rebuilds.get(id);
   if (rebuild?.status.state !== 'running') {
     const job = tryRunUsageJob({kind:'collect',account:id,options:{rebuild:true,preserveExisting:true}});
     if (!job) return reply.code(503).send({error:'用量重建队列暂不可用，请稍后重试'});
     for (const [key, entry] of rebuilds) {
       if (rebuilds.size < 64) break;
       if (entry.status.state !== 'running') rebuilds.delete(key);
     }
     const status:UsageRebuild = {state:'running'};
     const completion = job.then(() => refreshUsageReports()).then(() => {
       status.state = 'completed';
     }, error => {
       status.state = 'failed';
       status.error = error instanceof Error ? error.message : '重建失败，原统计已保留';
       throw error;
     });
     rebuild = {status, collection:job, completion};
     rebuilds.set(id, rebuild);
     void completion.catch(error => app.log.warn({err:error}, 'Codex usage rebuild did not complete'));
   }
   reply.header('Cache-Control','private, no-store');
   if (req.query.background === 'true') return reply.code(202).send({ok:true,rebuild:rebuild.status});
   // This mode historically succeeded once collection completed even if the
   // report worker needed its existing retry. The background receipt covers both.
   await rebuild.collection;
   await rebuild.completion.catch(() => {});
   return {ok:true};
  }
  catch(e){return reply.code(errorStatus(e)).send({error:e instanceof Error?e.message:'重建失败，原统计已保留'});}
 });
 app.post<{Params:{id:string};Body:{session_ids?:unknown}}>('/codex/environments/:id/close-tabs', {
  schema: { description: 'Close selected agents with settings write and monitor delete permissions. Agents targeted by enabled scheduled tasks stay open with a per-agent error.' },
 }, async(req,reply)=>{
  if(!requirePermission(req,reply,'settings','write')||!requirePermission(req,reply,'monitor','delete'))return;
  const ids=req.body?.session_ids;if(!Array.isArray(ids)||!ids.length||ids.length>100||ids.some(id=>typeof id!=='string'||id.length>100))return reply.code(400).send({error:'请选择 1–100 个 agent'});
  try{return {results:await closeEnvironmentTabs(req.params.id,[...new Set(ids)])};}catch(e){return reply.code(errorStatus(e)).send({error:e instanceof Error?e.message:'删除 agent 失败'});}
 });
 app.post('/codex/environments',async(req,reply)=>{if(!requirePermission(req,reply,'settings','write'))return;try{return {environment:describe(await saveCodexEnvironment(req.body))};}catch(e){return reply.code(errorStatus(e)).send({error:e instanceof Error?e.message:'保存失败'});}});
 app.put<{Params:{id:string}}>('/codex/environments/:id',async(req,reply)=>{if(!requirePermission(req,reply,'settings','write'))return;try{return {environment:describe(await saveCodexEnvironment(req.body,req.params.id))};}catch(e){return reply.code(errorStatus(e)).send({error:e instanceof Error?e.message:'保存失败'});}});
 app.delete<{Params:{id:string}}>('/codex/environments/:id',async(req,reply)=>{if(!requirePermission(req,reply,'settings','write'))return;try{await deleteCodexEnvironment(req.params.id);return {ok:true};}catch(e){return reply.code(errorStatus(e)).send({error:e instanceof Error?e.message:'删除失败'});}});
 app.post('/codex/environments/check-connection',async(req,reply)=>{
  if(!requirePermission(req,reply,'settings','write'))return;
  try {
   const c=validateAccountConnection(req.body);
   const id=(req.body as {environment_id?:unknown})?.environment_id;
   if(c.authMethod==='password'&&!c.password&&typeof id==='string'){const prior=getCodexEnvironment(id);if(prior.connection?.username===c.username&&prior.connection.port===c.port)c.password=environmentConnection(prior).password;}
   const projectId=(req.body as {project_id?:unknown})?.project_id;
   const projectPath=typeof projectId==='string'?(getDb().prepare('SELECT path FROM projects WHERE id=?').get(projectId) as {path:string}|undefined)?.path:undefined;
   if(projectId&&!projectPath)return reply.code(400).send({error:'测试项目不存在'});
   const result=await probeAccountConnection(c,projectPath);
   const duplicate=allCodexEnvironments().some(other=>other.id!==id&&other.kind==='account'&&other.enabled
    &&other.connection?.username===c.username&&other.connection.codexHome===c.codexHome);
   return {ok:true,models:result.models,checks:[
    ...duplicate?[{stage:'usage_duplicate',ok:false,message:'同一系统用户及历史目录已登记，请勿重复汇总'}]:[],{stage:'ssh_connection',ok:true,message:'本机 SSH 认证成功'},{stage:'codex_authentication',ok:true,message:'已复用目标系统用户的 Codex 登录状态'},{stage:'models',ok:true,message:`检测到 ${result.models.length} 个可用模型`},...result.history?[{stage:'usage_history',ok:result.history!=='unavailable',message:result.history==='readable'?'历史目录可读，回执格式由后台核对':result.history==='waiting'?'等待首条原生用量记录':'历史目录不可读，Token 采集受限'}]:[],...projectPath?[{stage:'project_access',ok:true,message:'目标系统用户可读写测试项目'}]:[]]};
  }catch(e){return {ok:false,checks:[{stage:(e as {stage?:string}).stage||'configuration',ok:false,message:e instanceof Error?e.message:'预检失败'}]};}
 });
 app.post<{Params:{id:string};Body:{project_id?:string}}>('/codex/environments/:id/preflight',async(req,reply)=>{
  if(req.body?.project_id){
   if(!userCanUseToolForProject(req.user!.id,req.body.project_id,'session','codex'))return reply.code(403).send({error:'无权使用该项目'});
   try{assertEnvironmentUse('codex',req.params.id,req.user!.id);}catch{return reply.code(403).send({error:'无权使用该 Codex 环境'});}
  }else if(!requirePermission(req,reply,'settings','write'))return;
  const path=req.body?.project_id?(getDb().prepare('SELECT path FROM projects WHERE id=?').get(req.body.project_id) as {path:string}|undefined)?.path:undefined;
  if(req.body?.project_id&&!path)return reply.code(404).send({error:'项目不存在'});
  return preflightEnvironment(req.params.id,path);
 });
 const own=(id:string,userId:string)=>{const s=getSession(id);return s&&(s.cli_type==='codex'||s.cli_type==='claude')&&s.created_by_user_id===userId&&userCanUseSessionTool(userId,id,s.cli_type,s.mode==='terminal'?'terminal':'session')?s:null;};
 app.get<{Params:{id:string}}>('/sessions/:id/environments',async(req,reply)=>{
  const s=own(req.params.id,req.user!.id);if(!s)return reply.code(404).send({error:'Session not found'});
  if(s.cli_type==='claude'){
   const current=claudeEnvironmentId(s.agent_environment_id || 'anthropic');
   const options=visibleClaudeEnvironments(req.user!.id).map(env=>({...env,api_key_id:claudeKeyRoute(env.provider)}));
   return {current,environments:uniqueKeyChoices(options,undefined,current).map(({api_key_id:_,...env})=>env)};
  }
  const current=sessionEnvironmentId(s);
  const options=visibleCodexEnvironments(req.user!.id,true).map(env=>({...env,api_key_id:env.provider}));
  return {current,environments:uniqueKeyChoices(options,undefined,current).map(({api_key_id:_,...env})=>describe(env))};
 });
 app.get<{Params:{id:string;environment:string}}>('/sessions/:id/environments/:environment/models',async(req,reply)=>{
  if(!own(req.params.id,req.user!.id))return reply.code(404).send({error:'Session not found'});
  if(!requirePermission(req,reply,'agent_api','read'))return;
  try{
   const session=getSession(req.params.id)!;
   if(session.cli_type==='claude'){
    const {canUseClaudeEnvironment,claudeProviderModelsForEnvironment,claudeModelChoice,claudeProviderChoiceForEnvironment}=await import('../services/agents/claude/providers.js');
    if(!canUseClaudeEnvironment(req.params.environment,req.user!.id))throw Object.assign(Error('无权使用所选 Claude Provider'),{statusCode:403});
    const models=claudeProviderModelsForEnvironment(req.params.environment);
    const preferred=claudeProviderChoiceForEnvironment(req.params.environment)?.defaultModel;
    return reply.header('Cache-Control','private, no-store').send({
      models:models.map(model=>claudeModelChoice(req.params.environment,model)),state:'ready',
      default_model:preferred??models[0]??null,checked_at:null,
    });
   }
   assertEnvironmentUse(session.cli_type||'codex',req.params.environment,req.user!.id);
   return reply.header('Cache-Control','private, no-store').send(cachedEngineModelCatalog(req.params.environment));
  }
  catch(e){return reply.code(errorStatus(e)).send({error:e instanceof Error?e.message:'模型预检失败'});}
 });
 app.post<{Params:{id:string;environment:string}}>('/sessions/:id/environments/:environment/preflight',async(req,reply)=>{
  const session=own(req.params.id,req.user!.id);if(!session)return reply.code(404).send({error:'Session not found'});
  if(!requirePermission(req,reply,'agent_api','write'))return;
  try{
   if(session.cli_type==='claude'){
    const provider=await import('../services/agents/claude/providers.js');
    const environmentId=provider.claudeEnvironmentId(req.params.environment);
    assertEnvironmentUse('claude',environmentId,req.user!.id);
    const requestedModel=typeof (req.body as {model?:unknown} | null)?.model==='string'?(req.body as {model:string}).model:'';
    const models=provider.claudeProviderModelsForEnvironment(environmentId);
    let message=`已读取 ${models.length} 个 Claude 模型`;
    if(requestedModel){
     const runtimeProvider=provider.claudeRuntimeProvider({agent_environment_id:environmentId});
     if(!runtimeProvider)throw Error('无法读取目标 Claude Provider');
     const observed=await provider.verifyClaudeProviderModel(runtimeProvider,requestedModel);
     message=`模型 ${observed} 与所选模型一致`;
    }
    return {ok:true,checks:[{stage:'provider',ok:true,message}],models:models.map(model=>provider.claudeModelChoice(environmentId,model))};
   }
   assertEnvironmentUse('codex',req.params.environment,req.user!.id);
   const path=session.project_id?(getDb().prepare('SELECT path FROM projects WHERE id=?').get(session.project_id) as {path:string}|undefined)?.path:undefined;
   const result=await preflightEnvironment(req.params.environment,path);
   return {...result,...result.ok?{models:await readEngineModelsForEnvironment(req.params.environment)}:{}};
  }catch(e){return reply.code(errorStatus(e)).send({error:e instanceof Error?e.message:'预检失败'});}
 });
 app.post<{Params:{id:string};Body:{environment_id:string;model?:string;effort?:string;provider?:string;service_tier?:string;expected_native_id?:string}}>('/sessions/:id/environment',async(req,reply)=>{
  if(!requirePermission(req,reply,'agent_api','write'))return;
  const session=own(req.params.id,req.user!.id);if(!session)return reply.code(404).send({error:'Session not found'});
  const p=req.body;
  if(!p||typeof p.environment_id!=='string')return reply.code(400).send({error:'请选择环境、模型和推理强度'});
  const preserve=session.cli_type==='codex'&&p.expected_native_id!==undefined&&p.model===undefined&&p.effort===undefined&&p.provider===undefined&&p.service_tier===undefined;
  const preference=typeof p.model==='string'&&typeof p.effort==='string'&&p.model.length<=200&&p.effort.length<=30&&
    (p.provider===undefined||typeof p.provider==='string')?{model:p.model,effort:p.effort,provider:p.provider,service_tier:p.service_tier}:undefined;
  if(!preserve&&!preference)return reply.code(400).send({error:'请选择环境、模型和推理强度'});
  const validEnvironment=/^[a-z][a-z0-9_.-]{0,63}(?::[a-z0-9][a-z0-9_.-]{0,63})?$/.test(p.environment_id)||
   session.cli_type==='codex'&&/^provider:_(?:key_[a-f0-9]{24}|claude_[a-z0-9][a-z0-9_.-]{0,63})$/.test(p.environment_id);
  if(!validEnvironment||preference&&(preference.model!==preference.model.trim()||/[\x00-\x1f\x7f]/.test(preference.model)))return reply.code(400).send({error:'Provider 或模型格式无效'});
  if(p.expected_native_id!==undefined&&(typeof p.expected_native_id!=='string'||!p.expected_native_id||p.expected_native_id.length>2048))
   return reply.code(400).send({error:'无效的原生会话标识'});
  try{
   if(session.cli_type==='claude'){
    const {readAgentRuntime}=await import('../services/agents/session.js');
    const {claudeProviderModelsForEnvironment,claudeEnvironmentId}=await import('../services/agents/claude/providers.js');
    if((await readAgentRuntime(session)).state==='running')return reply.code(409).send({error:'Claude 会话正在执行，请完成后切换 Provider'});
    const environmentId=claudeEnvironmentId(p.environment_id);
    assertEnvironmentUse('claude',environmentId,req.user!.id);
    const providerModels=claudeProviderModelsForEnvironment(environmentId);
    if(!preference||!providerModels.includes(preference.model))throw Object.assign(Error('模型不属于所选 Claude Provider'),{statusCode:400});
    const {newSessionConversation}=await import('../services/session-manager.js');
    const {claudeAdapter}=await import('../services/agents/claude/adapter.js');
    const claudePreference={model:preference.model,effort:''};
    if(!claudeAdapter.lifecycle?.prepareFresh)throw Error('Claude Agent 不支持新开会话');
    const result=await newSessionConversation(req.params.id,claudePreference,{environmentId:environmentId||'',prepare:context=>claudeAdapter.lifecycle!.prepareFresh!({...context,session:{...context.session,agent_environment_id:environmentId||null}},claudePreference)},p.expected_native_id);
    if(!result.ok)return reply.code(409).send({error:result.error});
    return {...result,session:getSession(req.params.id)};
   }
   const result=await transferCodexEnvironment(req.params.id,req.user!.id,p.environment_id,preference,p.expected_native_id);if(!result.ok)return reply.code(p.expected_native_id&&result.submission==='unknown'?503:409).send({error:result.error});return {...result,session:getSession(req.params.id)};
  }
  catch(e){return reply.code(errorStatus(e)).send({error:e instanceof Error?e.message:'环境切换失败，原会话已保留'});}
 });
};
