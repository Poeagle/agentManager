import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import Fastify from 'fastify';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { authHook, createUser } from '../src/auth.js';
import { closeDb, getDb, initDb } from '../src/db/index.js';
import { agentDocsRoutes } from '../src/routes/agent-docs.js';
import { agentDocsLaunch } from '../src/services/agent-docs.js';
import { sealArchive, archiveCipherOverhead, archiveCiphertext } from '../src/services/archive-encryption.js';
import { initializeArchiveEncryption } from '../src/services/archive-encryption-migration.js';
import { knowledgeMemoryContext, managedKnowledgeContext, managedPlatformPrefix, saveManagedKnowledgeContext, sessionAgentContext } from '../src/services/agents/session.js';
import type { AgentSession } from '../src/services/agents/types.js';
import * as dialogue from '../src/services/conversation-reader.js';
import { getKnowledge, warmSharedIndex, knowledgeSkillSummaries, knowledgeStartupCatalog, permanentlyDeleteMemory, searchTabKnowledge, writeKnowledge } from '../src/services/shared-knowledge.js';
import { previousTabConversations, captureTabConversationMemory, listTabConversationMemory, readTabConversationMemory } from '../src/services/tab-conversation-memory.js';
import { migrateTabStorage, tabStoragePath } from '../src/services/tab-storage.js';
import { createTestDatabase } from './helpers/database.js';

vi.mock('node:fs/promises', { spy: true });

const title = '保密标题 历史迁移验收';
const secret = 'confidential-memory-body-fixture';
const message = '历史敏感文本：海豚𠮷🐬';
const scope = { scope: 'project', projectId: 'project' } as const;
let database: ReturnType<typeof createTestDatabase>;
let keys: string;
let owner: string;
let keyPath: string;

beforeEach(() => {
  vi.stubEnv('AGENTMANAGER_ARCHIVE_KEY_FILE', '');
  database = createTestDatabase();
  keys = mkdtempSync(join(tmpdir(), 'octoally-archive-key-test-'));
  keyPath = join(keys, 'archive.key');
  writeFileSync(keyPath, randomBytes(32), { mode: 0o600 });
  owner = createUser({ username: 'archive-owner', password: 'isolated-password', role: 'admin' }).id;
  getDb().prepare("INSERT INTO projects(id,name,path,owner_id) VALUES ('project','Project',?,?)").run(join(database.dir, 'repo'), owner);
});

