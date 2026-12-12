import {tryRunUsageJob} from '../services/agents/codex/usage-collection-jobs.js';
import {accountConfigFiles} from '../services/agents/codex/account-config-files.js';
import {accountUsageSources,initAccountUsage} from '../services/agents/codex/account-usage.js';
import {readUsageReport,refreshUsageReports,usageReportPageSize,usageReportTarget} from '../services/agents/codex/usage-reports.js';
import {cachedAccountStatus,initAccountStatus,publicAccountStatus,redeemAccountReset} from '../services/agents/codex/account-status.js';
import {cachedEngineBalance,cachedEngineModelCatalog,initEngineBalance} from '../services/agents/codex/engine-balance.js';
import {readCodexAccountDetails} from '../services/agents/codex/account-details.js';
import {environmentUsage,closeEnvironmentTabs} from '../services/agents/codex/environment-usage.js';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import type { FastifyPluginAsync, onSendHookHandler } from 'fastify';
import {z} from 'zod';
import {getDb} from '../db/index.js';
import {requirePermission,userHasPermission,userRoleIds} from '../services/rbac.js';
import {userCanUseSessionTool,userCanUseToolForProject} from '../auth.js';
import {allCodexEnvironments,getCodexEnvironment,environmentConnection,visibleCodexEnvironments,saveCodexEnvironment,deleteCodexEnvironment,preflightEnvironment,sessionEnvironmentId} from '../services/agents/codex/environments.js';
import {assertEnvironmentUse,canControlEnvironment,canUseEnvironment,canUseSessionEnvironment,environmentUserOverride,environmentAccessChanged} from '../services/agents/environment-access.js';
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
const usagePageNumber = z.string().regex(/^\d{1,4}$/).transform(Number);
const accountInsightsQuery = z.object({
 granularity: z.enum(['day', 'hour']).optional(),
 from: usageDate,
 to: usageDate,
 limit: usagePageNumber.pipe(z.number().min(1).max(usageReportPageSize)).optional(),
 offset: usagePageNumber.pipe(z.number().max(5000)).optional(),
}).refine(q => !q.from || !q.to || q.from <= q.to);

const resetCreditRequest=z.strictObject({
 expected_email:z.string().trim().min(1).max(320),
 request_id:z.uuid(),
});

const claudeEnvironmentSummary=async(userId:string)=>import('../services/agents/claude/providers.js').then(({enabledClaudeProviders,claudeEnvironmentName,canControlClaudeEnvironment})=>({
 environments:[
  {id:'claude-provider:anthropic',name:'Anthropic 原生',kind:'native' as const,enabled:true,auth_mode:'api' as const,provider:'anthropic',can_control:canControlClaudeEnvironment('claude-provider:anthropic',userId)},
  ...enabledClaudeProviders().filter(provider=>provider.id!=='anthropic').map(provider=>{const id=claudeEnvironmentName(provider.id);return {id,name:provider.name,kind:'provider' as const,enabled:provider.enabled,auth_mode:'api' as const,provider:provider.id,can_control:canControlClaudeEnvironment(id,userId)};}),
 ],
}));
type UsageRebuild = {state:'running'|'completed'|'failed'; error?:string};

