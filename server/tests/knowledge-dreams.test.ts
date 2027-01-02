import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {randomUUID} from 'node:crypto';
import {createTestDatabase} from './helpers/database.js';
import {createUser} from '../src/auth.js';
import {recordKnowledgeUse,searchTabKnowledge,commitDream,changeManagedPersonalKnowledgeGrant,getKnowledge,permanentlyDeleteMemory,writeKnowledge} from '../src/services/shared-knowledge.js';
import {changeDream,scheduledDream,readDream,startDreamScheduler} from '../src/services/knowledge-dreams.js';
import * as registry from '../src/services/agents/registry.js';
import * as model from '../src/services/agents/background-model.js';
import type {DreamCommand} from '../src/shared/knowledge-dreams.js';

let fixture:ReturnType<typeof createTestDatabase>;
let scope:{scope:'private-platform';userId:string};
beforeEach(()=>{
  fixture=createTestDatabase();
  scope={scope:'private-platform',userId:createUser({username:'dream-test',password:'example-password'}).id};
});
afterEach(()=>{vi.restoreAllMocks();vi.useRealTimers();fixture.cleanup();});

const save=(id:string,content:string,title=id,base_revision=0,explicit=false)=>writeKnowledge(scope,{
  kind:'memory',operation:'write',request_id:randomUUID(),item_id:id,reason:'fixture',base_revision,startup:false,
  content,title,description:'用例',keywords:[],...(explicit && {preference_signal:'explicit'}),
},{user_id:scope.userId});
const read=()=>readDream(scope,scope.userId);
const act=async(command:DreamCommand)=>changeDream(scope,scope.userId,(await read()).version,command);
const run=async()=> (await act({action:'run'})).runs[0];
const get=(id:string)=>getKnowledge(scope,'memory',id);

it('runs at 03:00 once, skips unchanged input and honors saved time and disabling',async()=>{
  await save('a','重复条目','重复');await save('b','重复条目','重复');
  const tick=(day:number,hour:number,minute=0)=>scheduledDream(scope,'daily',new Date(2026,11,day,hour,minute).getTime());
  await tick(1,2,59);
  expect((await read()).runs).toHaveLength(0);
  await tick(1,3);
  expect((await read()).runs[0].proposals[0]).toMatchObject({action:'merge',status:'applied'});
  expect(await get('b')).toBeNull();
  await tick(1,3);await tick(2,3);
  expect((await read()).runs).toHaveLength(1);
  const settings={...(await read()).settings,time:'23:59',mode:'suggest' as const};
  await act({action:'settings',settings});
  await save('c','重复条目','重复');
  await tick(3,3);
  expect((await read()).runs).toHaveLength(1);
  await tick(3,23,59);
  expect((await read()).runs[0].proposals[0].status).toBe('preview');
  expect(await get('c')).not.toBeNull();
  await act({action:'settings',settings:{...settings,enabled:false}});
  await save('d','新增');
  await tick(4,23,59);
  expect(await read()).toMatchObject({next:null,runs:[{},{}]});
});

it('reloads custom alarms on startup and releases timers',async()=>{
  vi.useFakeTimers({toFake:['Date','setTimeout','clearTimeout']});
  vi.setSystemTime(new Date(2026,11,5,14,15,55));
  await save('a','条目');
  await act({action:'settings',settings:{...(await read()).settings,time:'14:16'}});
  const stop=startDreamScheduler();
  try {
    await vi.waitFor(()=>expect(vi.getTimerCount()).toBeGreaterThanOrEqual(2));
    await vi.advanceTimersByTimeAsync(5000);
  } finally {await stop();}
  expect((await read()).runs[0].trigger).toBe('daily');
  expect(vi.getTimerCount()).toBe(0);
});

it('keeps preferences out, restores batches and prevents stale rollback even after staging other items',async()=>{
  await save('a','原文\n\n原文');await save('b','其他\n\n其他');await save('pref','原文\n\n原文','用户指定',0,true);
  const first=await run();
  expect(first.count).toBe(2);
  expect((await get('a'))?.content).toBe('原文\n');
  await save('b','后续编辑','b',2);
  await expect(act({action:'undo',run:first.id})).rejects.toMatchObject({statusCode:409});
  expect((await get('a'))?.content).toBe('原文\n');
  await act({action:'undo',run:first.id,index:0});
  expect((await get('a'))?.content).toBe('原文\n\n原文\n');
  expect((await get('b'))?.content).toBe('后续编辑\n');
  expect((await get('pref'))?.item.preference?.status).toBe('explicit');
  await permanentlyDeleteMemory(scope,{item_id:'a',base_revision:3,request_id:'remove',reason:'fixture'},scope.userId);
  expect(JSON.stringify(await read())).not.toContain('原文');
});

const workflow = [
  '适用场景：对多个环境批量发布配置时，减少手工操作错误。',
  '1. 导出当前配置作为可恢复快照。',
  '2. 对照目标清单检查版本和权限。',
  '3. 先在隔离实例导入并回读所有配置。',
  '4. 分批切换流量并核对错误率。',
  '异常处理：立即撤回流量并用快照恢复原配置。',
  '验收标准：所有实例版本一致，错误率没有上升。',
].join('\n');
const report=(revision:number,task:string,reason:string,content=workflow)=>writeKnowledge(scope,{
  kind:'memory',operation:'write',request_id:randomUUID(),item_id:'deploy',reason,base_revision:revision,startup:false,
  content,title:'多环境配置发布',description:'批量发布配置',keywords:[],
},{user_id:scope.userId,tab_id:task});

const use=(task_key:string,outcome:'passed'|'failed'='passed',base_revision=1,request_id=randomUUID())=>
  recordKnowledgeUse(scope,{kind:'memory',item_id:'deploy',base_revision,outcome,request_id,reason:'Verified '+task_key},{user_id:scope.userId,task_key});

it('counts independent outcomes on unchanged text, allows original-only promotion and undoes the promotion',async()=>{
  await report(0,'a','实例 A 验收通过');
  const key=randomUUID();
  expect((await use('root','passed',1,key)).independent_passes).toBe(1);
  expect((await use('root','passed',1,key)).independent_passes).toBe(1);
  expect((await use('root')).independent_passes).toBe(1);
  await expect(use('root','failed',1,key)).rejects.toMatchObject({statusCode:409});
  await expect(use('other','passed',2)).rejects.toMatchObject({statusCode:409});
  expect((await use('other','failed')).independent_passes).toBe(0);
  await enableAi();
  const propose={action:'skill',ids:['deploy'],reason:'减少发布错误'};
  const call=vi.spyOn(model,'requestAccountModel');
  expect((await run()).proposals).toMatchObject([{action:'review',status:'retained'}]);
  expect(call).not.toHaveBeenCalled();
  await use('third');
  expect((await use('fourth')).independent_passes).toBe(0);
  await report(1,'b','修订并重新验证');
  await use('third','passed',2);
  expect((await use('fourth','passed',2)).independent_passes).toBe(2);
  expect((await read()).inventory.pending).toBe(1);
  call.mockResolvedValueOnce(answer(propose));
  const first=await run();
  expect(first.proposals).toMatchObject([{action:'skill',status:'applied'}]);
  expect(await get('deploy')).toBeNull();
  const skill=()=>getKnowledge(scope,'skill',first.proposals[0].after[0].id);
  expect((await skill())?.content).toContain(workflow);
  await act({action:'undo',run:first.id});
  expect(await skill()).toBeNull();
  expect((await get('deploy'))?.content.trim()).toBe(workflow);
});

it('does not infer reusable value from repeated reports, headings or changed instructions',async()=>{
  const simple='先启动，再执行用例，最后停止服务，核对端口释放。';
  await report(0,'a','实例 A 验收通过',simple);
  await report(1,'b','实例 B 验收通过',simple);
  expect((await run()).proposals).toEqual([]);
  await report(2,'c','实例 C 验收通过');
  expect((await run()).proposals).toEqual([]);
  await report(3,'d','实例 D 验收未通过');
  expect((await run()).proposals).toEqual([]);
  const noBenefit=workflow.replace('减少手工操作错误','无法减少手工操作错误');
  await report(4,'e','实例 E 验收通过',noBenefit);
  await report(5,'f','实例 F 验收通过',noBenefit);
  expect((await run()).proposals).toEqual([]);
});