afterEach(() => {
  database.cleanup();
  rmSync(keys, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

function tab(agent: 'codex' | 'claude' = 'codex') {
  const id = agent + '-tab', nativeId = agent + '-native';
  getDb().prepare("INSERT INTO sessions(id,project_id,task,status,mode,cli_type,agent_id,native_session_id,created_by_user_id) VALUES(?,'project','Archive fixture','running','session',?,?,?,?)")
    .run(id, agent, agent, nativeId, owner);
  const session = getDb().prepare('SELECT * FROM sessions WHERE id=?').get(id) as AgentSession;
  return { id, nativeId, session, context: sessionAgentContext(session, { nativeId }) };
}

function source(texts: string[]) {
  return { available: true, generation: 'gen', reset: false, has_more: false, statistics: [], metadata: null, cache_drops: [],
    messages: texts.map((text, index) => ({ role: 'user' as const, id: 'event-' + index, text, timestamp: '2026-12-01T01:00:00.000Z' })) };
}

async function enableEncryption() {
  vi.stubEnv('AGENTMANAGER_ARCHIVE_KEY_FILE', keyPath);
  await initializeArchiveEncryption();
}

const change = { action: 'write', operation: 'write', kind: 'memory', item_id: 'fixture', base_revision: 0,
  request_id: 'fixture-write', title, description: 'isolated fixture', keywords: ['海豚'], content: secret, reason: 'fixture', startup: true } as const;

it('migrates existing records, verifies ciphertext and preserves reads after restart', async () => {
  const codex = tab();
  const claude = tab('claude');
  vi.spyOn(dialogue, 'readConversation').mockResolvedValue(source([message, 'later']));
  expect(await captureTabConversationMemory(codex.context)).toBe('saved');
  expect(await captureTabConversationMemory(claude.context)).toBe('saved');
  const archive = tabStoragePath(codex.id);
  const folder = join(database.dir, 'knowledge', 'projects', 'project');
  const memory = join(folder, 'memory', 'fixture.md');
  await writeKnowledge(scope, { ...change, keywords: [...change.keywords] }, { user_id: owner });
  const prefix = await knowledgeMemoryContext('project');
  saveManagedKnowledgeContext({ ...claude.context, platformToolInstructions: prefix }, claude.nativeId);
  expect(readFileSync(memory, 'utf8')).toContain(secret);
  expect(readFileSync(join(archive, 'conversation.md'), 'utf8')).toContain(message);

  await enableEncryption();
  expect(existsSync(join(archive, 'conversation.md'))).toBe(false);
  for (const file of [memory, join(folder, 'index.json'), join(archive, 'conversation.enc'), join(archive, 'index.json')]) {
    const data = readFileSync(file);
    expect(archiveCiphertext(data)).toBe(true);
    for (const text of [title, secret, message]) expect(data.includes(Buffer.from(text))).toBe(false);
  }
  for (const file of [database.path, database.path + '-wal'].filter(existsSync)) {
    expect(readFileSync(file).includes(Buffer.from(title))).toBe(false);
  }

  closeDb();
  await initDb();
  await initializeArchiveEncryption();
  expect(managedPlatformPrefix(claude.id, claude.nativeId, 'latest')).toBe(prefix);
  expect(managedKnowledgeContext(claude.id, claude.nativeId)?.text).toContain(title);
  expect((await knowledgeStartupCatalog('project')).titlesByScope.project).toEqual([title]);
  expect((await searchTabKnowledge('project', { q: '海豚', limit: 5 })).items).toMatchObject([{ title }]);
  expect((await getKnowledge(scope, 'memory', 'fixture'))?.content).toBe(secret + '\n');
  expect((await listTabConversationMemory(codex.id, { q: '海豚𠮷', limit: 10 }))?.messages).toMatchObject([{ text: message }]);
  expect((await listTabConversationMemory(claude.id, { regex: '海豚.+🐬', limit: 10 }))?.messages).toMatchObject([{ text: message }]);

  await writeKnowledge(scope, { ...change, keywords: ['新关键词'], base_revision: 1, request_id: 'amend', title: '更新后的标题' }, { user_id: owner });
  expect((await knowledgeStartupCatalog('project')).titlesByScope.project).toEqual(['更新后的标题']);
  expect((await searchTabKnowledge('project', { q: '新关键词', limit: 5 })).items).toHaveLength(1);
  const removal = { item_id: 'fixture', base_revision: 2, request_id: 'remove-fixture', reason: 'Explicit test deletion' };
  expect(await permanentlyDeleteMemory(scope, removal, owner)).toEqual({ id: 'fixture', deleted: true });
  expect(existsSync(memory)).toBe(false);
  expect(archiveCiphertext(readFileSync(join(folder, 'index.json')))).toBe(true);
  expect((await knowledgeStartupCatalog('project')).titlesByScope.project).toEqual([]);
  expect((await searchTabKnowledge('project', { q: '新关键词', limit: 5 })).items).toEqual([]);
  expect((await listTabConversationMemory(codex.id, { q: '海豚𠮷', limit: 10 }))?.messages).toMatchObject([{ text: message }]);
  vi.stubEnv('AGENTMANAGER_ARCHIVE_KEY_FILE', '');
  await expect(initializeArchiveEncryption()).rejects.toThrow('须提供密钥');
  const wrong = join(keys, 'wrong.key');
  writeFileSync(wrong, randomBytes(32), { mode: 0o600 });
  vi.stubEnv('AGENTMANAGER_ARCHIVE_KEY_FILE', wrong);
  await expect(initializeArchiveEncryption()).rejects.toThrow('校验失败');
});

it.each(['codex', 'claude'] as const)('keeps %s history authorized, append-only and paged across encrypted blocks', async agent => {
  await enableEncryption();
  const { id, session, context } = tab(agent);
  const long = '中𠮷A'.repeat(13000) + 'find-at-the-end';
  const reader = vi.spyOn(dialogue, 'readConversation').mockResolvedValue(source([message, long]));
  expect(await captureTabConversationMemory(context)).toBe('saved');
  const path = join(tabStoragePath(id), 'conversation.enc');
  const initialBytes = readFileSync(path);
  const first = await listTabConversationMemory(id, { limit: 2 });
  expect(first?.messages[1].text).toBe(long.slice(0, 600));
  const longId = first!.messages[1].id;
  expect(await readTabConversationMemory(id, longId, 24000)).toMatchObject({ text: long.slice(24000, 30000), next_offset: 30000 });
  expect((await listTabConversationMemory(id, { q: 'find-at-the-end', limit: 5 }))?.messages[0].id).toBe(longId);
  expect((await listTabConversationMemory(id, { regex: 'find-at-the-end$', limit: 5 }))?.messages[0].id).toBe(longId);
  expect(await listTabConversationMemory(id, { before: longId, limit: 1 })).toMatchObject({ messages: [{ text: message }] });

  reader.mockResolvedValue(source([message, long, 'new-entry']));
  expect(await captureTabConversationMemory(context)).toBe('saved');
  const appended = readFileSync(path);
  expect(appended.subarray(0, initialBytes.length)).toEqual(initialBytes);
  expect(appended.length - initialBytes.length).toBeLessThan(128);
  expect(readdirSync(dirname(path)).some(file => file.endsWith('.capture'))).toBe(false);

  const app = Fastify();
  app.addHook('onRequest', authHook);
  await app.register(agentDocsRoutes, { prefix: '/api' });
  try {
    const token = agentDocsLaunch(session)!.environment.AGENT_MANAGER_COLLABORATION_SESSION;
    const auth = { authorization: 'Bearer ' + token };
    const url = '/api/agent-docs/memory';
    expect((await app.inject({ url })).statusCode).toBe(401);
    expect((await app.inject({ url: url + '?q=海豚', headers: auth })).json()).toMatchObject({ messages: [{ text: message }] });
  } finally { await app.close(); }

  const tampered = Buffer.from(appended);
  tampered[40] ^= 1;
  writeFileSync(path, tampered);
  await expect(readTabConversationMemory(id, first!.messages[0].id, 0)).rejects.toThrow('密文校验失败');

  const earlyChunk = Buffer.from(appended);
  earlyChunk[Buffer.byteLength(message) + 2 * archiveCipherOverhead] ^= 1;
  writeFileSync(path, earlyChunk);
  await expect(readTabConversationMemory(id, longId, 0)).rejects.toThrow('密文校验失败');
  expect(await readTabConversationMemory(id, longId, 24000)).toMatchObject({ text: long.slice(24000, 30000) });
});

it('copies encrypted archives to a configured agent root and authenticates metadata', async () => {
  await enableEncryption();
  const { id, context } = tab();
  vi.spyOn(dialogue, 'readConversation').mockResolvedValue(source([message]));
  await captureTabConversationMemory(context);
  const previous = tabStoragePath(id);
  vi.stubEnv('AGENTMANAGER_TAB_STORAGE_DIR', join(keys, 'tabs'));
  expect(await migrateTabStorage()).toMatchObject({ archives: 1, failed: 0 });
  expect(readFileSync(join(tabStoragePath(id), 'conversation.enc'))).toEqual(readFileSync(join(previous, 'conversation.enc')));
  const index = join(tabStoragePath(id), 'index.json');
  const original = readFileSync(index);
  const fingerprint = statSync(index);
  const { open } = await vi.importActual<typeof fs>('node:fs/promises');
  // Same-size in-place writes can share an inode and both filesystem timestamps.
  vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
    const file = await open(...args);
    if (args[0] === index) vi.spyOn(file, 'stat').mockResolvedValue(fingerprint);
    return file;
  });

  expect((await listTabConversationMemory(id, { limit: 1 }))?.messages[0].text).toBe(message);
  const tampered = Buffer.from(original);
  tampered[tampered.length - 1] ^= 1;
  writeFileSync(index, tampered);
  await expect(listTabConversationMemory(id, { limit: 1 })).rejects.toThrow('密文校验失败');
  writeFileSync(index, original);
  expect((await listTabConversationMemory(id, { limit: 1 }))?.messages[0].text).toBe(message);
  expect((await listTabConversationMemory(id, { limit: 1 }))?.messages[0].text).toBe(message);
});


it('keeps adjacent archive pages stable and invalidates cursors when the encrypted index changes', async()=>{
  const agent=tab();
  await enableEncryption();
  const path=tabStoragePath(agent.id);
  await fs.mkdir(path,{recursive:true});
  const identity=(kind:string,id='')=>JSON.stringify(['tab-archive',agent.id,kind,id,0]);
  const data:Buffer[]=[];
  const entries=Array.from({length:1000},(_,i)=>{
    const id='1-'+i;
    const bytes=Buffer.from('message '+i);
    const start=i*(archiveCipherOverhead+16);
    data.push(sealArchive(Buffer.from(bytes.toString().padEnd(16)),identity('body',id)));
    return {id,start,bytes:16,kind:'user',timestamp:null};
  });
  writeFileSync(join(path,'conversation.enc'),Buffer.concat(data));
  const publish=()=>writeFileSync(join(path,'index.json'),sealArchive(Buffer.from(JSON.stringify({
    encrypted:true,bytes:entries.length*16,entries,sources:[{number:1,key:'older',generation:'g',head:null}]
  })),identity('index')));
  publish();
  const read=(before?:string)=>previousTabConversations(agent.context,before);
  const first=await read();
  expect(first?.rows).toHaveLength(40);
  expect(first?.before).toBe('1-961');
  const deep=await read('1-80');
  expect(deep?.rows[0]).toMatchObject({id:'1-40',text:'message 40      '});
  expect(await read('1-80')).toEqual(deep);
  expect((await read(deep!.before!))?.rows[0].id).toBe('1-0');
  entries.pop();
  publish();
  expect(await read('1-999')).toBeNull();
  expect((await read())?.before).toBe('1-960');
});

it.each(['claude','codex'] as const)('searches %s public text with human cross-agent windows and strictly local agent reads', async agent=>{
  await enableEncryption();
  const target=tab(agent),caller=tab(agent==='claude'?'codex':'claude');
  // Exercise both same-owner pairs within a project and across projects.
  if(agent==='codex'){
    getDb().prepare("INSERT INTO projects(id,name,path,owner_id) VALUES ('second','Second',?,?)").run(join(database.dir,'second'),owner);
    getDb().prepare("UPDATE sessions SET project_id='second' WHERE id=?").run(caller.id);
    caller.session.project_id='second';
  }
  const reader=vi.spyOn(dialogue,'readConversation').mockResolvedValue(source(['已有结论','闲聊名称显示在活跃列表','后续确认']));
  await captureTabConversationMemory(target.context);
  getDb().prepare("UPDATE sessions SET native_session_id='next-native' WHERE id=?").run(target.id);
  reader.mockResolvedValue(source(['后续讨论','当日新记录']));
  const {registerHistorySearch}=await import('../src/routes/history-search.js');
  const {createSession,sessionCookieName}=await import('../src/auth.js');
  const app=Fastify();
  app.addHook('onRequest',authHook);
  await app.register(agentDocsRoutes,{prefix:'/api'});
  await app.register(async a=>registerHistorySearch(a,(_id,_native,messages)=>messages),{prefix:'/api'});
  const auth={cookie:sessionCookieName()+'='+createSession(owner)};
  const other=createUser({username:'outsider',password:'isolated-test-only',role:'admin'}).id;
  const peer={cookie:sessionCookieName()+'='+createSession(other)};
  const route='/api/sessions/'+target.id+'/conversation/search';
  const query='from:me "闲聊" 活跃';
  const post=(payload:object,headers=auth)=>app.inject({method:'POST',url:route,headers,payload});
  const credential=(source:typeof caller)=>({authorization:'Bearer '+agentDocsLaunch(source.session)!.environment.AGENT_MANAGER_COLLABORATION_SESSION});
  const history=(suffix='',params={})=>app.inject({url:'/api/agent-docs/memory'+suffix,query:params,headers:credential(caller)});
  try {
    const first=await post({query});
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({rows:[],next:{archive:true}});
    const cursor=first.json().next;
    const result=(await post({query,cursor})).json();
    expect(result).toMatchObject({rows:[{text:'闲聊名称显示在活跃列表',kind:'user'}],next:null});
    const around=result.rows[0].id;
    expect((await post({around,native:'next-native'})).json().rows.map((r:any)=>r.text)).toEqual(['已有结论','闲聊名称显示在活跃列表','后续确认']);
    expect((await post({around,native:'stale'})).statusCode).toBe(409);
    expect((await post({around,native:'next-native'},peer)).statusCode).not.toBe(200);
    expect((await post({query,cursor},peer)).statusCode).not.toBe(200);
    expect((await post({query,cursor:{...cursor,native:'stale'}})).statusCode).toBe(409);
    expect((await post({query:' '})).statusCode).toBe(400);
    const message=around.slice(8);
    const selector={target_tab_id:target.id};
    // Even a browser owner cannot delegate this search to another agent.
    expect((await app.inject({method:'POST',url:'/api/sessions/'+caller.id+'/conversation/history-access',
      headers:auth,payload:{...selector,action:'grant'}})).statusCode).toBe(404);
    expect((await history('',{...selector,mode:'fulltext',q:query})).statusCode).toBe(400);
    expect((await history('/'+message,selector)).statusCode).toBe(400);
    expect((await history('',{mode:'fulltext',q:query})).json()).toMatchObject({messages:[]});
    expect((await history('/'+message)).statusCode).toBe(404);
    const self=getDb().prepare('SELECT * FROM sessions WHERE id=?').get(target.id) as AgentSession;
    const headers=credential({...target,session:self});
    const own=await app.inject({url:'/api/agent-docs/memory',headers,query:{mode:'fulltext',q:query}});
    expect(own.json()).toMatchObject({messages:[{id:message,text:'闲聊名称显示在活跃列表'}]});
    expect((await app.inject({url:'/api/agent-docs/memory/'+message,headers})).json().text).toBe('闲聊名称显示在活跃列表');
  }finally{await app.close();}
});

it('shares startup index reads until a write queues a new revision', async () => {
  await enableEncryption();
  await writeKnowledge(scope, change, { user_id: owner });
  await warmSharedIndex(scope);
  vi.mocked(fs.open).mockClear();
  const read = () => knowledgeStartupCatalog('project');
  const batch = await Promise.all(Array.from({ length: 50 }, read));
  expect(batch.every(snapshot => snapshot.titlesByScope.project?.[0] === title)).toBe(true);
  const path = join(database.dir, 'knowledge', 'projects', 'project', 'index.json');
  expect(vi.mocked(fs.open).mock.calls.filter(([file]) => file === path)).toHaveLength(1);
  const before = read();
  const update = writeKnowledge(scope, { ...change, base_revision: 1, request_id: 'new-title', title: '新版标题' }, { user_id: owner });
  const [after, skills] = await Promise.all([read(), knowledgeSkillSummaries('project',undefined,undefined,{project:8,platform:4})]);
  await update;
  expect((await before).titlesByScope.project).toEqual([title]);
  expect(after.titlesByScope.project).toEqual(['新版标题']);
  expect(skills).toEqual([]);
});

it('refreshes precomputed startup order when usage changes without editing the index', async () => {
  await enableEncryption();
  await writeKnowledge(scope, change, { user_id: owner });
  await writeKnowledge(scope, { ...change, title: '更多标题', item_id: 'second', request_id: 'second-write' }, { user_id: owner });
  await warmSharedIndex(scope);
  const before = (await knowledgeStartupCatalog('project')).titlesByScope.project!;
  expect(before).toHaveLength(2);
  const { recordKnowledgeRead } = await import('../src/services/knowledge-usage.js');
  recordKnowledgeRead(scope, 'memory', before[1] === title ? 'fixture' : 'second');
  expect((await knowledgeStartupCatalog('project')).titlesByScope.project).toEqual([before[1], before[0]]);
});

it('resolves a unique title without opening unrelated memory bodies and still searches older bodies', async () => {
  await enableEncryption();
  for (let i = 0; i < 52; i++)
    await writeKnowledge(
      scope,
      {
        ...change,
        item_id: 'entry-' + i,
        request_id: 'r-' + i,
        title: '条目 ' + i,
        content: i === 0 ? 'older-needle' : 'other text',
      },
      { user_id: owner },
    );
  vi.mocked(fs.open).mockClear();
  const result = await searchTabKnowledge('project', {
    scope: 'project',
    kind: 'memory',
    q: '条目 51',
    limit: 5,
    read_match: true,
  });
  expect(result.items[0].id).toBe('entry-51');
  expect(vi.mocked(fs.open).mock.calls.filter(([path]) => String(path).endsWith('.md'))).toHaveLength(0);
  expect(
    (await searchTabKnowledge('project', { scope: 'project', kind: 'memory', q: 'older-needle', limit: 3 })).items.map(
      (x) => x.id,
    ),
  ).toEqual(['entry-0']);
});

it('serves committed revisions, rejects concurrent stale writers, then drains before purge', async () => {
  await enableEncryption();
  const { startKnowledgeJournal, stopKnowledgeJournal } = await import('../src/services/shared-knowledge.js');
  const actor = { user_id: owner };
  const edit = { ...change, base_revision: 1, request_id: 'next', content: 'Updated value' };
  await startKnowledgeJournal();
  try {
    const first = await writeKnowledge(scope, change, actor);
    expect(first).toMatchObject({ revision: 1, persistence: 'queued' });
    expect(await writeKnowledge(scope, change, actor)).toEqual(first);
    expect(getDb().prepare('SELECT count(*) FROM knowledge_writeback').pluck().get()).toBe(1);
    const outcomes = await Promise.allSettled([
      writeKnowledge(scope, edit, actor),
      writeKnowledge(scope, { ...edit, request_id: 'stale' }, actor),
    ]);
    expect(outcomes).toMatchObject([
      { status: 'fulfilled', value: { revision: 2 } },
      { status: 'rejected', reason: { statusCode: 409 } },
    ]);
    expect((await getKnowledge(scope, 'memory', change.item_id))?.content).toBe('Updated value\n');
    const find = (q: string) => searchTabKnowledge('project', { kind: 'memory', q, limit: 5 });
    expect((await find(secret)).items).toHaveLength(0);
    expect((await find('Updated value')).items).toHaveLength(1);
    await writeKnowledge(scope, { ...change, kind: 'skill', request_id: 'skill' }, actor);
    await permanentlyDeleteMemory(
      scope,
      { item_id: change.item_id, base_revision: 2, reason: 'test', request_id: 'remove-test' },
      owner,
    );
  } finally {
    await stopKnowledgeJournal();
  }
  await startKnowledgeJournal();
  try {
    expect(await getKnowledge(scope, 'memory', change.item_id)).toBeNull();
    expect((await getKnowledge(scope, 'skill', change.item_id))?.content).toContain(secret);
  } finally {
    await stopKnowledgeJournal();
  }
}, 20000);

it('replays encrypted WAL deltas after abrupt termination, including missing body files', async () => {
  await enableEncryption();
  const { spawnSync } = await import('node:child_process');
  const { pathToFileURL } = await import('node:url');
  const entry = pathToFileURL(join(process.cwd(), 'src/services/shared-knowledge.ts')).href;
  const actor = { user_id: owner };
  const src = `
    import {startKnowledgeJournal,writeKnowledge} from ${JSON.stringify(entry)};
    const {openWorkerDatabase}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), 'src/db/index.ts')).href)});
    openWorkerDatabase(process.env.AGENTMANAGER_DB_PATH,false);
    await startKnowledgeJournal();
    await writeKnowledge(${JSON.stringify(scope)},${JSON.stringify(change)},${JSON.stringify(actor)});
    process.kill(process.pid,'SIGKILL');
  `;
  const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', src], {
    env: { ...process.env, AGENTMANAGER_DB_PATH: database.path, AGENTMANAGER_ARCHIVE_KEY_FILE: keyPath },
    timeout: 15000,
    encoding: 'utf8',
  });
  expect(result.signal, result.stderr).toBe('SIGKILL');
  const pending = getDb().prepare('SELECT payload FROM knowledge_writeback').pluck().all() as Buffer[];
  expect(pending).toHaveLength(1);
  expect(archiveCiphertext(pending[0])).toBe(true);
  expect(pending[0].includes(Buffer.from(secret))).toBe(false);
  const folder = join(database.dir, 'knowledge', 'projects', 'project');
  rmSync(folder, { recursive: true, force: true });
  const { startKnowledgeJournal, stopKnowledgeJournal } = await import('../src/services/shared-knowledge.js');
  await startKnowledgeJournal();
  try {
    expect((await getKnowledge(scope, 'memory', 'fixture'))?.content).toBe(secret + '\n');
    expect((await writeKnowledge(scope, change, actor)).revision).toBe(1);
  } finally {
    await stopKnowledgeJournal();
  }
  expect(archiveCiphertext(readFileSync(join(folder, 'index.json')))).toBe(true);
  expect(getDb().prepare('SELECT count(*) FROM knowledge_writeback').pluck().get()).toBe(0);
  getDb().prepare('INSERT INTO knowledge_writeback(id,payload) VALUES(?,?)').run('bad', pending[0]);
  await expect(startKnowledgeJournal()).rejects.toThrow();
}, 25000);

