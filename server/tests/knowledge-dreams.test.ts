import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {randomUUID} from 'node:crypto';
import {createTestDatabase} from './helpers/database.js';
import {createUser} from '../src/auth.js';
import {searchTabKnowledge,commitDream,changeManagedPersonalKnowledgeGrant,getKnowledge,permanentlyDeleteMemory,writeKnowledge} from '../src/services/shared-knowledge.js';
import {changeDream,scheduledDream,readDream,startDreamScheduler} from '../src/services/knowledge-dreams.js';
import * as model from '../src/services/platform-ai/model.js';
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

it('requires repeated successful use, concrete benefits and a complete workflow, then upgrades and undoes atomically',async()=>{
  await report(0,'a','实例 A 验收通过');
  expect((await run()).proposals).toEqual([]);
  await report(1,'a','实例 B 复验通过');
  expect((await run()).proposals).toEqual([]);
  await report(2,'b','实例 C 验收通过');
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

it('automatically splits only independently scoped original sections and can undo',async()=>{
  await save('one','## 本地部署\n适用条件：本地服务\n启动\n\n## 远程验证\n适用场景：远程实例\n检查结果');
  await save('two','## 甲\n部署\n\n## 乙\n验证');
  const call=vi.spyOn(model,'callModel').mockResolvedValue({role:'assistant',content:JSON.stringify([
    {action:'split',ids:['one']},{action:'split',ids:['two']},
  ])});
  expect((await run()).proposals).toEqual([]);
  expect(call).not.toHaveBeenCalled();
  await act({action:'settings',settings:{...(await read()).settings,ai:true}});
  const first=await run();
  expect(first.proposals).toMatchObject([{action:'split',status:'applied'}]);
  const id=first.proposals[0].after[1].id;
  expect((await get(id))?.content).toContain('验证');
  await act({action:'undo',run:first.id});
  expect((await get('one'))?.content).toContain('## 远程验证');
  expect(await get(id)).toBeNull();
});

it('rejects model-generated Skill and text, and only combines covered aliases',async()=>{
  const call=vi.spyOn(model,'callModel').mockResolvedValueOnce({role:'assistant',content:JSON.stringify([
    {action:'skill',ids:['brief'],parts:[{title:'任意技能',content:'写入任意内容'}]},
  ])}).mockResolvedValue({role:'assistant',content:JSON.stringify([
    {action:'merge',ids:['brief','conflict']},{action:'merge',ids:['brief','alias']},
  ])});
  await save('brief','先保存，再打开，最后核对结果。','手册导出验收');
  await save('alias','先保存，再打开，最后核对结果。','手册导出验收步骤');
  await save('conflict','禁止导出','手册导出验收规则');
  await act({action:'settings',settings:{...(await read()).settings,mode:'auto',ai:true}});
  expect(await run()).toMatchObject({proposals:[],warning:expect.any(String)});
  expect((await run()).proposals).toMatchObject([{action:'merge',status:'applied'}]);
  expect(await get('alias')).toBeNull();
  expect(await get('conflict')).not.toBeNull();
  expect((await get('brief'))?.item.keywords).toContain('手册导出验收步骤');
  expect(call.mock.calls[0][2]).toBeUndefined();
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
    const {proposals}=log!.runs[0];
    const original={...proposals[0].before[0],id:'b',content:'其他'};
    proposals.unshift({action:'skill',reason:'旧建议',before:[original],after:[],status:'pending' as never});
    return log!;
  });
  const migrated=await read();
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
