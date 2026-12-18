import Fastify from 'fastify';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {createUser} from '../src/auth.js';
import {agentDocsRoutes} from '../src/routes/agent-docs.js';
import {getDb} from '../src/db/index.js';
import {updateAiConfig} from '../src/services/platform-ai/config.js';
import {compactConversation,completedConversation,conversationHistoryForModel} from '../src/services/platform-ai/context.js';
import {PLATFORM_SYSTEM_PROMPT, type ModelMessage} from '../src/services/platform-ai/model.js';
import * as scheduled from '../src/services/platform-ai/scheduled-observation.js';
import * as tools from '../src/services/platform-ai/tools.js';
import {getConversation, receiveMessage} from '../src/services/platform-ai/store.js';
import {PlatformAiWorker} from '../src/services/platform-ai/worker.js';
import {createTestDatabase} from './helpers/database.js';

let cleanup: () => void;
let worker: PlatformAiWorker;
let app: ReturnType<typeof Fastify>;
let userId: string;
beforeEach(() => {
  ({cleanup} = createTestDatabase());
  userId = createUser({username:'admin', password:'password1', role:'admin'}).id;
  updateAiConfig({enabled:true, endpoint:'https://model.example/v1', model:'test', api_key:'test-secret', max_tool_rounds:1});
  app = Fastify();
  worker = new PlatformAiWorker(app);
});
afterEach(async () => {
  await worker.stop(); await app.close();
  vi.restoreAllMocks(); vi.unstubAllGlobals(); cleanup();
});
const reply = (message: unknown) => new Response(JSON.stringify({choices:[{message}]}));
const inbound = (content: string, messageId: string) => receiveMessage({userId, externalUserId:userId,chatId:'cache-test',messageId,content});