it('keeps queued skill files readable and retries failed publication without dropping accepted edits', async () => {
  await enableEncryption();
  const { startKnowledgeJournal, stopKnowledgeJournal } = await import('../src/services/shared-knowledge.js');
  const { readSharedSkillPackage } = await import('../src/services/platform-skills.js');
  const { mkdirSync } = await import('node:fs');
  const dir = join(database.dir, 'knowledge', 'projects', 'project');
  const blocked = join(dir, 'skills');
  mkdirSync(dir, { recursive: true });
  const actor = { user_id: owner };
  const skill = { ...change, kind: 'skill' as const };
  await startKnowledgeJournal();
  try {
    const saved = await writeKnowledge(scope, skill, actor);
    const file = (await getKnowledge(scope, 'skill', 'fixture', { includeBodyPath: true }))!.body_path!;
    expect(await readSharedSkillPackage(file, title, {})).toMatchObject({ files: ['SKILL.md'] });
    expect(await readSharedSkillPackage(file, title, { file: 'SKILL.md' })).toMatchObject({
      content: expect.stringContaining(secret),
    });
    expect(await readSharedSkillPackage(file, title, { file: 'SKILL.md', download: true })).toEqual(expect.any(Buffer));
    expect(saved.persistence).toBe('queued');
    rmSync(blocked, { recursive: true, force: true });
    writeFileSync(blocked, 'obstruction');
    await vi.waitFor(
      async () => {
        expect((await getKnowledge(scope, 'skill', 'fixture'))?.item).toMatchObject({ persistence: 'retrying' });
      },
      { timeout: 4000 },
    );
    expect(getDb().prepare('SELECT count(*) FROM knowledge_writeback').pluck().get()).toBe(1);
    rmSync(blocked);
    await writeKnowledge(scope, { ...skill, request_id: 'edit', base_revision: 1, content: 'newer' }, actor);
  } finally {
    await stopKnowledgeJournal();
  }
  expect(readFileSync(join(dir, 'skills', 'fixture', 'SKILL.md'), 'utf8')).toContain('newer');
  expect(getDb().prepare('SELECT count(*) FROM knowledge_writeback').pluck().get()).toBe(0);
});

