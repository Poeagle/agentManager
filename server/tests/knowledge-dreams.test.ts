import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {randomUUID} from 'node:crypto';
import {createTestDatabase} from './helpers/database.js';
import {createUser} from '../src/auth.js';
import {changeManagedPersonalKnowledgeGrant,getKnowledge,permanentlyDeleteMemory,writeKnowledge} from '../src/services/shared-knowledge.js';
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
  expect((await read()).runs[0].proposals[0].status).toBe('pending');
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

it('requires verification before upgrading and rolls back Skill plus memory together',async()=>{
  await save('test','先启动，再执行用例，最后停止服务，核对端口释放。','测试流程');
  const first=await run();
  const p=first.proposals[0];
  expect(p.action).toBe('skill');
  const cmd={action:'apply' as const,run:first.id,index:0};
  await expect(act(cmd)).rejects.toMatchObject({statusCode:400});
  expect(await get('test')).not.toBeNull();
  await act({...cmd,verification:'隔离项目代表性流程复验通过'});
  expect(await get('test')).toBeNull();
  const skill=()=>getKnowledge(scope,'skill',p.after[0].id);
  expect((await skill())?.content).toContain('端口释放');
  await act({action:'undo',run:first.id});
  expect(await skill()).toBeNull();
  expect(await get('test')).not.toBeNull();
});

it('splits independent paragraphs, flags conflicting rules and restores the entire run',async()=>{
  await save('one','## 甲\n部署\n\n## 乙\n验证');
  await save('left','按活跃时间排序','项目侧栏按最后活跃排序，每分钟更新顺序');
  await save('right','按保存顺序排序','项目侧栏按保存的会话顺序显示');
  const first=await run();
  expect(first.proposals.map(p=>p.action)).toEqual(['split','review']);
  await act({action:'apply',run:first.id,index:0});
  const id=first.proposals[0].after[1].id;
  expect((await get(id))?.content).toContain('验证');
  await act({action:'apply',index:1,run:first.id,content:'按活跃排序'});
  expect(await get('right')).toBeNull();
  await act({action:'undo',run:first.id});
  expect((await get('one'))?.content).toContain('## 乙');
  expect(await get(id)).toBeNull();
  expect(await get('right')).not.toBeNull();
});

it('uses opted-in AI suggestions without applying them automatically',async()=>{
  const call=vi.spyOn(model,'callModel').mockResolvedValue({role:'assistant',content:JSON.stringify([
    {action:'simplify',ids:['brief'],reason:'压缩描述',parts:[{title:'格式',content:'正文'}]},
  ])});
  await save('brief','很长的正文');
  await run();
  expect(call).not.toHaveBeenCalled();
  await act({action:'settings',settings:{...(await read()).settings,mode:'auto',ai:true}});
  const first=await run();
  expect(first.proposals[0].status).toBe('pending');
  expect((await get('brief'))?.content).toContain('很长');
  expect(call.mock.calls[0][2]).toBeUndefined();
});

it('keeps a short independent rule after partial Skill promotion and restores the source',async()=>{
  await save('task','先启动服务，再执行回归，最后核对结果。');
  const original=await get('task');
  const first=await run();
  await act({action:'apply',index:0,run:first.id,verification:'隔离验证完成',retain:'测试必须通过'});
  expect((await get('task'))?.content).toBe('测试必须通过\n');
  await act({action:'undo',run:first.id});
  expect((await get('task'))?.content).toBe(original?.content);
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

it('excludes granted memories and prevents applying a draft after a new grant',async()=>{
  const other=createUser({username:'reader-dream',password:'example-password'}).id;
  await save('grant','同一段\n\n同一段');
  await act({action:'settings',settings:{...(await read()).settings,mode:'suggest'}});
  const first=await run();
  expect(first.proposals[0].action).toBe('simplify');
  await changeManagedPersonalKnowledgeGrant(scope,'memory','grant',other,true,1);
  await expect(act({action:'apply',run:first.id,index:0})).rejects.toMatchObject({statusCode:409});
  expect((await run()).count).toBe(0);
  expect((await get('grant'))?.item.revision).toBe(1);
});

it('requires a current covering Skill before archiving a memory and can restore the memory alone',async()=>{
  await save('rule','上线前检查','发布');
  const skill=(base_revision:number,content:string)=>writeKnowledge(scope,{
    operation:'write',kind:'skill',title:'发布',description:'发布',item_id:'publish',base_revision,
    reason:'示例',request_id:randomUUID(),content,keywords:[],startup:false,
  },{user_id:scope.userId});
  await skill(0,'上线前检查');
  const first=await run();
  const cmd={action:'apply' as const,run:first.id,index:0,verification:'演练通过'};
  expect(first.proposals[0].action).toBe('archive');
  await skill(1,'先上线前检查，再发布');
  await expect(act(cmd)).rejects.toMatchObject({statusCode:409});
  const latest=await run();
  await act({...cmd,run:latest.id});
  expect(await get('rule')).toBeNull();
  await act({action:'undo',run:latest.id});
  expect((await get('rule'))?.content).toContain('上线前检查');
  expect((await getKnowledge(scope,'skill','publish'))?.item.revision).toBe(2);
});