export const codexEnvironmentRoutes:FastifyPluginAsync=async app=>{
 const rebuilds = new Map<string, {status:UsageRebuild; collection:Promise<void>; completion:Promise<void>}>();
 app.addHook('onClose', async () => {
   await Promise.allSettled([...rebuilds.values()].map(rebuild => rebuild.completion));
 });
 initAccountUsage();
 initAccountStatus();
 initEngineBalance();
 const describe=<Environment extends Pick<ReturnType<typeof allCodexEnvironments>[number],'id'|'kind'>>(environment:Environment)=>{
  const balance=cachedEngineBalance(environment.id);
  return {...environment,auth_mode:balance.auth_mode,balance_group:balance.groupKey??null,
   source:environment.kind==='native'?'managed_host':environment.kind==='provider'?'managed_provider':'system_user'};
 };
 app.get('/claude/environments',async(req,reply)=>{
  if(!requirePermission(req,reply,'agent_api','read'))return;
  const {enabledClaudeProviders,claudeEnvironmentName,canUseClaudeEnvironment}=await import('../services/agents/claude/providers.js');
  return {
   current:'anthropic',
   environments:[
    {id:'anthropic',name:'Anthropic 原生',kind:'native' as const,enabled:true,auth_mode:'api' as const,provider:'anthropic',can_control:canUseClaudeEnvironment('',req.user!.id)},
    ...enabledClaudeProviders().filter(provider=>provider.id!=='anthropic').map(provider=>({
    id:claudeEnvironmentName(provider.id),
    name:provider.name,
    kind:'provider' as const,
    enabled:provider.enabled,
    auth_mode:provider.authentication.status==='authenticated'?'api' as const:null,
    provider:provider.id,
    can_control:canUseClaudeEnvironment(claudeEnvironmentName(provider.id),req.user!.id),
   }))],
  };
 });
 app.get<{Params:{id:string}}>('/codex/environments/:id/insights',{onSend:compressUsageReport},async(req,reply)=>{
  if(!requirePermission(req,reply,'agent_api','read'))return;
  const account=visibleCodexEnvironments(req.user!.id).find(e=>e.id===req.params.id&&e.enabled);
  if(!account||account.kind==='native'&&!canControlEnvironment(account.id,req.user!.id))return reply.code(404).send({error:'账号不存在或无权访问'});
  if(req.user!.role!=='admin')return reply.code(403).send({error:'仅管理员可查看账号详情'});
  const query = accountInsightsQuery.safeParse(req.query);
  if (!query.success) return reply.code(400).send({ error: '无效的用量日期、粒度或分页参数' });
  reply.header('Cache-Control','private, no-store');
  const { granularity = 'day', ...options } = query.data;
  const usage = readUsageReport(usageReportTarget([account.id], false), granularity, options);
  return { sources: [accountUsageSources(account.id)], usage, rebuild: rebuilds.get(account.id)?.status };
 });
 app.get<{Params:{id:string}}>('/codex/environments/:id/reset-credits',async(req,reply)=>{
  if(!requirePermission(req,reply,'agent_api','read'))return;
  const account=visibleCodexEnvironments(req.user!.id).find(e=>e.id===req.params.id&&e.enabled&&e.kind!=='provider');
  if(!account||account.kind==='native'&&!canControlEnvironment(account.id,req.user!.id))return reply.code(404).send({error:'账号不存在或无权访问'});
  if(req.user!.role!=='admin')return reply.code(403).send({error:'仅管理员可查看账号详情'});
  reply.header('Cache-Control','private, no-store');
  return publicAccountStatus(account.id);
 });
 app.post<{Params:{id:string}}>('/codex/environments/:id/reset-credits/redeem',async(req,reply)=>{
  if(!requirePermission(req,reply,'agent_api','read'))return;
  const account=visibleCodexEnvironments(req.user!.id).find(e=>e.id===req.params.id&&e.enabled&&e.kind!=='provider');
  if(!account||!canControlEnvironment(account.id,req.user!.id))return reply.code(404).send({error:'账号不存在或无权控制'});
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
  return {environments:allCodexEnvironments().map(e=>({id:e.id,name:e.name,enabled:e.enabled,kind:e.kind,access:environmentUserOverride(e.id,user.id)===null?'inherit':environmentUserOverride(e.id,user.id)?'allow':'deny',effective:!user.disabled&&e.enabled&&canUseEnvironment('codex',e.id,user.id),can_control:!user.disabled&&e.enabled&&canControlEnvironment(e.id,user.id)})),administrator:user.role==='admin'};
 });
 app.put<{Params:{id:string};Body:{entries?:unknown}}>('/users/:id/codex-environments',async(req,reply)=>{
  if(!requirePermission(req,reply,'users','write')||!requirePermission(req,reply,'settings','write'))return;
  const user=getDb().prepare('SELECT id,role FROM users WHERE id=?').get(req.params.id) as {id:string;role:string}|undefined;
  if(!user)return reply.code(404).send({error:'用户不存在'});
  if(user.role==='admin')return reply.code(400).send({error:'管理员始终可以使用已配置的 Engine'});
  if(userRoleIds(user.id).some(id=>id!=='member')&&!requirePermission(req,reply,'roles','write'))return;
  const entries=req.body?.entries, valid=new Set(allCodexEnvironments().map(e=>e.id));
  if(!Array.isArray(entries)||entries.length>200||entries.some(e=>!e||typeof e!=='object'||typeof e.id!=='string'||!valid.has(e.id)||!['inherit','allow','deny'].includes(e.access))||new Set(entries.map(e=>e.id)).size!==entries.length)return reply.code(400).send({error:'Engine 授权无效'});
  getDb().transaction(()=>{for(const e of entries){if(e.access==='inherit')getDb().prepare('DELETE FROM agent_environment_user_access WHERE environment_id=? AND user_id=?').run(e.id,user.id);else getDb().prepare('INSERT INTO agent_environment_user_access(environment_id,user_id,allowed) VALUES(?,?,?) ON CONFLICT(environment_id,user_id) DO UPDATE SET allowed=excluded.allowed').run(e.id,user.id,e.access==='allow'?1:0);}})();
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
  return {environments:visibleCodexEnvironments(req.user!.id).map(environment => {
   const summary=describe(environment);
   const canReadPlan=summary.auth_mode!=='api' && environment.kind!=='provider' &&
     (environment.kind!=='native'||canControlEnvironment(environment.id,req.user!.id));
   const plan=canReadPlan ? cachedAccountStatus(environment.id).account?.plan : null;
   return {...summary,subscription_plan:typeof plan==='string'&&plan.trim() ? plan.trim().slice(0,40) : null};
  })};
 });
 app.get<{Params:{id:string}}>('/codex/environments/:id/balance',async(req,reply)=>{
  if(!requirePermission(req,reply,'agent_api','read'))return;
  const e=visibleCodexEnvironments(req.user!.id).find(e=>e.id===req.params.id&&e.enabled);
  if(!e||e.kind==='native'&&!canControlEnvironment(e.id,req.user!.id))return reply.code(404).send({error:'环境不存在或无权访问'});
  if(req.user!.role!=='admin')return reply.code(403).send({error:'仅管理员可查看余额'});
  reply.header('Cache-Control','private, no-store');return cachedEngineBalance(e.id);
 });
 app.get<{Params:{group:string};Querystring:{granularity?:string}}>('/codex/balance-groups/:group/insights',{onSend:compressUsageReport},async(req,reply)=>{
  if(!requirePermission(req,reply,'agent_api','read'))return;
  if(req.user!.role!=='admin')return reply.code(403).send({error:'仅管理员可查看余额详情'});
  if(!/^[a-f0-9]{64}$/.test(req.params.group))return reply.code(404).send({error:'上游不存在或无权访问'});
  const members=visibleCodexEnvironments(req.user!.id).filter(e=>e.enabled&&cachedEngineBalance(e.id).auth_mode==='api'&&cachedEngineBalance(e.id).groupKey===req.params.group);
  if(!members.length||members.length>100)return reply.code(404).send({error:'上游不存在或无权访问'});
  const usage = readUsageReport(usageReportTarget(members.map(e=>e.id), true), req.query.granularity==='hour'?'hour':'day');
  reply.header('Cache-Control','private, no-store');return {sources:members.map(e=>accountUsageSources(e.id)),usage};
 });
 app.get<{Params:{id:string}}>('/codex/environments/:id/quota',async(req,reply)=>{
  if(!requirePermission(req,reply,'agent_api','read'))return;
  const account=visibleCodexEnvironments(req.user!.id).find(e=>e.id===req.params.id&&(e.kind==='account'||e.kind==='native')&&e.enabled);
  if(!account)return reply.code(404).send({error:'账号不存在或无权访问'});
  // The implicit host environment is visible for creation, but its account is private.
  if(account.kind==='native'&&!canControlEnvironment(account.id,req.user!.id))return {quota:null,reason:'not_applicable'};
  reply.header('Cache-Control','private, no-store');
  const status=cachedAccountStatus(account.id);
  if(status.reason==='not_applicable')return {quota:null,reason:'not_applicable',message:'此账号未登录 ChatGPT，无法读取订阅额度'};
  if(status.quota)return {quota:status.quota};
  return reply.code(503).send({quota:null,reason:'unavailable',error:status.error||'等待后台每 5 分钟采集账号额度'});
 });
 app.get<{Params:{id:string};Querystring:{file?:string}}>('/codex/environments/:id/config-files',async(req,reply)=>{
  if(!requirePermission(req,reply,'settings',req.params.id==='native'?'read':'write'))return;
  if(req.params.id==='native'&&req.query.file&&!canControlEnvironment('native',req.user!.id))return reply.code(403).send({error:'无权查看该账号配置文件'});
  reply.header('Cache-Control','private, no-store');try{return await accountConfigFiles(req.params.id,req.query.file?'read':'list',req.query.file);}catch(e){return reply.code(errorStatus(e)).send({error:e instanceof Error?e.message:'读取文件失败'});}
 });
 app.put<{Params:{id:string};Body:{file?:string;content?:unknown;revision?:unknown}}>('/codex/environments/:id/config-files',async(req,reply)=>{
  if(!requirePermission(req,reply,'settings','write'))return;
  reply.header('Cache-Control','private, no-store');try{return await accountConfigFiles(req.params.id,'write',req.body?.file,req.body?.content,req.body?.revision);}catch(e){return reply.code(errorStatus(e)).send({error:e instanceof Error?e.message:'保存文件失败'});}
 });
 app.get<{Params:{id:string}}>('/codex/environments/:id/details',async(req,reply)=>{
  if(!requirePermission(req,reply,'settings',req.params.id==='native'?'read':'write'))return;
  try {
   const details=await readCodexAccountDetails(req.params.id);
   if(req.params.id==='native'&&!canControlEnvironment('native',req.user!.id))details.authentication={...details.authentication,email:null,plan:null};
   reply.header('Cache-Control','private, no-store');return {details};
  }catch(error){return reply.code(errorStatus(error)).send({error:error instanceof Error?error.message:'无法读取该用户的 Codex 详情',stage:(error as {stage?:string}).stage||'account_details'});}
 });
 app.get<{Params:{id:string}}>('/codex/environments/:id/usage',async(req,reply)=>{if(!requirePermission(req,reply,'settings','write'))return;try{getCodexEnvironment(req.params.id);return await environmentUsage(req.params.id);}catch(e){return reply.code(errorStatus(e)).send({error:e instanceof Error?e.message:'读取占用情况失败'});}});
 app.post<{Params:{id:string};Querystring:{background?:string}}>('/codex/environments/:id/insights/rebuild',async(req,reply)=>{
  if(!requirePermission(req,reply,'settings','write')||!requirePermission(req,reply,'agent_api','write'))return;
  if(req.user!.role!=='admin')return reply.code(403).send({error:'仅管理员可重建用量统计'});
  try{
   if (req.query.background !== undefined && !['true','false'].includes(req.query.background))
     return reply.code(400).send({error:'background must be true or false'});
   const {id} = getCodexEnvironment(req.params.id);
   let rebuild = rebuilds.get(id);
   if (rebuild?.status.state !== 'running') {
     const job = tryRunUsageJob({kind:'collect',account:id,options:{rebuild:true}});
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
   const result=await probeAccountConnection(c,projectPath);return {ok:true,models:result.models,checks:[{stage:'ssh_connection',ok:true,message:'本机 SSH 认证成功'},{stage:'codex_authentication',ok:true,message:'已复用目标系统用户的 Codex 登录状态'},{stage:'models',ok:true,message:`检测到 ${result.models.length} 个可用模型`},...projectPath?[{stage:'project_access',ok:true,message:'目标系统用户可读写测试项目'}]:[]]};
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
   const {claudeProviderIdForSession,claudeEnvironmentName}=await import('../services/agents/claude/providers.js');
   const current=claudeProviderIdForSession(s)?claudeEnvironmentName(claudeProviderIdForSession(s)!):'claude-provider:anthropic';
   return {current,...await claudeEnvironmentSummary(req.user!.id)};
  }
  return {current:sessionEnvironmentId(s),environments:visibleCodexEnvironments(req.user!.id,true).map(e=>({...e,auth_mode:cachedEngineBalance(e.id).auth_mode,source:e.kind==='native'?'managed_host':e.kind==='provider'?'managed_provider':'system_user'}))};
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
   const {canUseClaudeEnvironment,claudeProviderModelsForEnvironment,claudeModelChoice}=await import('../services/agents/claude/providers.js');
   const requestedModel=typeof (req.body as {model?:unknown} | null)?.model==='string'?(req.body as {model:string}).model:'';
    if(req.params.environment==='anthropic'||req.params.environment==='claude-provider:anthropic'){
     const models=claudeProviderModelsForEnvironment('claude-provider:anthropic');
     if(requestedModel){
      const provider=await import('../services/agents/claude/providers.js');
      const runtimeProvider=provider.claudeRuntimeProvider({agent_environment_id:'claude-provider:anthropic'});
      if(!runtimeProvider)throw Error('无法读取目标 Claude Provider');
      const observed=await provider.verifyClaudeProviderModel(runtimeProvider,requestedModel);
      return {ok:true,checks:[{stage:'provider',ok:true,message:`模型 ${observed} 与所选模型一致`}],models:models.map(model=>claudeModelChoice('claude-provider:anthropic',model))};
     }
     return {ok:true,checks:[{stage:'provider',ok:true,message:`使用原生 Anthropic 配置，已读取 ${models.length} 个模型`}],models:models.map(model=>claudeModelChoice('claude-provider:anthropic',model))};
    }
    if(req.params.environment!=='anthropic'&&!canUseClaudeEnvironment(req.params.environment,req.user!.id))throw Object.assign(Error('无权使用所选 Claude Provider'),{statusCode:403});
    const models=claudeProviderModelsForEnvironment(req.params.environment);
    if(requestedModel){
     const provider=await import('../services/agents/claude/providers.js');
     const runtimeProvider=provider.claudeRuntimeProvider({agent_environment_id:req.params.environment});
     if(!runtimeProvider)throw Error('无法读取目标 Claude Provider');
     const observed=await provider.verifyClaudeProviderModel(runtimeProvider,requestedModel);
     return {ok:true,checks:[{stage:'provider',ok:true,message:`模型 ${observed} 与所选模型一致`}],models:models.map(model=>claudeModelChoice(req.params.environment,model))};
    }
    return {ok:true,checks:[{stage:'provider',ok:true,message:`已读取 ${models.length} 个 Claude 模型`}],models:models.map(model=>claudeModelChoice(req.params.environment,model))};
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
  if(!/^[a-z][a-z0-9_.-]{0,63}(?::[a-z0-9][a-z0-9_.-]{0,63})?$/.test(p.environment_id)||preference&&(preference.model!==preference.model.trim()||/[\x00-\x1f\x7f]/.test(preference.model)))return reply.code(400).send({error:'Provider 或模型格式无效'});
  if(p.expected_native_id!==undefined&&(typeof p.expected_native_id!=='string'||!p.expected_native_id||p.expected_native_id.length>2048))
   return reply.code(400).send({error:'无效的原生会话标识'});
  try{
   if(session.cli_type==='claude'){
    const {readAgentRuntime}=await import('../services/agents/session.js');
    const {claudeProviderModelsForEnvironment,canUseClaudeEnvironment}=await import('../services/agents/claude/providers.js');
    if((await readAgentRuntime(session)).state==='running')return reply.code(409).send({error:'Claude 会话正在执行，请完成后切换 Provider'});
    const normalizedEnvironment=p.environment_id==='anthropic'?'claude-provider:anthropic':p.environment_id;
    const providerModels=claudeProviderModelsForEnvironment(normalizedEnvironment);
    if(!preference||!providerModels.includes(preference.model))throw Object.assign(Error('模型不属于所选 Claude Provider'),{statusCode:400});
    const environmentId=normalizedEnvironment==='claude-provider:anthropic'?'':normalizedEnvironment.startsWith('claude-provider:')?normalizedEnvironment:`claude-provider:${normalizedEnvironment}`;
    if(environmentId&&!canUseClaudeEnvironment(environmentId,req.user!.id))throw Object.assign(Error('无权使用所选 Claude Provider'),{statusCode:403});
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
