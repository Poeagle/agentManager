import Fastify, { type FastifyInstance } from 'fastify';
import { mkdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { authHook, createSession, createUser, setProjectToolAccess } from '../src/auth.js';
import { getDb } from '../src/db/index.js';
import { authRoutes } from '../src/routes/auth.js';
import { sessionRoutes } from '../src/routes/sessions.js';
import { tabShareRoutes } from '../src/routes/tab-share.js';
import { getAgent } from '../src/services/agents/index.js';
import * as guard from '../src/services/conversation-send-guard.js';
import * as reader from '../src/services/conversation-reader.js';
import * as queue from '../src/services/conversation-input-queue.js';
import { purgeExpiredTabShareLinks } from '../src/services/tab-share-links.js';
import { rememberConversationAttachments } from '../src/services/conversation-attachments.js';
import { tabFileDirectory } from '../src/services/tab-storage.js';
import { createTestDatabase } from './helpers/database.js';

let app: FastifyInstance;
let fixture: ReturnType<typeof createTestDatabase>;
let owner: ReturnType<typeof createUser>;
let member: ReturnType<typeof createUser>;
let cookie: string;
const path = '/api/sessions/tab/share-links';
const cursor = 'a'.repeat(32);
const getExpiry = () => Date.now() + 60_000;
const samplePng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jxioAAAAASUVORK5CYII=', 'base64');

function create(permission = 'read', expires_at = getExpiry(), tab = 'tab') {
  return app.inject({ method: 'POST', url: `/api/sessions/${tab}/share-links`, headers: { cookie },
    payload: { permission, expires_at } });
}

async function shared(permission = 'read') {
  const response = await create(permission);
  expect(response.statusCode).toBe(201);
  const { link } = response.json();
  expect(response.headers['cache-control']).toBe('private, no-store');
  expect(link.share_path).toMatch(/^\/share#asl_[a-zA-Z0-9_-]{43}$/);
  return { link, headers: { authorization: 'Bearer ' + link.share_path.split('#')[1] } };
}

function setProject(level: 'read' | 'write') {
  setProjectToolAccess({ projectId: 'project', userId: owner.id, accessLevel: level,
    canSession: true, canTerminal: true, sessionClients: ['codex', 'claude'], grantedBy: owner.id });
}

beforeEach(async () => {
  fixture = createTestDatabase();
  // A different project owner lets the tests withdraw the issuer's grant.
  owner = createUser({ username: 'share-creator', password: 'fixture-password' });
  member = createUser({ username: 'share-member', password: 'fixture-password' });
  cookie = 'agentmanager_session=' + createSession(owner.id);
  getDb().prepare("INSERT INTO projects(id,name,path,owner_id) VALUES('project','Shared project',?,?)")
    .run(fixture.dir, member.id);
  setProject('write');
  const insertTab = getDb().prepare(`INSERT INTO sessions(id,project_id,task,status,mode,cli_type,agent_id,native_session_id,created_by_user_id)
    VALUES(?,'project',?,'running','session','codex','codex',?,?)`);
  insertTab.run('tab', 'Shared task', 'bound-thread', owner.id);
  insertTab.run('private-tab', 'Different agent', 'other-thread', owner.id);
  app = Fastify();
  app.addHook('onRequest', authHook);
  await app.register(authRoutes, { prefix: '/api' });
  await app.register(sessionRoutes, { prefix: '/api' });
  await app.register(tabShareRoutes, { prefix: '/api' });
  await app.ready();
});

afterEach(async () => {
  await app.close();
  fixture.cleanup();
  vi.restoreAllMocks();
});

it.each(['codex', 'claude'])('restores and serves only shared %s conversation attachments', async agent => {
  getDb().prepare('UPDATE sessions SET agent_id=?,cli_type=? WHERE id=?').run(agent, agent, 'tab');
  const directory = tabFileDirectory('tab', 'attachments');
  mkdirSync(directory, { recursive: true });
  const image = join(directory, 'example.png');
  const file = join(directory, 'notes.txt');
  writeFileSync(image, samplePng);
  writeFileSync(file, 'shared notes');
  rememberConversationAttachments('tab', 'sent', '查看附件', [
    { kind: 'image', name: 'example.png', path: image, offset: 2 },
    { kind: 'file', name: 'notes.txt', path: file },
  ], agent === 'codex');
  const otherFolder = tabFileDirectory('private-tab', 'attachments');
  mkdirSync(otherFolder, { recursive: true });
  const otherFile = join(otherFolder, 'private.txt');
  writeFileSync(otherFile, 'private');
  vi.spyOn(reader, 'readConversation').mockResolvedValue({
    messages: [
      { id: cursor, role: 'user', text: '查看[Image #1]附件\n\n附件：\n- notes.txt: ' + file,
        client_id: 'sent', image_paths: [image], timestamp: null },
      { id: 'b'.repeat(32), role: 'user', text: '原生图片[Image #1]', image_paths: [image], timestamp: null },
      { id: 'c'.repeat(32), role: 'user', text: '另一个 agent', timestamp: null,
        attachments: [{ kind: 'file', name: 'private.txt', path: otherFile }] },
    ], statistics: [], has_more: false, reset: false, available: true, generation: null, metadata: null, cache_drops: [],
  });
  const { link, headers } = await shared();
  const response = await app.inject({ url: '/api/tab-share', headers });
  const [restored, native, unrelated] = response.json().messages;
  expect(restored.text).toBe('查看附件');
  expect(restored.attachments).toEqual([
    { kind: 'image', name: 'example.png', offset: 2, id: expect.any(String) },
    { kind: 'file', name: 'notes.txt', id: expect.any(String) },
  ]);
  expect(native).toMatchObject({text: '原生图片', attachments: [{ name: 'example.png', kind: 'image', offset: 4 }]});
  expect(unrelated.attachments).toBeUndefined();
  expect(response.body).not.toContain(directory);
  const getFile = (id: string, auth = headers) => app.inject({
    url: '/api/tab-share/attachment', headers: { ...auth, 'x-tab-share-attachment': id },
  });
  const picture = await getFile(restored.attachments[0].id);
  expect(picture.headers['content-type']).toBe('image/png');
  expect(picture.headers['cache-control']).toBe('private, no-store');
  expect(picture.rawPayload).toEqual(samplePng);
  expect((await getFile(restored.attachments[1].id)).body).toBe('shared notes');
  expect((await getFile(restored.attachments[1].id, (await shared()).headers)).statusCode).toBe(404);
  expect((await getFile(restored.attachments[1].id, { authorization: '' })).statusCode).toBe(404);
  expect((await getFile(file)).statusCode).toBe(404);
  unlinkSync(file);
  symlinkSync(otherFile, file);
  expect((await getFile(restored.attachments[1].id)).statusCode).toBe(404);
  await app.inject({ method: 'DELETE', url: path + '/' + link.id, headers: { cookie } });
  expect((await getFile(restored.attachments[0].id)).statusCode).toBe(404);
});

it('reads one paginated transcript with a detached credential and protects the native fields', async () => {
  const brief = [
    '以下是上一会话的记录节选，可能不完整，仅供当前需求参考：',
    '<agentmanager_brief_context>',
    JSON.stringify({ version: 1, turns: [{ input: 'previous session question' }], truncated: false, older_omitted: false, omitted_turns: 0 }),
    '</agentmanager_brief_context>',
    '',
    '当前需求：',
    'The current question',
  ].join('\n');
  const mocked = vi.spyOn(reader, 'readConversation').mockResolvedValue({
    messages: [
      { id: cursor, role: 'user', text: 'The question', timestamp: null, client_id: 'native-client' },
      { id: 'b'.repeat(32), role: 'assistant', text: 'The answer', timestamp: null, phase: 'final',
        content_blocks: [{ type: 'thinking', index: 0, text: 'private reasoning' }] },
      { id: 'c'.repeat(32), role: 'assistant', text: 'private provider diagnostics', timestamp: null, phase: 'error' },
      { id: 'd'.repeat(32), role: 'assistant', text: 'private compaction prompt', timestamp: null, presentation: 'compaction_summary' },
      { id: 'e'.repeat(32), role: 'user', text: '<octoally_tab_identity>\nprivate platform metadata\n</octoally_tab_identity>', timestamp: null },
      { id: 'f'.repeat(32), role: 'user', text: brief, timestamp: null },
    ], statistics: [], has_more: true, reset: false, available: true, generation: null, metadata: null, cache_drops: [],
  });
  const { link, headers } = await shared();
  const response = await app.inject({ url: '/api/tab-share', headers });
  expect(response.statusCode).toBe(200);
  expect(response.headers['cache-control']).toBe('private, no-store');
  expect(response.json()).toMatchObject({
    tab_name: 'Shared task', project_name: 'Shared project', permission: 'read', can_ask: false, next_before: cursor, theme: 'midnight',
  });
  expect(response.json().messages).toEqual([
    { id: cursor, role: 'user', text: 'The question', timestamp: null },
    { id: 'b'.repeat(32), role: 'assistant', text: 'The answer', timestamp: null, phase: 'final' },
    { id: 'f'.repeat(32), role: 'user', text: 'The current question', timestamp: null },
  ]);
  expect(response.body).not.toContain('bound-thread');
  expect(mocked).toHaveBeenCalledWith(expect.objectContaining({ id: 'tab' }), expect.objectContaining({ plainText: true }));
  const { binding } = response.json();
  expect((await app.inject({ url: `/api/tab-share?before=${cursor}&binding=${binding}`, headers })).statusCode).toBe(200);
  expect(mocked).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'tab' }), expect.objectContaining({ before: cursor }));
  expect((await app.inject({ method: 'POST', url: '/api/tab-share/input', headers,
    payload: { input: 'Cannot send', binding } })).statusCode).toBe(403);
  expect((await app.inject({ url: '/api/sessions/private-tab', headers })).statusCode).toBe(401);
  expect((await app.inject({ url: '/api/tab-share', headers: { cookie } })).statusCode).toBe(404);
  const listed = await app.inject({ url: path, headers: { cookie } });
  expect(listed.json().links).toEqual([expect.objectContaining({ id: link.id, permission: 'read' })]);
  expect(listed.body).not.toContain('share_path');
  const row = getDb().prepare('SELECT token_hash FROM session_share_links WHERE id=?').get(link.id);
  expect(row).toEqual({ token_hash: expect.stringMatching(/^[a-f0-9]{64}$/) });
});

