import Fastify, { type FastifyInstance } from 'fastify';
import { existsSync, unlinkSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { strToU8, zipSync } from 'fflate';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { authHook, createSession, createUser, sessionCookieName, setProjectToolAccess } from '../src/auth.js';
import { fileRoutes } from '../src/routes/files.js';
import { agentDocsRoutes } from '../src/routes/agent-docs.js';
import { agentDocsLaunch } from '../src/services/agent-docs.js';
import { getSession } from '../src/services/session-manager.js';
import { sessionAgentContext, sessionPlatformTools } from '../src/services/agents/session.js';
import { getAgent } from '../src/services/agents/index.js';
import { bundledSkillsRoot, platformSkillsRoot } from '../src/services/platform-skills.js';
import { getDb } from '../src/db/index.js';
import { skillsRoutes, unpackSkillArchive } from '../src/routes/skills.js';
import { config } from '../src/config.js';
import { createTestDatabase } from './helpers/database.js';

let app: FastifyInstance;
let cleanup: () => void;
let projectPath: string;
let ownerCookie: string;
let otherCookie: string;
let ownerId: string;

function tabToken(id: string) {
  return agentDocsLaunch(getSession(id)!)!.environment.AGENT_MANAGER_COLLABORATION_SESSION;
}

beforeEach(async () => {
  const testDb = createTestDatabase();
  cleanup = testDb.cleanup;
  projectPath = join(testDb.dir, 'project');
  mkdirSync(projectPath, { recursive: true });
  const owner = createUser({ username: 'owner', password: 'password1' });
  getDb().prepare('INSERT INTO projects (id, name, path, owner_id) VALUES (?, ?, ?, ?)')
    .run('project-1', 'Project', projectPath, owner.id);

  ownerId = owner.id;
  const other = createUser({ username: 'other', password: 'password1', role: 'admin' });
  getDb().prepare('INSERT INTO projects (id, name, path, owner_id) VALUES (?, ?, ?, ?)')
    .run('project-2', 'Another project', join(testDb.dir, 'project-2'), owner.id);
  setProjectToolAccess({ userId: other.id, projectId: 'project-1', canSession: true, canTerminal: true, sessionClients: ['claude'], grantedBy: owner.id });
  const insertTab = getDb().prepare(`INSERT INTO sessions(id,project_id,task,status,mode,cli_type,created_by_user_id)
    VALUES (?,?,'unchanged','running','session',?,?)`);
  insertTab.run('claude-tab', 'project-1', 'claude', owner.id);
  insertTab.run('codex-tab', 'project-2', 'codex', owner.id);
  insertTab.run('other-tab', 'project-1', 'claude', other.id);
  ownerCookie = sessionCookieName() + '=' + createSession(owner.id);
  otherCookie = sessionCookieName() + '=' + createSession(other.id);
  app = Fastify({ logger: false });
  app.addHook('onRequest', authHook);
  await app.register(skillsRoutes, { prefix: '/api' });
  await app.register(fileRoutes, { prefix: '/api' });
  await app.register(agentDocsRoutes, { prefix: '/api' });
});

afterEach(async () => {
  vi.unstubAllGlobals();
  try { await app?.close(); } finally { cleanup(); }
});

describe('Skill marketplace packages', () => {
  it('rejects path traversal and packages without a root SKILL.md', async () => {
    const traversal = zipSync({ '../outside.txt': strToU8('unsafe'), 'SKILL.md': strToU8('# skill') });
    await expect(unpackSkillArchive(traversal)).rejects.toThrow(/unsafe file path/);

    const missingManifest = zipSync({ 'README.md': strToU8('# readme') });
    await expect(unpackSkillArchive(missingManifest)).rejects.toThrow(/root SKILL\.md/);
  });

  it('migrates existing downloads into the same library as built-ins', async () => {
    const legacy = join(dirname(config.dbPath), 'personal-skills', ownerId, 'previous-download');
    mkdirSync(legacy, { recursive: true });
    writeFileSync(join(legacy, 'SKILL.md'), '# Previous download');
    const response = await app.inject({ url: '/api/skills/library', headers: { cookie: ownerCookie } });
    expect(response.json().skills).toEqual(expect.arrayContaining([
      expect.objectContaining({ source: 'builtin', id: 'agent-docs' }),
      expect.objectContaining({ source: 'personal', id: 'previous-download' }),
    ]));
    expect(existsSync(legacy)).toBe(false);
    const context = await sessionPlatformTools(getSession('claude-tab')!);
    expect(context.platformSkillDirectories).toEqual([
      join(platformSkillsRoot(), 'builtin'), join(platformSkillsRoot(), 'personal', ownerId),
    ]);
    expect(readFileSync(join(context.platformSkillDirectories![1], '.claude/skills/previous-download/SKILL.md'), 'utf8'))
      .toBe('# Previous download');
    expect(existsSync(join(context.platformSkillDirectories![0], '.claude/skills/agent-docs/SKILL.md'))).toBe(true);

    const codex = getSession('codex-tab')!;
    const tools=await sessionPlatformTools(codex);
    expect(tools.platformSkillInstructions).toContain('id: previous-download');
    expect(tools.platformSkillInstructions).not.toContain('# Previous download');
    await expect(getAgent('codex').launch.prepare(sessionAgentContext(codex,{projectPath,...tools}), '')).rejects.toThrow(/托管引擎/);
    for (const session of [{ ...getSession('claude-tab')!, mode: 'terminal' }, { ...getSession('codex-tab')!, id: 'outside-platform' }] as const) {
      expect(await sessionPlatformTools(session)).toEqual({});
    }
  });

  it('retains conflicting legacy downloads outside the active catalog', async () => {
    const id = 'duplicate-skill';
    const legacy = join(dirname(config.dbPath), 'personal-skills', ownerId, id);
    const current = join(platformSkillsRoot(), 'personal', ownerId, '.claude/skills', id);
    for (const [path, content] of [[legacy, '# Legacy copy'], [current, '# Current copy']]) {
      mkdirSync(path, { recursive: true });
      writeFileSync(join(path, 'SKILL.md'), content);
    }
    const url = '/api/skills/library/personal/' + id;
    const headers = { cookie: ownerCookie };
    expect((await app.inject({ url: url + '?file=SKILL.md', headers })).json().content).toBe('# Current copy');
    expect(existsSync(legacy)).toBe(false);
    expect((await app.inject({ method: 'DELETE', url, headers })).statusCode).toBe(200);
    expect((await app.inject({ url, headers })).statusCode).toBe(404);
  });

  it('downloads one snapshot for the account across projects and protects its files', async () => {
    const archive = zipSync({
      'SKILL.md': strToU8('---\nname: react-helper\ndescription: React help\n---\n\n# React helper\n'),
      'references/guide.md': strToU8('# Guide'),
      'assets/data.bin': new Uint8Array([0, 255, 127]),
    });
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = new URL(typeof input === 'string' || input instanceof URL ? input.toString() : input.url);
      if (url.pathname === '/api/v1/search') {
        return Response.json({
          results: [{
            id: 'clawhub:react-helper',
            source: 'clawhub',
            slug: 'react-helper',
            ownerHandle: 'acme',
            displayName: 'React Helper',
            summary: 'Helps with React.',
            downloads: 1234,
            install: { kind: 'clawhub', reference: 'acme/react-helper' },
            trust: { installability: 'installable' },
          }],
        });
      }
      if (url.pathname === '/api/v1/skills/react-helper/install') {
        return Response.json({ ok: true, slug: 'react-helper', installKind: 'archive', archive: { version: '1.0.0' } });
      }
      if (url.pathname === '/api/v1/download') {
        return new Response(archive, { status: 200, headers: { 'content-type': 'application/zip' } });
      }
      return new Response('not found', { status: 404 });
    }));

    const call = (url: string, cookie = ownerCookie) => app.inject({ url, headers: { cookie } });
    const market = '/api/skills/marketplace/search?q=react&project_id=';
    const library = '/api/skills/library';
    const catalog = (await call(library)).json();
    expect(catalog.skills).not.toContainEqual(expect.objectContaining({ source: 'builtin', id: 'visualization-design' }));
    expect(catalog).toMatchObject({ skills: expect.arrayContaining([
      expect.objectContaining({ source: 'builtin', id: 'agent-docs' }),
      expect.objectContaining({ source: 'builtin', id: 'project-design' }),
      expect.objectContaining({ source: 'builtin', id: 'ui-design' }),
    ]) });
    const design = library + '/builtin/ui-design';
    const assets = (await call(design)).json().files;
    expect(assets).toEqual(expect.arrayContaining(['assets/apple.css', 'assets/failover.svg', 'assets/activity.html', 'assets/density.html', 'scripts/contrast.mjs']));
    for (const topic of ['systems', 'data', 'concepts', 'composition', 'diagram', 'examples', 'dense-tools']) {
      const file = 'references/' + topic + '.md';
      expect(assets).toContain(file);
      const topicPreview = await call(design + '?file=' + encodeURIComponent(file));
      expect(topicPreview.json().content).toMatch(/^# /);
    }
    const preview = await call(design + '?file=assets%2Fapple.css');
    expect(preview.json().content).toContain('.apple-ui');
    expect((await call(design + '?file=..%2Fagent-docs%2FSKILL.md')).statusCode).toBe(404);
    expect((await call(market + 'project-1')).json().skills[0].installed).toBe(false);
    const install = () => app.inject({
      method: 'POST',
      url: '/api/skills/marketplace/install',
      headers: { cookie: ownerCookie },
      payload: { project_id: 'project-1', provider: 'clawhub', slug: 'react-helper', ownerHandle: 'acme' },
    });
    const installations = await Promise.all([install(), install()]);
    expect(installations.map(result => result.statusCode).sort()).toEqual([200, 409]);
    const skill = installations.find(result => result.statusCode === 200)!.json().skill;
    expect(skill).toMatchObject({ name: 'react-helper', description: 'React help', source: 'personal', entry: 'SKILL.md', updated_at: expect.any(String) });
    expect((await call(market + 'project-2')).json().skills[0].installed).toBe(true);
    expect((await call(market + 'project-1', otherCookie)).json().skills[0].installed).toBe(false);
    expect((await call(library, otherCookie)).json().skills).not.toContainEqual(expect.objectContaining({ id: skill.id }));

    const newTabContext = async (id: string, agent: string, project: string) => {
      getDb().prepare(`INSERT INTO sessions(id,project_id,task,status,mode,cli_type,created_by_user_id)
        VALUES (?,?,'','pending','session',?,?)`).run(id, project, agent, ownerId);
      return sessionPlatformTools(getSession(id)!);
    };
    for (const [agent, project] of [['codex', 'project-2'], ['claude', 'project-1']]) {
      const context = await newTabContext(`${agent}-after-install`, agent, project);
      if (agent === 'codex') expect(context.platformSkillInstructions).toContain('react-helper');
      else expect(existsSync(join(context.platformSkillDirectories![1], '.claude/skills', skill.id, 'SKILL.md'))).toBe(true);
    }

    const detail = `${library}/personal/${skill.id}`;
    expect((await call(detail)).json().files).toEqual(['SKILL.md', 'assets/data.bin', 'references/guide.md']);
    expect((await call(detail + '?file=references%2Fguide.md')).json().content).toBe('# Guide');
    expect((await call(detail + '?file=assets%2Fdata.bin&download=1')).rawPayload).toEqual(Buffer.from([0, 255, 127]));
    expect((await call(detail, otherCookie)).statusCode).toBe(404);
    expect((await call(detail + '?file=..%2FSKILL.md')).statusCode).toBe(404);
    expect((await call('/api/files/stat?path=' + encodeURIComponent(platformSkillsRoot()))).statusCode).toBe(403);
    expect((await app.inject(library)).statusCode).toBe(401);
    for (const location of ['.claude/skills', '.agents/skills', 'skills']) {
      expect(existsSync(join(projectPath, location))).toBe(false);
    }

    const docs = '/api/skills/tab';
    const useSkill = (id: string, suffix = '') => app.inject({ url: docs + suffix,
      headers: { authorization: 'Bearer ' + tabToken(id) } });
    const sessionsBeforeRead = getDb().prepare('SELECT * FROM sessions ORDER BY id').all() as { id: string; private_knowledge_state: string }[];
    for (const [agentReadCount, id] of ['claude-tab', 'codex-tab'].entries()) {
      const catalog = (await useSkill(id)).json().skills;
      expect(catalog).toContainEqual({ ...skill, agent_read_count: agentReadCount });
      if (id === 'codex-tab') {
        const injection = (await sessionPlatformTools(getSession(id)!)).platformSkillInstructions;
        expect(injection).toContain('react-helper');
        expect(injection).not.toContain('# React helper');
      }
      expect(catalog.find(entry => entry.id === skill.id)).not.toHaveProperty('content');
      expect((await useSkill(id, `/personal/${skill.id}?file=SKILL.md`)).json().content).toContain('# React helper');
    }
    expect((await useSkill('other-tab')).json().skills).not.toContainEqual(expect.objectContaining({ id: skill.id }));
    expect((await sessionPlatformTools(getSession('other-tab')!)).platformSkillDirectories).toEqual([
      join(platformSkillsRoot(), 'builtin'),
    ]);
    expect((await useSkill('other-tab', `/personal/${skill.id}`)).statusCode).toBe(404);
    expect((await app.inject({ url: docs, headers: { cookie: ownerCookie } })).statusCode).toBe(401);
    expect(getDb().prepare('SELECT * FROM sessions ORDER BY id').all()).toEqual(sessionsBeforeRead.map(session =>
      ['claude-tab', 'codex-tab'].includes(session.id) ? { ...session, private_knowledge_state: 'used' } : session));
    expect(getDb().prepare('SELECT COUNT(*) AS count FROM agent_docs_handoffs').get()).toEqual({ count: 0 });

    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    const client = fileURLToPath(new URL('platform_skills.py', bundledSkillsRoot));
    const env = { ...process.env, AGENT_MANAGER_SKILLS_URL: address + '/api/skills/tab', AGENT_MANAGER_COLLABORATION_URL: address + '/api/agent-docs',
      AGENT_MANAGER_COLLABORATION_SESSION: tabToken('codex-tab') };
    const runClient = (...args: string[]) => promisify(execFile)('python3', [client, ...args], { env, timeout: 5000 });
    expect(JSON.parse((await runClient('list')).stdout).skills).toContainEqual({ ...skill, agent_read_count: 2 });
    const legacyRuntime = await promisify(execFile)('python3', [client, 'list'], {
      env: { ...env, AGENT_MANAGER_SKILLS_URL: '' }, timeout: 5000,
    });
    expect(JSON.parse(legacyRuntime.stdout).skills).toContainEqual({ ...skill, agent_read_count: 2 });
    expect(JSON.parse((await runClient('read', 'personal', skill.id)).stdout).content).toContain('# React helper');
    const localCopy = join(projectPath, 'tab-local-copy');
    await runClient('copy', 'personal', skill.id, localCopy);
    expect(readFileSync(join(localCopy, 'assets/data.bin'))).toEqual(Buffer.from([0, 255, 127]));
    await expect(runClient('copy', 'personal', skill.id, localCopy)).rejects.toMatchObject({ code: 1 });

    const oldLocation = join(projectPath, '.agents', 'skills');
    mkdirSync(join(projectPath, '.agents'));
    symlinkSync(join(platformSkillsRoot(), 'personal', ownerId, '.claude/skills'), oldLocation, 'dir');
    const listProject = await call('/api/skills?project_id=project-1', otherCookie);
    expect(listProject.json().groups.some(group => group.scope === 'project' && group.tool === 'codex')).toBe(false);
    const removeViaProject = await app.inject({ method: 'DELETE',
      url: `/api/skills/codex/project/${skill.id}?project_id=project-1`, headers: { cookie: otherCookie } });
    expect(removeViaProject.statusCode).toBe(404);
    expect((await call(detail)).statusCode).toBe(200);

    const remove = (cookie: string) => app.inject({ method: 'DELETE', url: detail, headers: { cookie } });
    expect((await remove(otherCookie)).statusCode).toBe(404);
    expect((await remove(ownerCookie)).statusCode).toBe(200);
    expect((await call(detail)).statusCode).toBe(404);
    for (const [agent, project] of [['codex', 'project-2'], ['claude', 'project-1']]) {
      const context = await newTabContext(`${agent}-after-delete`, agent, project);
      if (agent === 'codex') expect(context.platformSkillInstructions).not.toContain('react-helper');
      else expect(existsSync(join(context.platformSkillDirectories![1], '.claude/skills', skill.id, 'SKILL.md'))).toBe(false);
    }
  });
});

