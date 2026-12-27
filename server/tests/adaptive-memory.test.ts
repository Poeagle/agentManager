import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import { expect, it, vi } from 'vitest';
import { prepareBriefPrefix, prependBriefPayload, parseBriefContext, type BriefMessage } from '../src/shared/conversation-brief.js';
import { createTestDatabase } from './helpers/database.js';
import { getKnowledge, knowledgeStartupCatalog, searchTabKnowledge, writeKnowledge } from '../src/services/shared-knowledge.js';

async function replay(input: string, rounds: string[][], image = false) {
  const messages: BriefMessage[] = rounds.flatMap(([question, answer], i) => [
    {id: 'u'+i, role:'user', text: question, timestamp:null},
    ...(answer ? [{id:'a'+i, role:'assistant' as const, text:answer, phase:'final' as const, timestamp:null}] : []),
  ]);
  const prefix = await prepareBriefPrefix('s','n',Buffer.byteLength(input),async () => ({
    messages, native_id:'n',session_id:'s',available:true,generation:'g',has_more:false,reset:false,
  }));
  const sent = prependBriefPayload({input, ...(image && {attachments:[{kind:'image',name:'new.png',path:'/new.png',offset:0}]})}, prefix);
  const parsed = parseBriefContext(sent.input)!;
  expect(parsed.input).toBe(input);
  if (image) expect(sent.attachments![0].offset).toBe(parsed.prefixLength);
  return { ...parsed.context, before:Buffer.byteLength(prefix), after:Buffer.byteLength(sent.input)-Buffer.byteLength(input) };
}

const history = [
  ['优化内置 Skill 的示例和导航', '已完成。' + '链接检查结果。'.repeat(450)],
  ['修复输入栏遮挡', '已部署。' + '布局回归结果。'.repeat(350) + '六项复验通过'],
];

it('compares the same archive for a topic change, attachment, targeted follow-up and ambiguous continuation', async () => {
  const change = await replay('新话题，调研推荐系统中的分层记忆', history);
  expect(change.omitted_turns).toBe(2);
  expect(change.turns).toHaveLength(0);
  const attachment = await replay('这个你调研一下？', history, true);
  expect(attachment.after).toBeLessThan(attachment.before / 2);
  const follow = await replay('输入栏遮挡的复验结果如何？', history);
  expect(follow.turns.map(t=>t.input)).toEqual(['修复输入栏遮挡']);
  expect(follow.turns[0].conclusion).toContain('六项复验通过');
  const independent = await replay('调研火星探测器推进系统的发展历程',history);
  expect(independent.after).toBeLessThan(independent.before / 3);
  expect(independent.turns.map(t=>t.input)).toEqual(history.map(r=>r[0]));
  expect(independent.turns[1].conclusion).toContain('六项复验通过');
  const keep = await replay('按照你的设计继续',history);
  expect(keep.before).toEqual(keep.after);
  console.info('brief UTF-8 bytes', [change, attachment, follow, independent, keep].map(({before, after})=>[before, after]));
});

it('keeps unfinished work, dependency chains, references and uncertain requests', async () => {
  const pending = await replay('换个话题，分析旅行路线', [...history,['提交发版','待确认是否发布'],['查看任务']]);
  expect(pending.turns.map(t=>t.input)).toEqual(['提交发版','查看任务']);
  for (const state of ['验收未通过','仍有一项问题','发布失败，等待授权','unresolved release']) {
    const pending = await replay('新话题，设计另一个工具', [[history[0][0], state], history[1]]);
    expect(pending.turns).toHaveLength(2);
  }
  for (const input of ['继续','沿用上次格式，调研用户画像','按之前的建议继续改造输入栏遮挡','那六项失败呢？']) {
    expect((await replay(input,history)).turns).toHaveLength(2);
  }
  expect((await replay('分析输入栏遮挡方案', [history[0],['按上述方案处理','输入栏遮挡']])).turns).toHaveLength(2);
});