it('keeps cursors stable and finds partial, quoted, case-folded and Unicode hits using archived filters', async () => {
  await enableEncryption();
  const { context, id } = tab();
  vi.spyOn(dialogue, 'readConversation').mockResolvedValue(
    source(['a🐬', 'ＡＰＩ 闲来聊', 'unrelated', 'a🐬', 'ＡＰＩ 闲聊']),
  );
  await captureTabConversationMemory(context);
  const first = await listTabConversationMemory(id, { q: 'A🐬', limit: 1 });
  const second = await listTabConversationMemory(id, { q: 'A🐬', limit: 1, before: first!.next_before! });
  expect(first?.messages.map((m) => m.entry_number)).toEqual([4]);
  expect(second?.messages.map((m) => m.entry_number)).toEqual([1]);
  expect(
    (await listTabConversationMemory(id, { q: 'api 闲聊', mode: 'fulltext', limit: 5 }))?.messages.map(
      (m) => m.entry_number,
    ),
  ).toEqual([2, 5]);
  expect(
    (await listTabConversationMemory(id, { q: '"闲聊"', mode: 'fulltext', limit: 5 }))?.messages.map(
      (m) => m.entry_number,
    ),
  ).toEqual([5]);
});

it('never lets an older in-flight write erase a newer visible revision or its receipt', async () => {
  await enableEncryption();
  const { startKnowledgeJournal, stopKnowledgeJournal } = await import('../src/services/shared-knowledge.js');
  const actor = { user_id: owner };
  const original = fs.rename;
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const realRename = (await vi.importActual<typeof fs>('node:fs/promises')).rename;
  vi.mocked(original).mockImplementationOnce(async (a, b) => {
    entered.resolve();
    await gate.promise;
    return realRename(a, b);
  });
  await startKnowledgeJournal();
  try {
    await writeKnowledge(scope, change, actor);
    await entered.promise;
    await writeKnowledge(
      scope,
      { ...change, base_revision: 1, request_id: 'concurrent', content: 'newer visible' },
      actor,
    );
    const now = await getKnowledge(scope, 'memory', 'fixture');
    expect(now?.content).toBe('newer visible\n');
    expect(now?.item).toMatchObject({ revision: 2, persistence: 'queued' });
    expect(getDb().prepare('SELECT count(*) FROM knowledge_writeback').pluck().get()).toBe(2);
  } finally {
    gate.resolve();
    await stopKnowledgeJournal();
  }
  expect((await getKnowledge(scope, 'memory', 'fixture'))?.content).toBe('newer visible\n');
  expect(getDb().prepare('SELECT count(*) FROM knowledge_writeback').pluck().get()).toBe(0);
});