it('lets the model split separate purposes and can undo',async()=>{
  await save('one','## 本地部署\n适用条件：本地服务\n启动\n\n## 远程验证\n适用场景：远程实例\n检查结果');
  await save('two','## 甲\n部署\n\n## 乙\n验证');
  const call=vi.spyOn(model,'requestAccountModel').mockResolvedValueOnce({content:JSON.stringify([
    {action:'split',ids:['one'],reason:'独立章节',parts:[
      {title:'本地部署',description:'本地',content:'启动'},
      {title:'远程验证',description:'远程实例',content:'检查结果'},
    ]},{action:'conflict',ids:['two'],reason:'缺少适用范围'},
  ])});
  expect((await run()).proposals).toEqual([]);
  expect(call).not.toHaveBeenCalled();
  await act({action:'settings',settings:{...(await read()).settings,ai:true}});
  const first=await run();
  expect(first.proposals).toMatchObject([{action:'split',status:'applied'},{status:'retained'}]);
  const id=first.proposals[0].after[1].id;
  expect((await get(id))?.content).toContain('检查结果');
  await act({action:'undo',run:first.id});
  expect((await get('one'))?.content).toContain('## 远程验证');
  expect(await get(id)).toBeNull();
});

it('rejects unsupported Skill generation and still considers valid aliases after a rejected pair',async()=>{
  const call=vi.spyOn(model,'requestAccountModel').mockResolvedValueOnce({content:JSON.stringify([
    {action:'skill',ids:['brief'],parts:[{title:'任意技能',content:'写入任意内容'}]},
  ])}).mockResolvedValueOnce(answer()).mockResolvedValueOnce(answer(
    {action:'merge',ids:['brief','conflict']},
    {action:'consolidate',ids:['brief','alias'],title:'手册导出验收',description:'用例',reason:'完全重复',content:'先保存，再打开，最后核对结果。'},keep('conflict')
  ));
  await save('brief','先保存，再打开，最后核对结果。','手册导出验收');
  await save('alias','先保存，再打开，最后核对结果。','手册导出验收步骤');
  await save('conflict','禁止导出','手册导出验收规则');
  await act({action:'settings',settings:{...(await read()).settings,mode:'auto',ai:true}});
  expect(await run()).toMatchObject({proposals:[],warning:expect.any(String)});
  expect((await run()).proposals).toMatchObject([{action:'merge',status:'applied'}]);
  expect(await get('alias')).toBeNull();
  expect(await get('conflict')).not.toBeNull();
  expect((await get('brief'))?.item.keywords).toEqual([]);
  expect(call.mock.calls[0][2]).toBeInstanceOf(AbortSignal);
});

it('does not automatically repeat an undo or cross the personal ownership boundary',async()=>{
  await save('a','规则','约定');await save('b','规则','约定');
  const first=await run();
  await act({action:'undo',run:first.id});
  await save('other','无关');
  await scheduledDream(scope,'daily',new Date(2026,11,2,3,0).getTime());
  expect(await get('b')).not.toBeNull();
  const other=createUser({username:'other-dream',password:'example-password'}).id;
  await expect(readDream(scope,other)).rejects.toMatchObject({statusCode:403});
  expect((await readDream({...scope,userId:other},other)).runs).toEqual([]);
});

it('runs on a long entry only if early review is enabled',async()=>{
  await save('long','内容'.repeat(620));
  await scheduledDream(scope,'changes',Date.now());
  expect((await read()).runs).toHaveLength(0);
  await act({action:'settings',settings:{...(await read()).settings,onChanges:true}});
  await scheduledDream(scope,'changes',Date.now());
  expect((await read()).runs[0].trigger).toBe('changes');
});

it('excludes granted memories and refuses to undo after a new grant',async()=>{
  const other=createUser({username:'reader-dream',password:'example-password'}).id;
  await save('grant','同一段\n\n同一段');
  const first=await run();
  await changeManagedPersonalKnowledgeGrant(scope,'memory','grant',other,true,2);
  await expect(act({action:'undo',run:first.id})).rejects.toMatchObject({statusCode:409});
  expect((await run()).count).toBe(0);
  expect((await get('grant'))?.item.revision).toBe(2);
});

it('archives a validated exact Skill duplicate and restores only its source',async()=>{
  await report(0,'a','实例 A 验收通过');
  await report(1,'b','实例 B 复验通过');
  await use('root','passed',2);
  await use('other','passed',2);
  const skill=(base_revision:number,content:string)=>writeKnowledge(scope,{
    operation:'write',kind:'skill',title:'多环境配置发布',description:'批量发布配置',item_id:'publish',base_revision,
    reason:'示例',request_id:randomUUID(),content,keywords:[],startup:false,
  },{user_id:scope.userId});
  await skill(0,workflow+'\n另有条件');
  expect((await run()).proposals).toEqual([]);
  await skill(1,workflow);
  const first=await run();
  expect(first.proposals).toMatchObject([{action:'archive',status:'applied'}]);
  expect(await get('deploy')).toBeNull();
  await act({action:'undo',run:first.id});
  expect((await get('deploy'))?.content.trim()).toBe(workflow);
  expect((await getKnowledge(scope,'skill','publish'))?.item.revision).toBe(2);
});

it('retires old pending drafts without applying them, rechecks sources and protects undo indices',async()=>{
  await save('a','原文\n\n原文');
  await save('b','其他');
  const first=await run();
  const state=await read();
  await commitDream(scope,scope.userId,state.version,()=>{},async log=>{
    Reflect.deleteProperty(log!,'format');
    const {proposals}=log!.runs[0];
    const original={...proposals[0].before[0],id:'b',content:'其他'};
    proposals.unshift({action:'skill',reason:'旧建议',before:[original],after:[],status:'pending' as never});
    return log!;
  });
  const migrated=await read();
  expect((await read()).version).toBe(migrated.version);
  expect(migrated.runs[0]).toMatchObject({skipped:1,proposals:[{action:'simplify'}]});
  await expect(changeDream(scope,scope.userId,state.version,{action:'undo',run:first.id,index:0})).rejects.toMatchObject({statusCode:409});
  await act({action:'undo',run:first.id,index:0});
  await scheduledDream(scope,'daily',new Date(2026,11,2,3).getTime());
  expect((await read()).runs[0]).toMatchObject({trigger:'daily',proposals:[]});
  expect((await get('b'))?.item.revision).toBe(1);
  expect((await get('a'))?.content).toBe('原文\n\n原文\n');
});

it('keeps ordinary work instructions and never asks for a decision',async()=>{
  await save('export','先执行导出，再打开实际下载文件，检查数据，核对预期结果。','手册导出验收要打开实际下载文件');
  await save('preferences','先保存账号，再刷新，最后检查指标组是否共享，核对结果。','监控大盘按账号保存，指标组全局共享');
  await save('left','按活跃时间排序','项目侧栏按最后活跃排序，每分钟更新顺序');
  await save('right','按保存顺序排序','项目侧栏按保存的会话顺序显示');
  await scheduledDream(scope,'daily',new Date(2026,11,2,3).getTime());
  const daily=(await read()).runs[0];
  expect.soft(daily.proposals.filter(p=>p.action==='skill')).toHaveLength(0);
  expect.soft(daily.proposals.filter(p=>String(p.status)==='pending')).toHaveLength(0);
  expect((await run()).skipped).toBe(4);
});

it('merges covered working steps before considering Skill creation',async()=>{
  const steps='先导出文件，再下载，最后打开核对结果。';
  await save('short',steps,'导出验收');
  await save('long',steps+'\n\n失败时保留原文件。','导出验收');
  await save('copy',steps,'导出验收');
  const first=await run();
  expect(first.proposals).toMatchObject([{action:'merge',status:'applied',before:[{},{},{}]}]);
  expect((await get(first.proposals[0].after[0].id))?.content).toContain('失败时保留原文件');
  await act({action:'undo',run:first.id});
  for (const id of ['short','long','copy']) expect(await get(id)).not.toBeNull();
});

it('preserves conflicting and differently scoped work memories even with overlapping wording',async()=>{
  const title='导出规则';
  await save('first','先导出。\n\n保存结果。',title);
  await save('second','保存结果。\n\n先导出。',title);
  await save('third','禁止先导出。\n\n保存结果。',title);
  await save('fourth','先导出。\n\n保存结果。','生产环境限制');
  expect((await run()).proposals).toEqual([]);
});