it('keeps personal skill summaries sorted, private and fresh across batches',async()=>{
  const {personalSkillDirectory,listPlatformSkills}=await import('../src/services/platform-skills.js');
  const base=(await personalSkillDirectory(ownerId,true))!;
  for(let i=0;i<9;i++){
    const dir=join(base,'test-'+i);
    mkdirSync(dir);
    writeFileSync(join(dir,'SKILL.md'),'# Topic '+(8-i)+'\n');
  }
  mkdirSync(join(base,'linked'));
  symlinkSync(join(base,'test-0','SKILL.md'),join(base,'linked','SKILL.md'));
  const personal=async(allowed:boolean)=>(await listPlatformSkills(ownerId,undefined,undefined,{allowed}))
    .filter(s=>s.source==='personal');
  expect(await personal(false)).toEqual([]);
  const entries=await personal(true);
  expect(entries.map(s=>s.name)).toEqual(Array.from({length:9},(_,i)=>'Topic '+i));
  expect(entries[0]).toMatchObject({id:'test-8',updated_at:expect.any(String)});
  entries[0].name = 'Mutated';
  expect((await personal(true))[0].name).toBe('Topic 0');
  const file = join(base,'test-8','SKILL.md');
  for (const name of ['Updated', 'Changed', 'Updated']) {
    writeFileSync(file,'# '+name+'\n');
    expect((await personal(true)).find(item=>item.id==='test-8')?.name).toBe(name);
  }
  const [publicOnly, complete] = await Promise.all([
    listPlatformSkills(ownerId,undefined,undefined,{allowed:false}),
    listPlatformSkills(ownerId),
  ]);
  expect(publicOnly.some(item=>item.source==='personal')).toBe(false);
  expect(complete.filter(item=>item.source==='personal')).toHaveLength(9);
  const shared=publicOnly.find(item=>item.source==='builtin')!;
  const other=complete.find(item=>item.source==='builtin' && item.id===shared.id)!;
  expect(shared).toEqual(other);
  expect(shared).not.toBe(other);
  shared.name='local edit';
  expect(other.name).not.toBe('local edit');
  expect(await personal(false)).toEqual([]);
  unlinkSync(file);
  symlinkSync(join(base,'test-0','SKILL.md'),file);
  expect((await personal(true)).find(item=>item.id==='test-8')).toBeUndefined();
});
