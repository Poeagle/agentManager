import Fastify, { type FastifyInstance } from 'fastify';
import { existsSync, mkdirSync, readFileSync, symlinkSync } from 'fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { join } from 'path';
import { strToU8, zipSync } from 'fflate';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { authHook, createSession, createUser, sessionCookieName, setProjectToolAccess } from '../src/auth.js';
import { fileRoutes } from '../src/routes/files.js';
import { agentDocsRoutes } from '../src/routes/agent-docs.js';
import { agentDocsLaunch } from '../src/services/agent-docs.js';
import { getSession } from '../src/services/session-manager.js';
import { sessionPlatformTools } from '../src/services/agents/session.js';
import { bundledSkillsRoot } from '../src/services/platform-skills.js';
import { getDb } from '../src/db/index.js';
import { skillsRoutes, unpackSkillArchive } from '../src/routes/skills.js';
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
  it('rejects path traversal and packages without a root SKILL.md', () => {
    const traversal = zipSync({ '../outside.txt': strToU8('unsafe'), 'SKILL.md': strToU8('# skill') });
    expect(() => unpackSkillArchive(traversal)).toThrow(/unsafe file path/);

    const missingManifest = zipSync({ 'README.md': strToU8('# readme') });
    expect(() => unpackSkillArchive(missingManifest)).toThrow(/root SKILL\.md/);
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
    expect((await call(library)).json()).toMatchObject({ skills: expect.arrayContaining([
      expect.objectContaining({ source: 'builtin', id: 'agent-docs' }),
      expect.objectContaining({ source: 'builtin', id: 'project-workflow-bootstrap' }),
    ]) });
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
    expect(skill).toMatchObject({ name: 'react-helper', description: 'React help', source: 'personal', entry: 'SKILL.md' });
    expect((await call(market + 'project-2')).json().skills[0].installed).toBe(true);
    expect((await call(market + 'project-1', otherCookie)).json().skills[0].installed).toBe(false);
    expect((await call(library, otherCookie)).json().skills).not.toContainEqual(skill);

    const detail = `${library}/personal/${skill.id}`;
    expect((await call(detail)).json().files).toEqual(['SKILL.md', 'assets/data.bin', 'references/guide.md']);
    expect((await call(detail + '?file=references%2Fguide.md')).json().content).toBe('# Guide');
    expect((await call(detail + '?file=assets%2Fdata.bin&download=1')).rawPayload).toEqual(Buffer.from([0, 255, 127]));
    expect((await call(detail, otherCookie)).statusCode).toBe(404);
    expect((await call(detail + '?file=..%2FSKILL.md')).statusCode).toBe(404);
    expect((await call('/api/files/stat?path=' + encodeURIComponent(join(projectPath, '..', 'personal-skills')))).statusCode).toBe(403);
    expect((await app.inject(library)).statusCode).toBe(401);
    for (const location of ['.claude/skills', '.agents/skills', 'skills']) {
      expect(existsSync(join(projectPath, location))).toBe(false);
    }

    const docs = '/api/skills/tab';
    const useSkill = (id: string, suffix = '') => app.inject({ url: docs + suffix,
      headers: { authorization: 'Bearer ' + tabToken(id) } });
    const untouched = getDb().prepare('SELECT * FROM sessions ORDER BY id').all();
    for (const id of ['claude-tab', 'codex-tab']) {
      const catalog = (await useSkill(id)).json().skills;
      expect(catalog).toContainEqual(skill);
      const injection = (await sessionPlatformTools(getSession(id)!)).platformSkillInstructions;
      expect(injection).toContain('react-helper');
      expect(injection).not.toContain('# React helper');
      expect(catalog.find(entry => entry.id === skill.id)).not.toHaveProperty('content');
      expect((await useSkill(id, `/personal/${skill.id}?file=SKILL.md`)).json().content).toContain('# React helper');
    }
    expect((await useSkill('other-tab')).json().skills).not.toContainEqual(skill);
    expect((await sessionPlatformTools(getSession('other-tab')!)).platformSkillInstructions).not.toContain('react-helper');
    expect((await useSkill('other-tab', `/personal/${skill.id}`)).statusCode).toBe(404);
    expect((await app.inject({ url: docs, headers: { cookie: ownerCookie } })).statusCode).toBe(401);
    expect(getDb().prepare('SELECT * FROM sessions ORDER BY id').all()).toEqual(untouched);
    expect(getDb().prepare('SELECT COUNT(*) AS count FROM agent_docs_handoffs').get()).toEqual({ count: 0 });

    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    const client = fileURLToPath(new URL('platform_skills.py', bundledSkillsRoot));
    const env = { ...process.env, AGENT_MANAGER_SKILLS_URL: address + '/api/skills/tab', AGENT_MANAGER_COLLABORATION_URL: address + '/api/agent-docs',
      AGENT_MANAGER_COLLABORATION_SESSION: tabToken('codex-tab') };
    const runClient = (...args: string[]) => promisify(execFile)('python3', [client, ...args], { env, timeout: 5000 });
    expect(JSON.parse((await runClient('list')).stdout).skills).toContainEqual(skill);
    const legacyRuntime = await promisify(execFile)('python3', [client, 'list'], {
      env: { ...env, AGENT_MANAGER_SKILLS_URL: '' }, timeout: 5000,
    });
    expect(JSON.parse(legacyRuntime.stdout).skills).toContainEqual(skill);
    expect(JSON.parse((await runClient('read', 'personal', skill.id)).stdout).content).toContain('# React helper');
    const localCopy = join(projectPath, 'tab-local-copy');
    await runClient('copy', 'personal', skill.id, localCopy);
    expect(readFileSync(join(localCopy, 'assets/data.bin'))).toEqual(Buffer.from([0, 255, 127]));
    await expect(runClient('copy', 'personal', skill.id, localCopy)).rejects.toMatchObject({ code: 1 });

    const oldLocation = join(projectPath, '.agents', 'skills');
    mkdirSync(join(projectPath, '.agents'));
    symlinkSync(join(projectPath, '..', 'personal-skills', ownerId), oldLocation, 'dir');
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
  });
});