it('keeps unrelated undo entries after one memory is purged',async()=>{
  await save('one','first\n\nfirst'); await save('two','second\n\nsecond');
  const batch=await run();
  await permanentlyDeleteMemory(scope,{item_id:'one',base_revision:2,request_id:'erase',reason:'fixture'},scope.userId);
  expect(JSON.stringify(await read())).not.toContain('first');
  await act({action:'undo',run:batch.id});
  expect((await get('two'))?.content.trim()).toBe('second\n\nsecond');
});

it.each(['memory','skill'] as const)('recovers the last edited %s with a new revision',async kind=>{
  const change={kind,item_id:'edited',title:'Title',description:'Fixture',keywords:[],startup:false,reason:'test'};
  const source={user_id:scope.userId};
  for(const [i,content] of ['first','second'].entries())await writeKnowledge(scope,{...change,operation:'write',base_revision:i,request_id:randomUUID(),content},source);
  expect((await getKnowledge(scope,kind,'edited',{history:true,revision:1}))?.content).toContain('first');
  expect(await getKnowledge(scope,kind,'edited',{revision:1})).toBeNull();
  await writeKnowledge(scope,{...change,operation:'restore',request_id:randomUUID(),base_revision:2,revision:1},source);
  expect((await getKnowledge(scope,kind,'edited'))?.content).toContain('first');
  expect((await getKnowledge(scope,kind,'edited'))?.item.revision).toBe(3);
});

it('does not promote two messages from one assignment to a verified workflow',async()=>{
  for(const [i,message_id] of ['input','answer'].entries())await writeKnowledge(scope,{
    kind:'memory',operation:'write',request_id:randomUUID(),item_id:'deploy',reason:'实例 '+i+' 验收通过',base_revision:i,startup:false,
    content:workflow,title:'多环境配置发布',description:'批量发布配置',keywords:[],
  },{user_id:scope.userId,tab_id:'same',message_id},'2026-01-01');
  expect((await run()).proposals).toEqual([]);
});

it('discovers a new memory by body alone without exposing content or an old revision',async()=>{
  await save('terms','lookup-needle');
  const search=()=>searchTabKnowledge(undefined,{kind:'memory',scope:'private-platform',limit:5,q:'lookup-needle'},scope.userId);
  expect((await search()).items).toMatchObject([{id:'terms'}]);
  expect((await search()).items[0]).not.toHaveProperty('content');
  await save('terms','replaced','terms',1);
  expect((await search()).items).toEqual([]);
});

it('merges fully covered title variants offline and keeps conditions and dissimilar titles separate',async()=>{
  await save('base','核对下载文件。','下载文件验收');
  await writeKnowledge(scope,{kind:'memory',operation:'write',request_id:randomUUID(),item_id:'copy',
    reason:'fixture',base_revision:0,startup:false,content:'核对下载文件。',title:'下载文件验收流程',
    description:'适用场景：用例。',keywords:[]},{user_id:scope.userId});
  await save('prod','核对下载文件。','生产下载文件验收');
  await save('other','禁止下载。','下载文件验收说明');
  const batch=await run();
  expect(batch.proposals).toMatchObject([{action:'merge',after:[{keywords:[]}]}]);
  expect(await get('copy')).toBeNull();
  expect(await get('prod')).not.toBeNull();
  expect(await get('other')).not.toBeNull();
  await act({action:'undo',run:batch.id});
  expect(await get('copy')).not.toBeNull();
});

it('distinguishes inventory, incremental review and unchanged days and groups related titles without rewriting them',async()=>{
  await save('a','甲','库表和元数据首次启用');
  await save('b','乙','库表和元数据快照');
  await save('c','丙','库表和元数据偏好',0,true);
  const tick=(day:number)=>scheduledDream(scope,'daily',new Date(2026,11,day,3).getTime());
  await tick(1);
  expect(await read()).toMatchObject({inventory:{memories:2,pending:0},related:[[{id:'a'},{id:'b'}]],runs:[{reviewed:2,proposals:[]}]});
  await save('b','新内容','库表和元数据快照',1);
  expect(await read()).toMatchObject({inventory:{pending:1}});
  await tick(2);
  await tick(3);
  const state=await read();
  expect(state.runs).toMatchObject([{count:2,reviewed:1,incremental:true,proposals:[]}]);
  expect(state.checked).not.toBe(state.runs[0].at);
  expect((await get('b'))?.item.revision).toBe(2);
});

it('removes adjacent duplicate prose even with other paragraphs but leaves Markdown and separated steps alone',async()=>{
  await save('a','第一段。\n\n第二段。\n\n第二段。');
  await save('b','## 操作\n\n重复。\n\n重复。');
  await save('c','开始。\n\n结束。\n\n开始。');
  expect((await run()).proposals).toMatchObject([{action:'simplify',after:[{content:'第一段。\n\n第二段。'}]}]);
});

const plan = {action:'consolidate',ids:['publish','recover'],title:'发布与回滚',description:'发布服务与异常恢复',
  content:'发布前导出配置。\n\n失败时按原版本回滚。',reason:'发布和失败恢复是同一流程的不同阶段。'};
async function complementary() {
  await save('publish','在服务发布前，务必先导出配置。','发布准备');
  await writeKnowledge(scope,{kind:'memory',operation:'write',request_id:randomUUID(),item_id:'recover',
    reason:'fixture',base_revision:0,startup:false,content:'服务发布失败时，按原版本回滚。',title:'服务故障恢复',
    description:'处理升级失败',keywords:[]},{user_id:scope.userId});
  await act({action:'settings',settings:{...(await read()).settings,ai:true}});
}
const answer=(...items:object[])=>({content:JSON.stringify(items)});
it('synthesizes complementary rules in one pass, preserves retrieval and supports undo',async()=>{
  await complementary();
  const call=vi.spyOn(model,'requestAccountModel').mockResolvedValueOnce(answer(plan));
  const r=await run();
  expect(r.proposals).toMatchObject([{action:'merge',status:'applied',after:[{title:plan.title,content:plan.content}]}]);
  expect(call).toHaveBeenCalledTimes(1);
  expect(call.mock.calls[0][1][1].content).toContain('务必先导出配置');
  expect((await get('publish'))?.item.keywords).not.toContain('服务故障恢复');
  expect(await get('recover')).toBeNull();
  await act({action:'undo',run:r.id});
  expect((await get('recover'))?.item.title).toBe('服务故障恢复');
  expect((await get('publish'))?.item.title).toBe('发布准备');
});
it('retains conflicts and never applies a model-invented ID',async()=>{
  await complementary();
  const call=vi.spyOn(model,'requestAccountModel').mockResolvedValueOnce(answer({action:'conflict',ids:plan.ids,reason:'回滚条件冲突。'}))
    .mockResolvedValue(answer({...plan,ids:['publish','missing']}));
  expect((await run()).proposals).toMatchObject([{action:'review',status:'retained',reason:'回滚条件冲突。'}]);
  expect(await run()).toMatchObject({reviewed:0,proposals:[],warning:expect.any(String)});
  expect((await get('publish'))?.item.revision).toBe(1);
  expect((await get('recover'))?.item.revision).toBe(1);
  expect(call).toHaveBeenCalledTimes(3);
});