it('uses independent evidence, suspends conflicts and restores only a confirmed preference', async () => {
  const fixture = createTestDatabase();
  try {
    const scope = {scope:'private-platform',userId:'alice'} as const;
    const save = (base_revision:number, preference_signal:import('../src/shared/preference.js').PreferenceSignal, reason:string, title='报告默认用 Markdown') =>
      writeKnowledge(scope, {operation:'write',kind:'memory', item_id:'reports', request_id:'req-'+base_revision,
        base_revision,reason,preference_signal,title,description:'报告格式',content:title,keywords:[],startup:false},
        {user_id:'alice',tab_id:'work'});
    const startup = () => knowledgeStartupCatalog(undefined,'alice');
    expect(await save(0,'support','首次独立选择')).toMatchObject({preference:{status:'candidate',support:1}});
    expect((await startup()).titlesByScope['private-platform']).toBeUndefined();
    await expect(save(1,'support','首次独立选择')).rejects.toMatchObject({statusCode:409});
    const second = await save(1,'support','另一次选择');
    expect(second).toMatchObject({preference:{status:'stable',support:2}});
    expect(await save(1,'support','另一次选择')).toEqual(second);
    expect((await startup()).preferences['private-platform']).toEqual([{id:'reports',summary:'报告默认用 Markdown'}]);
    expect(JSON.stringify(await knowledgeStartupCatalog(undefined,'bob'))).not.toContain('Markdown');
    expect(await save(2,'conflict','出现长期相反信号')).toMatchObject({preference:{status:'disputed',conflicts:1}});
    expect(JSON.stringify(await startup())).not.toContain('Markdown');
    expect((await searchTabKnowledge(undefined,{q:'报告',limit:2},'alice')).items[0]).toMatchObject({id:'reports',preference:{status:'disputed'}});
    await save(3,'support','再次选择');
    expect(JSON.stringify(await startup())).not.toContain('Markdown');
    await save(4,'support','再次独立选择');
    expect(JSON.stringify(await startup())).toContain('Markdown');
    await save(5,'explicit','用户明确纠正','报告改为纯文本');
    await expect(save(6,'conflict','偶发例外','报告改为纯文本')).rejects.toMatchObject({statusCode:409});
    expect(JSON.stringify(await startup())).not.toContain('Markdown');
    expect((await getKnowledge(scope,'memory','reports'))?.item).toMatchObject({preference:{status:'explicit'}});
    await save(6,'clear','撤销默认偏好','报告改为纯文本');
    expect((await startup()).preferences).toEqual({});
    expect((await startup()).titlesByScope['private-platform']).toEqual(['报告改为纯文本']);
  } finally { fixture.cleanup(); }
});

it('ages only inferred defaults, without deleting knowledge or renewing evidence on reads', async () => {
  const fixture = createTestDatabase();
  const scope = {scope:'private-platform',userId:'user'} as const;
  const save = (id:string, base_revision:number, signal:'support'|'explicit') => writeKnowledge(scope, {
    kind:'memory', operation:'write', item_id:id, base_revision, request_id:id+base_revision,
    title:id, content:id, description:id, keywords:[],startup:false, preference_signal:signal, reason:'observation '+base_revision,
  }, {user_id:'user'});
  try {
    await save('always',0,'explicit');
    await save('inferred',0,'support');
    await save('inferred',1,'support');
    const later = Date.now()+91*86400000;
    vi.spyOn(Date,'now').mockReturnValue(later);
    const profile = (await knowledgeStartupCatalog(undefined,'user')).preferences;
    expect(profile['private-platform']).toEqual([{id:'always',summary:'always'}]);
    const stale = await getKnowledge(scope,'memory','inferred');
    expect(stale).toMatchObject({content:'inferred\n',item:{preference:{status:'stale'}}});
    expect(await save('inferred',2,'support')).toMatchObject({preference:{status:'candidate',support:1}});
  } finally { vi.restoreAllMocks(); fixture.cleanup(); }
});