it('reaches an old multi-term hit beyond two empty archive batches by default and preserves literal mode', async () => {
  await enableEncryption();
  const { context, id } = tab();
  const text = '200K做压缩时，原来那段上下文能命中缓存吗';
  vi.spyOn(dialogue, 'readConversation').mockResolvedValue(source([text, ...Array(260).fill('无关内容')]));
  await captureTabConversationMemory(context);
  const query = { q: '200K做压缩 缓存', limit: 3 };
  expect(await listTabConversationMemory(id, { q: '200K做压缩', limit: 3 })).toMatchObject({
    messages: [{ text }],
    next_before: null,
  });
  expect(await listTabConversationMemory(id, query)).toMatchObject({ messages: [{ text }], next_before: null });
  expect(await listTabConversationMemory(id, { ...query, mode: 'literal' })).toMatchObject({
    messages: [],
    next_before: null,
  });
});

it('searches a prewarmed encrypted archive without reopening message bodies and detects in-place changes', async () => {
  await enableEncryption();
  const { warmTabHistory } = await import('../src/services/tab-conversation-memory.js');
  const target = tab();
  const texts = Array.from({ length: 960 }, (_, i) => `对话${i} 用户测试文档，这是隔离数据。`.repeat(6));
  texts[0] = '某一笔准确命中的费用 报表';
  const page = source(texts);
  const conversations = {
    ...page,
    messages: page.messages.map((row, i) => i % 2 ? { ...row, role: 'assistant' as const, phase: 'final' as const } : row),
  };
  const reader = vi.spyOn(dialogue, 'readConversation').mockResolvedValue(conversations);
  await captureTabConversationMemory(target.context);
  getDb().prepare("UPDATE sessions SET native_session_id='next' WHERE id=?").run(target.id);
  reader.mockResolvedValue(source(['最近一条提问']));
  const session = getDb().prepare('SELECT * FROM sessions WHERE id=?').get(target.id) as AgentSession;
  const headers = {
    authorization: 'Bearer ' + agentDocsLaunch(session)!.environment.AGENT_MANAGER_COLLABORATION_SESSION,
  };
  const app = Fastify();
  app.addHook('onRequest', authHook);
  await app.register(agentDocsRoutes, { prefix: '/api' });
  const q = '准确命中 费用';
  const run = async () => app.inject({ url: '/api/agent-docs/memory/find', query: { q }, headers });
  const bench = process.env.BENCH_AGENT_HISTORY === '1';
  const locator = await import('../src/services/prompt-context.js');
  const nativeFile = join(database.dir, 'native.fixture');
  writeFileSync(nativeFile, 'one message');
  vi.spyOn(locator, 'nativeConversationFile').mockResolvedValue({ path: nativeFile, kind: 'codex' });
  reader.mockClear();
  try {
    const origin = bench ? await app.listen({ host: '127.0.0.1', port: 0 }) : '';
    const tcp = async (action: 'find' | 'global', category = 'dialogue') => {
      const response = await fetch(origin + '/api/agent-docs/mcp', {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'platform_api',
            arguments: { action: 'invoke_tool', tool: 'history', arguments: { action, category, query: q } },
          },
        }),
      });
      const data = ((await response.json()) as any).result.structuredContent;
      expect(data.complete).toBe(true);
      expect(data.results).toHaveLength(action === 'find' ? 1 : 7);
      expect(data.results[0].text).toBe(texts[0]);
      expect(data.results[0].turn.answer.text).toBe(texts[1]);
    };
    if (bench) {
      const start = performance.now();
      await tcp('find');
      console.info('first TCP request ms', performance.now() - start);
    }
    const start = performance.now();
    await warmTabHistory(target.id);
    if (bench) console.info('remaining warm ms', performance.now() - start);
    const opened = vi.spyOn(fs, 'open');
    opened.mockClear();
    const result = await run();
    expect(result.json()).toMatchObject({ complete: true, results: [{ text: texts[0],turn:{answer:{text:texts[1]}} }] });
    expect(opened.mock.calls.filter(([name]) => String(name).endsWith('conversation.enc'))).toHaveLength(0);
    expect((await run()).json().results).toHaveLength(1);
    expect(reader).toHaveBeenCalledTimes(1);
    if (bench) {
      const measure = async (name: string, call: () => Promise<unknown>) => {
        const times = [];
        for (let i = -5; i < 100; i++) {
          const start = performance.now();
          await call();
          if (i >= 0) times.push(performance.now() - start);
        }
        times.sort((a, b) => a - b);
        console.info(name, { p50: times[49], p95: times[94], max: times[99] });
      };
      await measure('archive', () => listTabConversationMemory(target.id, { q, limit: 3 }));
      await measure('find', run);
      await measure('local TCP', () => tcp('find'));
      for (let i = 0; i < 6; i++) {
        const id = `peer-${i}`;
        getDb()
          .prepare(
            "INSERT INTO sessions(id,project_id,task,status,mode,cli_type,agent_id,native_session_id,created_by_user_id) VALUES(?,'project','fixture','running','session','codex','codex',?,?)",
          )
          .run(id, id, owner);
        const peer = getDb().prepare('SELECT * FROM sessions WHERE id=?').get(id) as AgentSession;
        reader.mockResolvedValueOnce(conversations);
        await captureTabConversationMemory(sessionAgentContext(peer));
        getDb().prepare("UPDATE sessions SET native_session_id='next-'||id WHERE id=?").run(id);
        await warmTabHistory(id);
      }
      await measure('global TCP', () => tcp('global'));
      await measure('all TCP', () => tcp('global', 'all'));
    }
    writeFileSync(nativeFile, 'new');
    reader.mockResolvedValue(source(['原生追加内容']));
    expect(
      (await app.inject({ url: '/api/agent-docs/memory/find', query: { q: '原生追加内容' }, headers })).json().results,
    ).toHaveLength(1);
    const path = join(tabStoragePath(target.id), 'conversation.enc');
    const data = readFileSync(path);
    data[0] ^= 1;
    writeFileSync(path, data);
    const changed = await run();
    expect(changed.body).not.toContain(texts[0]);
    expect(changed.json().complete).toBe(false);
  } finally {
    await app.close();
  }
}, 15000);