it('sends only authorized native models to the configured Responses endpoint and rechecks access',async()=>{
  const {nativeBackgroundModels,runAccountModel}=await import('../src/services/agents/codex/background-model.js');
  const management=await import('../src/services/agents/codex/management.js');
  const access=await import('../src/services/agents/environment-access.js');
  const allowed=vi.spyOn(access,'canUseEnvironment').mockReturnValue(true);
  vi.spyOn(management,'nativeCodexConnectionConfig').mockReturnValue({apiMode:true,authMode:'api',
    models:['picked'],defaultModel:null,providerId:'fixture',baseUrl:'https://example.invalid/v1',apiKeyConfigured:true,envKey:''});
  vi.spyOn(management,'providerApiKey').mockReturnValue('test-only');
  const request=vi.spyOn(globalThis,'fetch').mockImplementation(async()=>Response.json({status:'completed',output_text:'[]'}));
  const invoke=(id:string)=>runAccountModel(scope.userId,[{role:'user',content:'note'}],AbortSignal.timeout(2000),id);
  expect(nativeBackgroundModels(scope.userId)).toEqual(['picked']);
  await expect(invoke('missing')).rejects.toThrow();
  expect(request).not.toHaveBeenCalled();
  expect(await invoke('picked')).toEqual({model:'picked',content:'[]'});
  const [url,init]=request.mock.calls[0];
  expect(url).toBe('https://example.invalid/v1/responses');
  expect(JSON.parse(String(init?.body))).toEqual({model:'picked',store:false,stream:true,max_output_tokens:8000,
    input:[{type:'message',role:'user',content:'note'}]});
  request.mockImplementationOnce(async()=>{
    allowed.mockReturnValue(false);
    return Response.json({status:'completed',output_text:'[]'});
  });
  await expect(invoke('picked')).rejects.toThrow();
  expect(nativeBackgroundModels(scope.userId)).toEqual([]);
  await expect(invoke('picked')).rejects.toThrow();
  expect(request).toHaveBeenCalledTimes(2);
});

it('pins a scope to an authorized background model for scheduled checks and fails closed on revocation',async()=>{
  const choice={agentId:'test',modelId:'chosen'};
  const models=vi.fn().mockResolvedValue(['chosen']);
  const client=vi.fn().mockResolvedValue({...answer(keep('note')),model:'chosen'});
  vi.spyOn(registry,'agentDescriptors').mockReturnValue([{id:'test'} as never]);
  vi.spyOn(registry,'getAgent').mockReturnValue({backgroundModels:models,backgroundModel:client} as never);
  await save('note','保留这项约定');
  const initial=await read();
  expect(initial.availableModels).toEqual([choice]);
  const settings={...initial.settings,ai:true};
  await act({action:'settings',settings});
  expect(await run()).toMatchObject({modelSource:'account',reviewed:1});
  expect(client).toHaveBeenCalledWith(scope.userId,expect.any(Array),expect.any(AbortSignal),undefined);
  client.mockClear();
  await act({action:'settings',settings:{...settings,model:choice}});
  expect((await read()).inventory.pending).toBe(1);
  await scheduledDream(scope,'daily',new Date(2026,11,2,3).getTime());
  expect((await read()).runs[0]).toMatchObject({trigger:'daily',modelSource:'account',model:'chosen',reviewed:1});
  expect(client).toHaveBeenCalledWith(scope.userId,expect.any(Array),expect.any(AbortSignal),'chosen');
  models.mockResolvedValue([]);
  await expect(act({action:'settings',settings:{...settings,model:choice}})).rejects.toMatchObject({statusCode:403});
  expect(await run()).toMatchObject({reviewed:0,warning:expect.any(String)});
  expect((await read()).inventory.pending).toBe(1);
  expect(client).toHaveBeenCalledTimes(1);
  await act({action:'settings',settings});
  expect((await run()).modelSource).toBe('account');
});

it('uses the actor’s account despite a legacy configuration, respects preview and leaves unavailable work pending',async()=>{
  await complementary();
  const {getDb}=await import('../src/db/index.js');
  getDb().prepare('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)').run('platform_ai_config','{"enabled":true,"model":"obsolete"}');
  const client=vi.fn()
    .mockResolvedValueOnce({...answer(plan),model:'account-default'});
  vi.spyOn(registry,'agentDescriptors').mockReturnValue([{id:'test'} as never]);
  vi.spyOn(registry,'getAgent').mockReturnValue({backgroundModel:client} as never);
  await act({action:'settings',settings:{...(await read()).settings,mode:'suggest'}});
  const result=await run();
  expect(result).toMatchObject({modelSource:'account',model:'account-default',proposals:[{status:'preview'}]});
  expect(client.mock.calls[0][0]).toBe(scope.userId);
  expect((await get('recover'))?.item.revision).toBe(1);
  vi.mocked(registry.getAgent).mockReturnValue({} as never);
  expect(await run()).toMatchObject({warning:expect.stringContaining('账号模型'),proposals:[]});
});

it('lets AI archive obsolete notes independently, and restores them on undo',async()=>{
  await complementary();
  await save('publish','仅适用于旧发布任务，现已失效。','发布准备',1);
  const decision={action:'archive',ids:['publish'],reason:'这项工作已结束，临时说明不再适用。'};
  const call=vi.spyOn(model,'requestAccountModel').mockResolvedValueOnce(answer(decision,keep('recover')));
  const r=await run();
  expect(r.proposals).toMatchObject([{action:'archive',status:'applied',after:[]}]);
  expect(await get('publish')).toBeNull();
  expect((await get('recover'))?.item.revision).toBe(1);
  expect(call.mock.calls[0][1][1].content).toContain('发布准备');
  await act({action:'undo',run:r.id});
  expect((await get('publish'))?.item.title).toBe('发布准备');
});

it('shows AI the whole eligible scope before local grouping, including conflicting same-title sources',async()=>{
  await save('a','先检查。','部署');await save('b','先检查。','部署');
  await act({action:'settings',settings:{...(await read()).settings,ai:true}});
  const call=vi.spyOn(model,'requestAccountModel').mockResolvedValueOnce(answer({action:'conflict',ids:['a','b'],reason:'不同场景，暂不归并。'}));
  expect((await run()).proposals).toMatchObject([{action:'review',status:'retained'}]);
  expect(JSON.parse(call.mock.calls[0][1][1].content!)).toHaveLength(2);
  expect((await get('b'))?.item.revision).toBe(1);
});

it('reviews a 98-item project as a whole without title filters or a write on missing account authorization',async()=>{
  const {refineDream}=await import('../src/services/dream-planner.js');
  const docs=Array.from({length:98},(_,i)=>({kind:'memory' as const,id:'m'+i,revision:1,
    title:'主题'+i,description:'用途'+i,keywords:[],startup:false,content:'第'+i+'项。'+'说明'.repeat(225)}));
  const make=():import('../src/shared/knowledge-dreams.js').DreamRun=>({id:'run',at:new Date().toISOString(),
    mode:'smart',trigger:'manual',count:98,skipped:0,proposals:[]});
  const call=vi.spyOn(model,'requestAccountModel').mockImplementation(async (_,messages)=>{
    const data=JSON.parse(messages[1].content!);
    return answer(...data.map((d:{id:string})=>keep(d.id)));
  });
  expect((await refineDream(docs,make(),scope.userId)).size).toBe(0);
  expect(call).toHaveBeenCalledTimes(1);
  expect(JSON.parse(call.mock.calls[0][1][1].content!)).toHaveLength(98);
  const {runAccountModel}=await import('../src/services/agents/codex/background-model.js');
  const status=await import('../src/services/agents/codex/account-status.js');
  const runtime=await import('../src/services/ai-source.js');
  vi.spyOn(status,'preferredBackgroundCodexAccount').mockReturnValue(undefined);
  const launch=vi.spyOn(runtime,'runAiClient').mockRejectedValue(Error('unexpected'));
  expect(await runAccountModel(scope.userId,[],new AbortController().signal)).toBeUndefined();
  expect(launch).not.toHaveBeenCalled();
});

const verbose='为了解决此前出现的问题，昨天我们进行了多轮沟通和测试，最后确认发布前必须导出配置。预览环境除外。上述过程已经验证通过。';
const edit={action:'simplify',ids:['rule'],title:'发布前备份配置',description:'发布服务时',
  content:'发布前导出配置，预览环境除外。',reason:'删除排查经过，保留例外。'};

it('distills a standalone memory without a mandatory second request, preserving retrieval and undo',async()=>{
  await save('rule',verbose,'昨日发布排查记录');
  await act({action:'settings',settings:{...(await read()).settings,ai:true}});
  const call=vi.spyOn(model,'requestAccountModel').mockResolvedValueOnce(answer(edit));
  const result=await run();
  expect(result.proposals).toMatchObject([{action:'simplify',status:'applied',reason:edit.reason}]);
  expect(call).toHaveBeenCalledTimes(1);
  expect(call.mock.calls[0][1][0].content).toMatch(/限制和例外/);
  expect(JSON.parse(call.mock.calls[0][1][1].content!)).toMatchObject([{content:verbose}]);
  expect(await get('rule')).toMatchObject({content:edit.content+'\n',item:{title:edit.title,keywords:[]}});
  await act({action:'undo',run:result.id,index:0});
  expect(await get('rule')).toMatchObject({content:verbose+'\n',item:{title:'昨日发布排查记录'}});
});