it('deduplicates and budgets startup defaults, honoring project overrides only within the project',async()=>{
  const fixture = createTestDatabase();
  try {
    const save = (id:string,title:string,projectId?:string) => writeKnowledge(
      projectId ? {scope:'private-project',projectId,userId:'alice'} : {scope:'private-platform',userId:'alice'}, {
        operation:'write', item_id:id, kind:'memory',title, content:'private evidence', description:'summary',
        keywords:[], startup:false, base_revision:0,request_id:id, reason:'user specified', preference_signal:'explicit',
      }, {user_id:'alice'});
    await save('reports','全局报告用简体');
    await save('reports','项目报告用繁体','foo');
    const scoped = await knowledgeStartupCatalog('foo','alice');
    expect(JSON.stringify(scoped)).not.toContain('全局报告用简体');
    expect(JSON.stringify(scoped)).toContain('项目报告用繁体');
    await writeFile(join(fixture.dir,'knowledge','projects','foo','alice','index.json'),'{');
    const unavailable = await knowledgeStartupCatalog('foo','alice');
    expect(unavailable.unavailable).toBe(true);
    expect(JSON.stringify(unavailable)).not.toContain('全局报告用简体');
    expect(JSON.stringify(await knowledgeStartupCatalog('else','alice'))).toContain('全局报告用简体');
    await save('variant','全局报告用简体  SQL');
    await save('variant2','全局报告用简体 sql');
    const normalized = await knowledgeStartupCatalog(undefined,'alice');
    const defaults = normalized.preferences['private-platform']!;
    expect(defaults.filter(p=>/sql/i.test(p.summary))).toHaveLength(1);
    expect(normalized.titlesByScope['private-platform']?.some(t=>/sql/i.test(t))).toBe(false);
    for(let n=0;n<12;n++) await save('length-'+n, '默认'.repeat(55)+Math.floor(n/2));
    const {preferences,titlesByScope} = await knowledgeStartupCatalog(undefined,'alice');
    const selected = preferences['private-platform']!;
    const titles = titlesByScope['private-platform']!;
    expect(selected.length).toBeLessThanOrEqual(5);
    expect(JSON.stringify(selected).length+JSON.stringify(titles).length).toBeLessThanOrEqual(652);
    const combined = [...titles,...selected.map(p=>p.summary)];
    expect(new Set(combined).size).toBe(combined.length);
    expect((await searchTabKnowledge(undefined,{q:'默认',limit:20},'alice')).items).toHaveLength(12);
  } finally {fixture.cleanup();}
});

it('deduplicates a message even if paraphrased and keeps the evidence through archive and restore', async () => {
  const fixture = createTestDatabase();
  try {
    const scope = {scope:'private-platform',userId:'alice'} as const;
    const item = {kind:'memory',item_id:'order'} as const;
    const source = {user_id:'alice',tab_id:'a',message_id:'first'};
    const launch = () => knowledgeStartupCatalog(undefined,source.user_id);
    await writeKnowledge(scope, {...item,operation:'write',base_revision:0,request_id:'first',reason:'选择摘要',
      title:'周报先给摘要',description:'周报',keywords:[],content:'正文和证据',startup:false,preference_signal:'support'},source);
    const follow = {...item,operation:'observe',base_revision:1,request_id:'second',reason:'独立选择',
      preference_signal:'support'} as const;
    await expect(writeKnowledge(scope,follow,source)).rejects.toMatchObject({statusCode:409});
    const updated = await writeKnowledge(scope,follow,{...source,message_id:'second'});
    expect(updated.preference).toMatchObject({status:'stable',support:2});
    expect(updated).not.toHaveProperty('evidence_key');
    const actor = {user_id:'alice'};
    await writeKnowledge(scope,{...item,operation:'archive',base_revision:2,request_id:'archive',reason:'暂时停用'},actor);
    expect((await launch()).preferences).toEqual({});
    await expect(writeKnowledge(scope,{...follow,base_revision:3,request_id:'inactive'},actor)).rejects.toMatchObject({statusCode:409});
    await writeKnowledge(scope,{...item,operation:'restore',base_revision:3,revision:3,request_id:'restore',reason:'恢复'},actor);
    expect((await launch()).preferences['private-platform']).toEqual([{id:'order',summary:'周报先给摘要'}]);
    expect(await getKnowledge(scope,'memory',item.item_id)).toMatchObject({
      content:'正文和证据\n',item:{revision:4,preference:updated.preference},
    });
    await expect(writeKnowledge(scope,{...follow,base_revision:4,request_id:'duplicate'},source)).rejects.toMatchObject({statusCode:409});
  } finally { fixture.cleanup(); }
});