it('authorizes only the creator or administrator, rejects invalid expiration and caps live links', async () => {
  const memberCookie = 'agentmanager_session=' + createSession(member.id);
  getDb().prepare("INSERT INTO session_user_access(session_id,user_id,level) VALUES('tab',?,'write')").run(member.id);
  expect((await app.inject({ url: path, headers: { cookie: memberCookie } })).statusCode).toBe(404);
  expect((await app.inject({ method: 'POST', url: path, headers: { cookie: memberCookie }, payload: { permission: 'read', expires_at: getExpiry() } })).statusCode).toBe(404);
  expect((await create('delete')).statusCode).toBe(400);
  expect((await create('read', Date.now() - 1)).statusCode).toBe(400);
  expect((await create('read', Date.now() + 31 * 24 * 60 * 60_000)).statusCode).toBe(400);
  const results = await Promise.all(Array.from({ length: 21 }, () => create()));
  expect(results.filter(response => response.statusCode === 201)).toHaveLength(20);
  expect(results.filter(response => response.statusCode === 409)).toHaveLength(1);
});

it('shares an Agent conversation attached to a terminal agent', async () => {
  getDb().prepare("UPDATE sessions SET mode='terminal' WHERE id='tab'").run();
  expect((await create()).statusCode).toBe(201);
  getDb().prepare("UPDATE sessions SET native_session_id=NULL WHERE id='tab'").run();
  expect((await create()).statusCode).toBe(404);
});