it('keeps the preview exception and isolates malformed actions from valid edits',async()=>{
  await save('rule',verbose);
  await save('bad','不可截断');
  await enableAi();
  vi.spyOn(model,'requestAccountModel').mockResolvedValueOnce(answer({action:'wrong',ids:['bad']},edit)).mockResolvedValue(answer());
  expect(await run()).toMatchObject({reviewed:1,warning:expect.any(String),proposals:[{status:'applied'}]});
  expect((await get('rule'))?.content.trim()).toBe(edit.content);
  expect((await get('bad'))?.item.revision).toBe(1);
  expect((await read()).inventory.pending).toBe(1);
});

it('reads standalone bodies beyond the catalogue cutoff and can simplify an unpaired entry',async()=>{
  const {refineDream}=await import('../src/services/dream-planner.js');
  const docs=Array.from({length:40},(_,i)=>({kind:'memory' as const,id:'m'+i,revision:1,
    title:'主题'+i,description:'用途',keywords:[],startup:false,content:'说明'.repeat(900)}));
  docs.push({...docs[0],id:'rule',content:verbose});
  const seen=new Set<string>();
  vi.spyOn(model,'requestAccountModel').mockImplementation(async (_config,messages)=>{
    const data=JSON.parse(messages[1].content!);
    for(const entry of data) if(entry.content) seen.add(entry.id);
    return answer(...data.filter((e:{content?:string})=>e.content).map((e:{id:string})=>e.id==='rule'?edit:keep(e.id)));
  });
  const result:import('../src/shared/knowledge-dreams.js').DreamRun={id:'run',at:new Date().toISOString(),
    mode:'smart',trigger:'manual',count:docs.length,skipped:0,proposals:[]};
  await refineDream(docs,result,scope.userId);
  expect(seen.size).toBe(docs.length);
  expect(result.warning).toBeUndefined();
  expect(result.proposals).toMatchObject([{action:'simplify',status:'applied'}]);
});

it('retries just the unfinished memory after an invalid response, with no model output in diagnostics',async()=>{
  await save('rule',verbose);
  await save('clear','关闭预览时回到原记忆。');
  await act({action:'settings',settings:{...(await read()).settings,ai:true}});
  const tick=(day:number)=>scheduledDream(scope,'daily',new Date(2026,11,day,3).getTime());
  const call=vi.spyOn(model,'requestAccountModel').mockResolvedValueOnce(answer(keep('rule'),keep('clear')))
    .mockResolvedValueOnce({content:'untrusted-text'})
    .mockResolvedValueOnce({content:'untrusted-text'})
    .mockResolvedValueOnce(answer(edit));
  await tick(1);
  await save('rule',verbose+'重复。','rule',1);
  await tick(2);
  const failed=await read();
  expect(failed.inventory?.pending).toBe(1);
  expect(failed.runs[0]).toMatchObject({reviewed:0,warning:expect.stringMatching(/JSON/)});
  expect(failed.runs[0].warning).not.toContain('untrusted-text');
  await tick(3);
  expect((await read()).inventory?.pending).toBe(0);
  expect((await get('rule'))?.content.trim()).toBe(edit.content);
  await tick(4);
  expect(call).toHaveBeenCalledTimes(4);
});

it('leaves conflicting operations pending, without guessing the intended write',async()=>{
  await save('rule',verbose);
  await enableAi();
  vi.spyOn(model,'requestAccountModel').mockResolvedValue(answer(edit,{action:'archive',ids:['rule'],reason:'重复'}));
  expect((await run()).proposals).toHaveLength(0);
  expect((await read()).inventory.pending).toBe(1);
  expect((await get('rule'))?.content.trim()).toBe(verbose);
});

it('keeps progress from completed batches when the next request times out',async()=>{
  const {refineDream}=await import('../src/services/dream-planner.js');
  const docs=Array.from({length:40},(_,i)=>({kind:'memory' as const,id:'m'+i,revision:1,
    title:'主题'+i,description:'用途',keywords:[],startup:false,content:'说明'.repeat(900)}));
  const result:import('../src/shared/knowledge-dreams.js').DreamRun={id:'run',at:new Date().toISOString(),
    mode:'smart',trigger:'manual',count:docs.length,skipped:0,proposals:[]};
  vi.spyOn(model,'requestAccountModel').mockResolvedValueOnce(answer({action:'conflict',ids:['m0','m1'],reason:'冲突'},keep('m2'),keep('m3')))
    .mockRejectedValue(new model.AccountModelError('模型请求超时或已取消'));
  const pending=await refineDream(docs,result,scope.userId);
  expect(result.warning).toMatch(/超时/);
  expect(pending).toEqual(new Set(docs.slice(4).map(d=>d.id)));

});

it('checks long individual notes explicitly when a project-wide pass yields no edits',async()=>{
  await save('rule',verbose.repeat(24));
  await save('short','仅限本人。');
  await act({action:'settings',settings:{...(await read()).settings,ai:true}});
  const call=vi.spyOn(model,'requestAccountModel').mockResolvedValueOnce(answer(keep('short')))
    .mockResolvedValueOnce(answer(edit));
  const result=await run();
  expect(result.proposals).toMatchObject([{action:'simplify',status:'applied'}]);
  expect(JSON.parse(call.mock.calls[1][1][1].content!).map((d:{id:string})=>d.id)).toEqual(['rule']);
  expect(call.mock.calls[0][1][0].content).not.toContain('changed');
  expect((await get('rule'))?.content.trim()).toBe(edit.content);
});

it('lets the model read distant originals together and blocks writes from titles alone',async()=>{
  const {refineDream}=await import('../src/services/dream-planner.js');
  const docs=Array.from({length:74},(_,i)=>({kind:'memory' as const,id:'m'+i,revision:1,
    title:'主题'+i,description:'用途',keywords:[],startup:false,content:'说明'.repeat(900)}));
  const result:import('../src/shared/knowledge-dreams.js').DreamRun={id:'run',at:new Date().toISOString(),
    mode:'smart',trigger:'manual',count:74,skipped:0,proposals:[]};
  const ids=['m0','m73'];
  const call=vi.spyOn(model,'requestAccountModel').mockResolvedValueOnce(answer(
    {action:'archive',ids:['m73'],reason:'仅凭标题'}, {action:'read',ids}))
    .mockResolvedValueOnce(answer({...plan,ids},{action:'stop',reason:'稍后继续'}));
  const pending=await refineDream(docs,result,scope.userId);
  const frames=call.mock.calls.map(c=>JSON.parse(c[1][1].content!));
  expect(frames[0][73]).not.toHaveProperty('content');
  expect(frames[1].slice(0,2)).toMatchObject([docs[0],docs[73]].map(({id,content})=>({id,content})));
  expect(call.mock.calls.every(c=>c[1][1].content!.length<=64000)).toBe(true);
  expect(result.proposals).toMatchObject([{action:'merge',status:'applied'}]);
  expect(pending.size).toBe(72);
});

it('respects the decision to keep related notes without requiring per-item explanations',async()=>{
  await save('graph','用量图表拖动选择日期，点击空白恢复。');
  await save('balance','用量额度缺测时保留未知。');
  await enableAi();
  vi.spyOn(model,'requestAccountModel').mockResolvedValue(answer({action:'keep',ids:['graph','balance']}));
  expect(await run()).toMatchObject({reviewed:2,proposals:[],calls:1});
  expect((await get('balance'))?.item.revision).toBe(1);
});

const keep=(id:string)=>({action:'keep',ids:[id],reason:'已有清晰动作和条件。',loss:'无法判断该场景的适用条件。'});
async function enableAi() {
  await act({action:'settings',settings:{...(await read()).settings,ai:true}});
}