describe('stable platform conversation context', () => {
  it('retains history beyond twenty messages until the budget is exceeded', () => {
    const history: ModelMessage[] = Array.from({length:30}, (_,index) => ({role:index % 2 ? 'assistant':'user', content:String(index)}));
    expect(compactConversation(history)).toBe(history);
  });
  it('compacts in batches without orphaning tool results or discarding the latest user turn', () => {
    const turn = (id: string, size: number): ModelMessage[] => [
      {role:'user',content:id},
      {role:'assistant',content:null,tool_calls:[{id,type:'function',function:{name:'read_tab',arguments:'{}'}}]},
      {role:'tool',tool_call_id:id,content:'x'.repeat(size)},
      {role:'assistant',content:'done'},
    ];
    const latest = turn('latest',1000);
    expect(compactConversation([...turn('old',40000),...turn('middle',33000),...latest])).toEqual(latest);
    const huge = turn('huge',70000);
    expect(compactConversation([...turn('old',1000),...huge])).toEqual(huge);
  });
  it('keeps tool schemas, timestamps and full tool history stable across rounds and later turns', async () => {
    vi.spyOn(tools,'executePlatformTool').mockResolvedValue({tabs:[{tab_name:'设计',status:'busy'}]});
    const bodies: any[] = [];
    const fetchMock = vi.fn(async (_url: unknown, options: any) => {
      bodies.push(JSON.parse(options.body));
      if (bodies.length === 1 || bodies.length === 3) return reply({content:null,tool_calls:[{id:'call-'+bodies.length,type:'function',function:{name:'list_project_tabs',arguments:'{}'}}]});
      return reply({content:'设计正在处理。'});
    });
    vi.stubGlobal('fetch',fetchMock);
    const first=inbound('查看进度','first');
    worker.tick(); await worker.drain();
    expect(bodies).toHaveLength(2);
    expect(bodies[0].messages[0]).toMatchObject({role:'system', content:expect.stringContaining(PLATFORM_SYSTEM_PROMPT)});
    expect(bodies[0].messages[0].content).toContain('feedback.record');
    expect(bodies[0].messages[0].content).not.toMatch(/每日整理|前一天的反馈|立即报告确实无法排除的外部阻塞/);
    expect(bodies[0].messages[0].content).toContain('## 任务结束前主动反思');
    expect(bodies[0].messages[0].content).toContain('仅在用户明确要求或用户配置的整理任务中');
    const declared = bodies[0].tools as typeof tools.PLATFORM_TOOLS;
    expect(declared.find(tool => tool.function.name === 'feedback')?.function.parameters).toMatchObject({
      properties: { happened: { type: 'string' }, impact: { type: 'string' }, evidence: { type: 'string' } },
    });
    expect(bodies[1].messages.slice(0,2)).toEqual(bodies[0].messages);
    expect(bodies[1].tools).toEqual(bodies[0].tools);
    expect(bodies[1].tool_choice).toBe('none');
    const history=JSON.parse(getConversation(first.conversation_id)!.context);
    expect(history.map((message: ModelMessage)=>message.role)).toEqual(['user','assistant','tool','assistant']);
    expect(history[0].runtime_context).toContain('当前时间：');
    expect(history[0].content).toBe('查看进度');
    expect(bodies[0].messages[1]).not.toHaveProperty('runtime_context');
    inbound('再看一下','second'); worker.tick(); await worker.drain();
    expect(bodies).toHaveLength(4); // Prior tool calls do not consume the new turn's budget.
    expect(bodies[2].messages.slice(0,4)).toEqual(bodies[1].messages);
    expect(bodies[2].messages[4]).toEqual({role:'assistant',content:'设计正在处理。'});
    expect(tools.executePlatformTool).toHaveBeenCalledTimes(2);
    const raw=getDb().prepare("SELECT content FROM platform_ai_messages WHERE role='user' ORDER BY rowid").all();
    expect(raw).toEqual([{content:'查看进度'},{content:'再看一下'}]);
  });
  it('replays task-end feedback through the channel tool for evidenced gaps and ordinary follow-ups', async () => {
    await app.register(agentDocsRoutes, { prefix: '/api' });
    await app.ready();
    const scenarios = [
      { id: 'regressed', task: '外层滚动条反复被指出，已修复并补回归。', impact: '用户多次提醒并要求返工。',
        evidence: '12/17 提交 2cfe6fa6，三个入口实测外层溢出均为 0 px。' },
      { id: 'tool-gap', task: '首次发现发布工具对双附件只返回一个链接。', impact: '接入指南已生成但用户无法从回执打开。',
        evidence: '隔离回放确认两个文件都存在，而工具回执只含报告链接。' },
      { id: 'resubmitted', task: '原任务要求报告和接入指南。首轮只给报告链接。用户问「接入指南呢？」后补齐并核对两份链接。' },
      { id: 'routine', task: '按约定实现了初版，验证通过后根据新需求正常迭代。' },
    ];
    let current = scenarios[0];
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, options: RequestInit) => {
      const body = JSON.parse(String(options.body));
      expect(body.messages[0].content).toMatch(/任务结束前主动反思[\s\S]*先在本任务内补齐并复核[\s\S]*一次追问只算一次[\s\S]*同类反复遗漏且有实际影响/);
      expect(body.tools).toEqual(expect.arrayContaining([expect.objectContaining({
        function: expect.objectContaining({ name: 'feedback' }),
      })]));
      if (body.messages.at(-1).role === 'tool') {
        const receipt = JSON.parse(body.messages.at(-1).content);
        expect(receipt.record.id).toBeTruthy();
        return reply({ content: '已完成。' });
      }
      if (!current.evidence) return reply({ content: '按约定完成并通过验证。' });
      return reply({ content: null, tool_calls: [{
        id: current.id, type: 'function', function: { name: 'feedback', arguments: JSON.stringify({
          action: 'record', happened: current.task, impact: current.impact, evidence: current.evidence,
        }) },
      }] });
    }));
    const savedIds = getDb().prepare("SELECT id FROM platform_ai_operations WHERE tool_name='feedback' AND status='done'");
    for (const scenario of scenarios) {
      current = scenario;
      const turn = inbound(scenario.task, scenario.id);
      worker.tick();
      await worker.drain();
      expect(getDb().prepare('SELECT status FROM platform_ai_messages WHERE id=?').get(turn.message_id))
        .toEqual({ status: 'done' });
      const callsForTurn = getDb().prepare(
        "SELECT id FROM platform_ai_operations WHERE message_id=? AND tool_name='feedback'",
      ).all(turn.message_id);
      expect(callsForTurn).toHaveLength(scenario.evidence ? 1 : 0);
    }
    expect(savedIds.all()).toHaveLength(2);
    expect(getDb().prepare('SELECT id FROM agent_feedback WHERE published=1').all()).toHaveLength(2);
  });
  it('checkpoints the runtime snapshot before inference and reuses it after a retry', async () => {
    const bodies: any[]=[];
    vi.stubGlobal('fetch',vi.fn(async (_url: unknown, options: any)=>{
      bodies.push(JSON.parse(options.body));
      return bodies.length===1 ? new Response('',{status:503}) : reply({content:'在。'});
    }));
    const received=inbound('在吗','retry'); worker.tick(); await worker.drain();
    expect(getDb().prepare('SELECT status FROM platform_ai_messages WHERE id=?').get(received.message_id)).toEqual({status:'queued'});
    getDb().prepare('UPDATE platform_ai_messages SET available_at=0 WHERE id=?').run(received.message_id);
    worker.tick(); await worker.drain();
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toEqual(bodies[0]);
  });
  it('never includes another group sender’s history in a model request', async () => {
    const other=createUser({username:'other',password:'password1',role:'admin'}).id;
    const bodies: any[]=[];
    vi.stubGlobal('fetch',vi.fn(async (_url: unknown, options: any)=>{
      bodies.push(JSON.parse(options.body)); return reply({content:'收到。'});
    }));
    const send=(id: string, content: string, messageId: string, chatId='shared-group') => receiveMessage({userId:id,externalUserId:id,chatId,messageId,content});
    const first=send(userId,'仅属于甲的历史标记','a1');
    const second=send(other,'仅属于乙的历史标记','b1');
    expect(first.conversation_id).not.toBe(second.conversation_id);
    worker.tick(); await worker.drain();
    send(userId,'甲继续','a2'); send(other,'乙继续','b2');
    worker.tick(); await worker.drain();
    const requestFor=(text: string)=>bodies.find(body=>body.messages.at(-1).content.includes(text));
    expect(JSON.stringify(requestFor('甲继续'))).toContain('仅属于甲的历史标记');
    expect(JSON.stringify(requestFor('甲继续'))).not.toContain('仅属于乙的历史标记');
    expect(JSON.stringify(requestFor('乙继续'))).toContain('仅属于乙的历史标记');
    expect(JSON.stringify(requestFor('乙继续'))).not.toContain('仅属于甲的历史标记');
    const separateChat=send(userId,'另外一个群','a3','other-group');
    expect(separateChat.conversation_id).not.toBe(first.conversation_id);
    expect(getConversation(separateChat.conversation_id)!.context).toBe('[]');
  });
});