it('invalidates a revoked, expired or deleted link immediately and reclaims expired records', async () => {
  const first = await shared();
  const expiry = await shared();
  expect((await app.inject({ method: 'DELETE', url: `/api/sessions/private-tab/share-links/${first.link.id}`, headers: { cookie } })).statusCode).toBe(200);
  expect((await app.inject({ url: '/api/tab-share', headers: first.headers })).statusCode).toBe(200);
  expect((await app.inject({ method: 'DELETE', url: `${path}/${first.link.id}`, headers: { cookie } })).statusCode).toBe(200);
  expect((await app.inject({ url: '/api/tab-share', headers: first.headers })).statusCode).toBe(404);
  getDb().prepare('UPDATE session_share_links SET expires_at=? WHERE id=?').run(Date.now() - 1000, expiry.link.id);
  expect((await app.inject({ url: '/api/tab-share', headers: expiry.headers })).statusCode).toBe(404);
  expect((await app.inject({ url: path, headers: { cookie } })).json().links).toEqual([]);
  expect(purgeExpiredTabShareLinks()).toBe(1);
  const link = await shared();
  getDb().prepare("DELETE FROM events WHERE session_id='tab'").run();
  getDb().prepare("DELETE FROM sessions WHERE id='tab'").run();
  expect((await app.inject({ url: '/api/tab-share', headers: link.headers })).statusCode).toBe(404);
  expect(getDb().prepare('SELECT count(*) AS count FROM session_share_links').get()).toEqual({ count: 0 });
});