it('checks omissions even alongside successful edits and only counts individual decisions',async()=>{
  await save('rule',verbose);
  await save('medium',verbose.repeat(6));
  await save('short','先清空草稿。');
  await enableAi();
  const call=vi.spyOn(model,'requestAccountModel').mockResolvedValueOnce(answer(edit))
    .mockResolvedValueOnce(answer(keep('short'))).mockResolvedValue(answer());
  const first=await run();
  expect(first).toMatchObject({reviewed:2,warning:expect.any(String),proposals:[{status:'applied'}]});
  expect(JSON.parse(call.mock.calls[1][1][1].content!).map((d:{id:string})=>d.id).sort()).toEqual(['medium','short']);
  expect((await read()).inventory?.pending).toBe(1);
  call.mockResolvedValueOnce(answer(keep('medium')));
  await scheduledDream(scope,'daily',new Date(2026,11,3,3).getTime());
  expect(await read()).toMatchObject({inventory:{pending:0},runs:[{reviewed:1,incremental:true},{}]});
});

it('allows rephrasing operational parameters without literal matching',async()=>{
  await save('rule',verbose+'仅管理员可用，超时 30 秒。');
  await enableAi();
  const content=edit.content+'仅管理员可用，半分钟超时。';
  vi.spyOn(model,'requestAccountModel').mockResolvedValue(answer({...edit,content}));
  expect((await run()).proposals).toMatchObject([{action:'simplify',status:'applied',after:[{content}]}]);
  expect((await get('rule'))?.item.revision).toBe(2);
});

it('allows consulting an unchanged neighbour without applying an unrelated edit to it',async()=>{
  await complementary();
  const call=vi.spyOn(model,'requestAccountModel').mockResolvedValueOnce(answer(keep('publish'),keep('recover')));
  await run();
  await save('publish',verbose,'发布准备',1);
  call.mockResolvedValueOnce(answer({...edit,ids:['recover']},{...edit,ids:['publish']}));
  await scheduledDream(scope,'daily',new Date(2026,11,3,3).getTime());
  expect((await get('publish'))?.content.trim()).toBe(edit.content);
  expect((await get('recover'))?.item.revision).toBe(1);
  expect(JSON.parse(call.mock.calls[1][1][1].content!)).toContainEqual(expect.objectContaining({id:'recover',reference:true}));
});

it('does not allow a merge to include a source outside a pinned trial',async()=>{
  await complementary();
  vi.spyOn(model,'requestAccountModel').mockResolvedValue(answer(plan));
  expect((await act({action:'run',items:[{id:'publish',revision:1}]})).runs[0]).toMatchObject({reviewed:0,proposals:[]});
  expect((await get('recover'))?.item.revision).toBe(1);
});

it('lets the model promote a verified workflow after one representative task', async () => {
  await report(0, 'author', '现场验证');
  await use('acceptance');
  await enableAi();
  vi.spyOn(model, 'requestAccountModel').mockResolvedValueOnce(answer({
    action:'skill', ids:['deploy'], reason:'发布与回滚均已实测，复用可以降低操作风险',
  }));
  expect((await run()).proposals).toMatchObject([{action:'skill',status:'applied',after:[{content:workflow}]}]);
});

it('never counts two agent writes on the same task and accepts verified unnumbered short workflows',async()=>{
  await report(0,'parent','实例 A 验收通过');
  await report(1,'child','实例 B 验收通过');
  expect((await run()).proposals).toEqual([]);
  const content='发布前备份并校验版本，失败时从备份回滚，复核版本和错误率。';
  await report(2,'parent','简短流程',content);
  await use('one','passed',3);
  await use('two','passed',3);
  await enableAi();
  const call=vi.spyOn(model,'requestAccountModel').mockResolvedValueOnce(answer({action:'skill',ids:['deploy'],reason:'复用收益'}));
  expect((await run()).proposals).toMatchObject([{action:'skill',status:'applied',after:[{content}]}]);
  expect(call).toHaveBeenCalledTimes(1);
});

it('rechecks legacy batch-level AI marks once and respects an explicitly undone merge on a full run',async()=>{
  await complementary();
  const call=vi.spyOn(model,'requestAccountModel').mockResolvedValueOnce(answer(keep('publish'),keep('recover')));
  await run();
  const state=await read();
  await commitDream(scope,scope.userId,state.version,()=>{},async log=>{
    Reflect.deleteProperty(log!,'format');
    return log!;
  });
  expect((await read()).inventory?.pending).toBe(2);
  call.mockResolvedValueOnce(answer(plan));
  await scheduledDream(scope,'daily',new Date(2026,11,2,3).getTime());
  const first=(await read()).runs[0];
  expect(first.proposals).toMatchObject([{action:'merge',status:'applied'}]);
  await act({action:'undo',run:first.id});
  expect((await read()).inventory?.pending).toBe(0);
  call.mockResolvedValueOnce(answer(plan));
  expect((await run()).proposals).toMatchObject([{action:'review',status:'retained'}]);
  expect((await get('recover'))?.content).toContain('按原版本回滚');
});

it('protects startup memories even when the model proposes archiving',async()=>{
  await writeKnowledge(scope,{kind:'memory',operation:'write',request_id:randomUUID(),item_id:'rule',reason:'fixture',
    base_revision:0,startup:true,title:'启动',description:'启动时',content:'发布前必须先备份。'},{user_id:scope.userId});
  await enableAi();
  vi.spyOn(model,'requestAccountModel').mockResolvedValue(answer({action:'archive',ids:['rule'],reason:'任务结束。'}));
  expect((await run()).proposals).toMatchObject([{status:'retained'}]);
  expect((await get('rule'))?.item.revision).toBe(1);
});

it('resumes only pending versions after a slow client batch without rewriting completed entries',async()=>{
  const {dreamCommand}=await import('../src/routes/dream-inputs.js');
  const {AiClientUnavailableError}=await import('../src/services/ai-source.js');
  for (let i=0;i<8;i++) await save('r'+i,verbose.repeat(7));
  await enableAi();
  const completed=new Set<string>();
  let slow=true;
  vi.spyOn(model,'requestAccountModel').mockImplementation(async (_config,messages)=>{
    const data=JSON.parse(messages[1].content!);
    const ids=data.filter((d:{reference?:boolean;content?:string})=>d.content && !d.reference)
      .map((d:{id:string})=>d.id);
    if(slow && completed.size) throw new AiClientUnavailableError('本机 AI 请求超时');
    if(slow) ids.splice(3);
    for(const id of ids) {
      if(completed.has(id)) throw new Error('repeated completed entry');
      completed.add(id);
    }
    return answer(...ids.map(keep));
  });
  const first=await run();
  expect(first.warning).toContain('超时');
  expect(first.reviewed).toBeGreaterThan(0);
  expect(first.reviewed).toBeLessThan(8);
  slow=false;
  const resume=dreamCommand.parse({action:'run',pendingOnly:true});
  const second=(await act(resume)).runs[0];
  expect(second.incremental).toBe(true);
  expect(second.reviewed!+first.reviewed!).toBe(8);
  expect((await read()).inventory?.pending).toBe(0);
  expect((await act(resume)).runs[0].id).toBe(second.id);
});

it('allows a checklist to become a sentence when the decisions survive',async()=>{
  const original=['发布前导出配置，预览环境除外。','- 核实账号和授权。','- 对照清单核实环境。','- 保存回滚入口。'].join('\n');
  await save('rule',original);
  await enableAi();
  const content='发布前导出配置，预览环境除外。核实账号、授权和环境清单，保存回滚入口。';
  vi.spyOn(model,'requestAccountModel').mockResolvedValue(answer({...edit,content}));
  expect((await run()).proposals).toMatchObject([{status:'applied'}]);
  expect((await get('rule'))?.content.trim()).toBe(content);
});

it('accepts a decision to keep a dated note without forcing a rewrite',async()=>{
  const content='从 2026-12-25 起，发布前导出配置，预览环境除外。';
  await save('rule',content);
  await enableAi();
  vi.spyOn(model,'requestAccountModel').mockResolvedValue(answer(keep('rule')));
  expect(await run()).toMatchObject({reviewed:1,calls:1,proposals:[]});
  expect((await get('rule'))?.content.trim()).toBe(content);
});