describe('platform queue fault isolation', () => {
  it('processes incoming chat when scheduled observation reconciliation throws', async () => {
    vi.spyOn(scheduled,'reconcileScheduledObservations').mockImplementation(()=>{throw new Error('broken optional schema');});
    vi.stubGlobal('fetch',vi.fn(async()=>reply({content:'在。'})));
    const received=inbound('在吗','isolated');
    expect(()=>worker.tick()).not.toThrow(); await worker.drain();
    expect(getDb().prepare('SELECT status FROM platform_ai_messages WHERE id=?').get(received.message_id)).toEqual({status:'done'});
  });
  it('continues delivery after task observation lookup fails', async () => {
    vi.spyOn(scheduled,'reconcileScheduledObservations').mockImplementation(()=>{});
    const received=inbound('在吗','outbox');
    getDb().prepare("UPDATE platform_ai_messages SET status='done' WHERE id=?").run(received.message_id);
    getDb().prepare("INSERT INTO platform_ai_outbox(id,conversation_id,dedupe_key,content) VALUES ('o',?,'o','在。')").run(received.conversation_id);
    const deliver=vi.spyOn(worker,'deliver').mockResolvedValue();
    getDb().exec('DROP TABLE platform_ai_tasks');
    worker.tick(); await worker.drain(); // The observation lane cannot block outbox delivery.
    expect(deliver).toHaveBeenCalledTimes(1);
  });
});


it('keeps the latest referenced notices visible without forwarding stale candidates on later turns', () => {
  const noticed = (content: string) => ({
    role:'user' as const, content,
    wecom_notices:[{project:'project',tab:'tab',route_id:content,content,delivered_at:'2026-12-02'}],
  });
  const saved = completedConversation([noticed('old'),noticed('latest')],'reply');
  expect(saved.map(message => message.wecom_notices?.[0].content)).toEqual([undefined,'latest',undefined]);
  expect(conversationHistoryForModel(saved).every(message => !message.wecom_notices)).toBe(true);
  expect(completedConversation([...saved,{role:'user',content:'next'}],'done').every(message => !message.wecom_notices)).toBe(true);
});