it.each(['codex', 'claude'])('sends questions to the live %s conversation only', async agent => {
  getDb().prepare("UPDATE sessions SET cli_type=?,codex_session_id=?,claude_session_id=? WHERE id='tab'")
    .run(agent, agent === 'codex' ? 'bound-thread' : null, agent === 'claude' ? 'bound-thread' : null);
  const submit = vi.spyOn(getAgent(agent).input, 'submit').mockResolvedValue(true);
  const readGuard = vi.spyOn(guard, 'checkSendGuardSubmission').mockResolvedValueOnce({ token: 'advisory' } as any).mockResolvedValue(null);
  const { headers } = await shared('ask');
  const read = await app.inject({ url: '/api/tab-share', headers });
  const { binding } = read.json();
  expect(read.json()).toMatchObject({ permission: 'ask', can_ask: true, status: 'running' });
  const ask = (extra = {}) => app.inject({ method: 'POST', url:'/api/tab-share/input', headers,
    payload: { input: 'A shared question', binding, ...extra } });
  expect((await ask()).json()).toMatchObject({ submission: 'rejected', guard_token: 'advisory' });
  expect(submit).not.toHaveBeenCalled();
  expect((await ask({ guard_token: 'advisory' })).statusCode).toBe(202);
  expect(readGuard).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'tab' }), owner.id,
    expect.objectContaining({ input: 'A shared question' }), 'advisory', {queued:true});
  expect(submit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ nativeId: 'bound-thread' }),
    'A shared question', expect.any(String), [], { immediate:true });
  expect((await ask()).statusCode).toBe(429);
  getDb().prepare("UPDATE sessions SET native_session_id='replacement' WHERE id='tab'").run();
  expect((await ask()).statusCode).toBe(409);
  setProject('read');
  expect((await app.inject({ url: '/api/tab-share', headers })).json()).toMatchObject({ can_ask: false });
  getDb().prepare("DELETE FROM project_user_access WHERE project_id='project' AND user_id=?").run(owner.id);
  expect((await app.inject({ url: '/api/tab-share', headers })).statusCode).toBe(404);
});

it('enforces automatic send protection and preserves uncertainty after dispatch', async () => {
  const submit = vi.spyOn(getAgent('codex').input, 'submit').mockRejectedValue(Error('private provider response'));
  vi.spyOn(guard, 'checkSendGuardSubmission')
    .mockResolvedValueOnce({ required_action: 'brief', token: null } as any).mockResolvedValue(null);
  const { headers } = await shared('ask');
  const { binding } = (await app.inject({ url: '/api/tab-share', headers })).json();
  const ask = () => app.inject({ method:'POST', url:'/api/tab-share/input', headers,
    payload:{input:'Submit once',binding} });
  const guarded = await ask();
  expect(guarded.statusCode).toBe(409);
  expect(guarded.json()).toEqual({error:'会话命中了发送保护，请联系分享者处理',submission:'rejected'});
  expect(submit).not.toHaveBeenCalled();
  const uncertain = await ask();
  expect(uncertain.statusCode).toBe(503);
  expect(uncertain.json().submission).toBe('unknown');
  expect(uncertain.body).not.toContain('private provider response');
  expect(submit).toHaveBeenCalledOnce();
});
it('checks revocation again before queued native dispatch', async () => {
  const submit = vi.spyOn(getAgent('codex').input, 'submit').mockResolvedValue(true);
  const { headers, link } = await shared('ask');
  const { binding } = (await app.inject({ url: '/api/tab-share', headers })).json();
  let release!: () => void;
  const blocker = queue.withConversationInput('tab', () => new Promise<void>(resolve => { release = resolve; }));
  let dispatched: PromiseLike<{ statusCode: number }> | undefined;
  try {
    const routeStarted = vi.spyOn(queue, 'withConversationInput');
    dispatched = app.inject({ method: 'POST', url: '/api/tab-share/input', headers, payload: { input: 'Waited question', binding } }).then(response => response);
    await vi.waitFor(() => expect(routeStarted).toHaveBeenCalled());
    await app.inject({ method: 'DELETE', url: `${path}/${link.id}`, headers: { cookie } });
  } finally {
    release();
    await blocker;
  }
  expect((await dispatched)?.statusCode).toBe(404);
  expect(submit).not.toHaveBeenCalled();
});