it('accepts readable sections even when restructuring a dense procedure saves less than ten percent',async()=>{
  const lines=['发布前先备份，预览环境除外。','部署前检查当前账号的权限和目标环境的版本。','切换前留存旧配置，检查回滚步骤和备份位置。','先在隔离环境试运行，确认导入后回读结果与原配置一致。','生产发布失败时先切回旧版本，保留日志供排查。'];
  const body=lines.join('');
  await save('rule','根据上次的讨论结果，我们最后一致确认，'+body);
  await enableAi();
  const content=lines.join('\n- ');
  vi.spyOn(model,'requestAccountModel').mockResolvedValueOnce(answer({...edit,content}));
  expect((await run()).proposals).toMatchObject([{status:'applied',after:[{content}]}]);
});

it('finds Chinese questions and explicit alternatives without treating a partial title as an exact read',async()=>{
  await save('git','部署后核对远端。','Git 推送与核验');
  await save('clean','清理旧会话。','新开和压缩后清理旧会话');
  const search=(q:string)=>searchTabKnowledge(undefined,{kind:'memory',scope:'private-platform',limit:5,q},scope.userId);
  expect((await search('提交推送了吗')).items).toMatchObject([{id:'git',match:{terms:['推送']}}]);
  expect((await search('压缩后旧会话还在')).items[0].id).toBe('clean');
  expect((await search('push|推送')).items[0].id).toBe('git');
  expect((await search('推送 不相关')).items).toEqual([]);
});

it('allows independently reviewed clarification and preserves checked decisions when leaving preview',async()=>{
  await save('rule','发布前备份，预览除外。');
  await save('other','保留');
  await act({action:'settings',settings:{...(await read()).settings,ai:true,mode:'suggest'}});
  const content='发布前先完成备份。\n- 正式发布必须先备份。\n- 预览除外。';
  const call=vi.spyOn(model,'requestAccountModel').mockResolvedValueOnce(answer({...edit,content},keep('other')));
  expect((await run()).proposals).toMatchObject([{status:'preview',after:[{content}]}]);
  expect(call.mock.calls[0][1][1].content).not.toContain('targetChars');
  await act({action:'settings',settings:{...(await read()).settings,mode:'smart'}});
  expect((await read()).inventory?.pending).toBe(1);
  call.mockResolvedValueOnce(answer({...edit,content}));
  await act({action:'run',pendingOnly:true});
  expect((await get('rule'))?.content.trim()).toBe(content);
});

it('checks a missed day once and leaves only a concurrently edited source pending',async()=>{
  await save('one','准备发布服务，备份服务配置。');
  await save('two','准备发布文档，备份文档配置。');
  await enableAi();
  const call=vi.spyOn(model,'requestAccountModel').mockImplementationOnce(async()=>{
    await save('one','改用新方案。','one',1);
    return answer(...['one','two'].map(id=>({action:'simplify',ids:[id],reason:'澄清',title:id,description:'用例',content:id==='one'?'发布服务前备份服务配置。':'发布文档前备份文档配置。'})));
  });
  const now=new Date(2026,11,28,6,30).getTime();
  await scheduledDream(scope,'daily',now);
  expect(call).not.toHaveBeenCalled();
  await scheduledDream(scope,'daily',now,true);
  await scheduledDream(scope,'daily',now,true);
  expect(call).toHaveBeenCalledTimes(1);
  expect((await get('one'))?.content.trim()).toBe('改用新方案。');
  expect((await get('two'))?.content.trim()).toBe('发布文档前备份文档配置。');
  expect((await read()).inventory.pending).toBe(1);
});

it('lets the model defer a low-value check until a later schedule, with edits overriding deferral',async()=>{
  await save('one','发布前先备份配置。');
  await save('two','失败时恢复快照。');
  await enableAi();
  const call=vi.spyOn(model,'requestAccountModel').mockResolvedValueOnce(answer(...['one','two'].map(id=>({action:'defer',ids:[id],reason:'等待后续验收',days:3}))))
    .mockResolvedValueOnce(answer(keep('one'))).mockResolvedValueOnce(answer(keep('two')));
  const tick=(day:number)=>scheduledDream(scope,'daily',new Date(2026,11,day,3).getTime());
  await tick(1);
  await tick(2);
  expect(call).toHaveBeenCalledTimes(1);
  await save('one','发布前复核配置和备份。','one',1);
  await tick(3);
  expect(call).toHaveBeenCalledTimes(2);
  await tick(4);
  expect(call).toHaveBeenCalledTimes(3);
  expect((await read()).inventory.pending).toBe(0);
});

it('distills incidental literals, never appends old titles and stabilizes',async()=>{
  await save('rule',verbose+'样本 2026，脚本 `sample.sh`。','发布记录');
  await enableAi();
  const call=vi.spyOn(model,'requestAccountModel').mockResolvedValueOnce(answer({...edit,keywords:['发布记录','备份配置','回退前置']}));
  const first=await run();
  expect(await get('rule')).toMatchObject({item:{keywords:['回退前置'],revision:2}});
  expect((await searchTabKnowledge(undefined,{scope:'private-platform',kind:'memory',q:'回退前置',limit:5},scope.userId)).items[0].id).toBe('rule');
  await act({action:'run',pendingOnly:true});
  expect(call).toHaveBeenCalledTimes(1);
  call.mockResolvedValueOnce(answer(keep('rule')));
  await run();
  expect((await get('rule'))?.item.revision).toBe(2);
  await act({action:'undo',run:first.id});
  expect((await get('rule'))?.content).toContain('sample.sh');
});

it('archives one-time receipts without an expiry phrase and restores search',async()=>{
  await save('receipt','本轮已验证打印预览，测试文件已清理。');
  await enableAi();
  const ids=['receipt'];
  vi.spyOn(model,'requestAccountModel').mockResolvedValueOnce(answer({ids,action:'archive',reason:'只有本次回执。'}));
  const first=await run();
  expect(first.proposals).toMatchObject([{status:'applied',action:'archive'}]);
  expect(await get('receipt')).toBeNull();
  await act({action:'undo',run:first.id});
  expect((await get('receipt'))?.content).toContain('打印预览');
});

it('reopens previously seen versions once, without making the tail wait for another day',async()=>{
  for(let i=0;i<26;i++) await save('m'+i,'规则'+i);
  await enableAi();
  const call=vi.spyOn(model,'requestAccountModel').mockImplementation(async(_,messages)=>{
    const data=JSON.parse(messages[1].content!);
    return answer(...data.map((d:{id:string})=>keep(d.id)));
  });
  await run();
  await commitDream(scope,scope.userId,(await read()).version,()=>{},async log=>{
    Reflect.deleteProperty(log!,'policy');
    return log!;
  });
  expect((await read()).inventory.pending).toBe(26);
  await act({action:'run',pendingOnly:true});
  expect((await read()).runs[0].reviewed).toBe(26);
  expect((await read()).inventory.pending).toBe(0);
  const n=call.mock.calls.length;
  await act({action:'run',pendingOnly:true});
  expect(call).toHaveBeenCalledTimes(n);
});

it('keeps negative evidence across subsequent passes and rejects a destructive suggestion',async()=>{
  await save('rule',verbose);
  await enableAi();
  for(const outcome of ['failed','passed','passed'] as const) await recordKnowledgeUse(scope,{kind:'memory',request_id:randomUUID(),item_id:'rule',base_revision:1,reason:'test',outcome},{user_id:scope.userId,task_key:randomUUID()});
  vi.spyOn(model,'requestAccountModel').mockResolvedValueOnce(answer(edit));
  expect((await run()).proposals).toMatchObject([{status:'retained'}]);
  expect((await get('rule'))?.item.revision).toBe(1);
});

it('restricts a revision-pinned trial to the requested originals and preserves the queue',async()=>{
  await save('one',verbose);await save('other',verbose);
  await enableAi();
  const call=vi.spyOn(model,'requestAccountModel').mockResolvedValueOnce(answer(keep('one')));
  const command={action:'run' as const,items:[{id:'one',revision:1}]};
  await expect(act({...command,pendingOnly:true})).rejects.toMatchObject({statusCode:400});
  expect((await act(command)).runs[0].reviewed).toBe(1);
  expect(JSON.parse(call.mock.calls[0][1][1].content!).map((d:{id:string})=>d.id)).toEqual(['one']);
  expect((await read()).inventory.pending).toBe(1);
  await save('one','new','one',1);
  await expect(act(command)).rejects.toMatchObject({statusCode:409});
});

it('requires renderable Mermaid before applying a branch diagram',async()=>{
  const renderer=await import('../src/services/platform-ai/outbound-mermaid.js');
  const render=vi.spyOn(renderer,'renderOutboundMermaid').mockRejectedValueOnce(Error('invalid')).mockResolvedValue(Buffer.from('fixture'));
  await save('rule',verbose);
  await enableAi();
  const diagram={...edit,content:edit.content+'\n\n```mermaid\nflowchart TD\n A{预览} -->|否| B[导出配置]\n```'};
  vi.spyOn(model,'requestAccountModel').mockResolvedValue(answer(diagram));
  expect((await run()).proposals[0].status).toBe('retained');
  expect(render).toHaveBeenCalledTimes(1);
  expect((await run()).proposals[0].status).toBe('applied');
  expect((await get('rule'))?.content.trim()).toBe(diagram.content);
});

it('rejects accumulating complete records through agent writes including repeated explicit preferences',async()=>{
  for(const pref of [true,false]) {
    const id=pref?'pref':'shared';
    const original='列表按客户汇总。\n\n仅管理员查看明细。';
    await save(id,original,id,0,pref);
    const write=(content:string,title=id)=>writeKnowledge(scope,{
      kind:'memory',operation:'write',request_id:randomUUID(),item_id:id,reason:'fixture',base_revision:1,
      content,title,description:'用例',...(pref && title===id && {preference_signal:'explicit' as const}),
    },{user_id:scope.userId,tab_id:'agent'});
    await expect(write(original+'\n\n本次工单又验证了字段。')).rejects.toMatchObject({statusCode:409});
    await expect(write('补测。\n\n'+original)).rejects.toMatchObject({statusCode:409});
    if (pref) await expect(write('新产品需求。','其他')).rejects.toMatchObject({statusCode:409});
    expect((await get(id))?.item.revision).toBe(1);
    await write('列表按客户汇总；明细仅管理员可见，导出同样受限。');
    expect((await get(id))?.item.preference?.status).toBe(pref?'explicit':undefined);
  }
});

it('keeps a receipt if the model decides to retain it without a loss field',async()=>{
  await save('log','回归结束，临时目录已清理。');
  await enableAi();
  const ids=['log'];
  vi.spyOn(model,'requestAccountModel').mockResolvedValue(answer({ids,action:'keep',reason:'待后续核实'}));
  const r=await run();
  expect(r).toMatchObject({proposals:[],calls:1,reviewed:1});
  expect(r.targets).toEqual([{id:'log',revision:1,loss:'待后续核实'}]);
});

it('preserves differing scopes and blocks an unsupported override even within one record',async()=>{
  await save('summary','总报表含所有班组。旧要求并排展示。主管明确纠正，只显示所选班组的明细。');
  await save('access','旧记录说可导出，后来有人说不允许，范围不明。');
  await enableAi();
  const content='报表统计全部班组，明细只显示所选班组。';
  const call=vi.spyOn(model,'requestAccountModel').mockResolvedValueOnce(answer(
    {...edit,ids:['summary'],content,title:'报表与明细',reason:'保留统计范围，采用明确纠正的展示规则。'},
    {action:'conflict',ids:['access'],reason:'不能按先后决定导出权限。'}));
  expect((await run()).reviewed).toBe(2);
  expect((await get('summary'))?.content.trim()).toBe(content);
  expect((await get('access'))?.item.revision).toBe(1);
  expect(call.mock.calls[0][1][0].content).toContain('不同范围并存');
  expect(call.mock.calls[0][1][0].content).toContain('明确纠正');
});

it('considers all 99 short memories in a single scheduled call',{timeout:30000},async()=>{
  for(let i=0;i<99;i++) await save('d'+i,'规则'+i);
  await enableAi();
  const call=vi.spyOn(model,'requestAccountModel').mockImplementation(async (_,messages)=>{
    const docs=JSON.parse(messages[1].content!);
    return answer({action:'keep',ids:docs.map((d:{id:string})=>d.id),note:'忽略额外字段'});
  });
  await scheduledDream(scope,'daily',new Date(2026,11,28,3).getTime());
  expect(await read()).toMatchObject({inventory:{pending:0},runs:[{reviewed:99,calls:1}]});
  expect(call).toHaveBeenCalledTimes(1);
  expect((await read()).runs[0].warning).toBeUndefined();
});

it('recovers a truncated answer in the same run without a stale warning or duplicate changes',async()=>{
  await save('rule',verbose);
  await save('clear','预览不改动原文。');
  await enableAi();
  const call=vi.spyOn(model,'requestAccountModel').mockResolvedValueOnce({content:'['})
    .mockImplementation(async (_,messages)=>{
      const docs=JSON.parse(messages[1].content!);
      return answer(...docs.map((d:{id:string})=>d.id==='rule'?{...edit,extra:'安全忽略'}:{action:'keep',ids:[d.id]}));
    });
  const r=await run();
  expect(r.reviewed).toBe(2);
  expect(r.warning).toBeUndefined();
  expect(call.mock.calls.length).toBeLessThanOrEqual(4);
  expect((await get('rule'))?.item.revision).toBe(2);
  expect((await read()).inventory.pending).toBe(0);
});

it('lets the model edit, keep and consolidate across the scope in one turn',async()=>{
  await complementary();
  await save('rule',verbose);
  await save('other','保留完整的处理原则。');
  const call=vi.spyOn(model,'requestAccountModel').mockResolvedValue(answer(plan,edit,{action:'keep',ids:['other']}));
  const result=await run();
  expect(result.reviewed).toBe(4);
  expect(call).toHaveBeenCalledTimes(1);
  expect(result.warning).toBeUndefined();
  expect(await get('recover')).toBeNull();
  expect((await get('rule'))?.content.trim()).toBe(edit.content);
  await act({action:'undo',run:result.id});
  expect((await get('recover'))?.item.revision).toBe(3);
  expect((await get('rule'))?.content.trim()).toBe(verbose);
});

it('preserves distinct measurements and version references in the scheduled consolidation goal',async()=>{
  const a='普通集群实测 22 个任务', b='高可用集群实测 24 个任务', link='https://example.test/v3.1';
  await save('publish',a+' '+link);
  await save('recover',b);
  await enableAi();
  const call=vi.spyOn(model,'requestAccountModel').mockResolvedValue(answer({...plan,content:[a,b,link].join('。')}));
  await scheduledDream(scope,'daily',new Date(2026,11,28,3).getTime());
  expect(call).toHaveBeenCalledTimes(1);
  expect(call.mock.calls[0][1][0].content).toMatch(/合并、精简.*归档.*实测值.*适用条件.*版本链接/);
  for(const value of [a,b,link]) expect(call.mock.calls[0][1][1].content).toContain(value);
  for (const value of [a,b,link]) expect((await get('publish'))?.content).toContain(value);
  expect(await get('recover')).toBeNull();
});

it('skips absent knowledge and checks the first memory at the configured time',async()=>{
  const tick=()=>scheduledDream(scope,'daily',new Date(2026,11,28,3).getTime());
  await tick();
  expect(await read()).toMatchObject({inventory:{memories:0},runs:[]});
  await save('first','独有');
  expect((await read()).next).toBeTruthy();
  await tick();
  expect((await read()).inventory.pending).toBe(0);
});

it('retains a disputed skill for review without hiding an identically named memory',async()=>{
  await save('deploy','Check the deployed version.','Deploy');
  await writeKnowledge(scope,{operation:'write',kind:'skill',item_id:'deploy',request_id:randomUUID(),base_revision:0,
    content:'Check the deployed version.',description:'用例',title:'Deploy',reason:'fixture'}, {user_id:scope.userId});
  await use('root');await use('second');
  await recordKnowledgeUse(scope,{kind:'skill',request_id:randomUUID(),item_id:'deploy',base_revision:1,outcome:'failed',reason:'changed flag'}, {user_id:scope.userId,task_key:'third'});
  const report=await run();
  expect(report.proposals).toContainEqual(expect.objectContaining({action:'review',status:'retained',before:[expect.objectContaining({kind:'skill',id:'deploy'})]}));
  expect(report.validated).toBe(1);
  expect(await get('deploy')).not.toBeNull();
  expect((await read()).skill_reviews).toMatchObject([{id:'deploy',revision:1,effectiveness:{counts:{failed:1}}}]);
});
