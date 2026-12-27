import Fastify, { type FastifyInstance } from 'fastify';
import { execFileSync } from 'child_process';
import { readFileSync, chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { authHook, createSession, createUser, userOwnsFilesystemPath } from '../src/auth.js';
import { getDb } from '../src/db/index.js';
import { fileRoutes } from '../src/routes/files.js';
import { gitRoutes } from '../src/routes/git.js';
import { createTestDatabase } from './helpers/database.js';

let app: FastifyInstance;
let cleanup: () => void;
let ownerCookie: string;
let memberCookie: string;
let projectPath: string;
let markerPath: string;

beforeEach(async () => {
  const database = createTestDatabase();
  cleanup = database.cleanup;
  projectPath = join(database.dir, 'project');
  mkdirSync(projectPath, { recursive: true });
  writeFileSync(join(projectPath, 'plain.txt'), 'plain\n');
  const owner = createUser({ username: 'owner', password: 'password1', role: 'admin' });
  const member = createUser({ username: 'member', password: 'password1' });
  ownerCookie = `agentmanager_session=${createSession(owner.id)}`;
  memberCookie = `agentmanager_session=${createSession(member.id)}`;
  getDb().prepare('INSERT INTO projects (id, name, path, owner_id) VALUES (?, ?, ?, ?)')
    .run('project-1', 'Project', projectPath, owner.id);
  getDb().prepare('INSERT INTO project_user_access (project_id, user_id, granted_by) VALUES (?, ?, ?)')
    .run('project-1', member.id, owner.id);

  markerPath = join(process.cwd(), `agentmanager-command-injection-${process.pid}`);
  rmSync(markerPath, { force: true });
  app = Fastify({ logger: false });
  app.addHook('onRequest', authHook);
  await app.register(fileRoutes, { prefix: '/api' });
  await app.register(gitRoutes, { prefix: '/api' });
});

afterEach(async () => {
  rmSync(markerPath, { force: true });
  await app.close();
  cleanup();
});

describe('command execution boundaries', () => {
  it('treats a nested registered project as its own authorization boundary', () => {
    const nested = join(projectPath, 'private-project');
    mkdirSync(nested);
    const owner = getDb().prepare('SELECT owner_id FROM projects WHERE id = ?').get('project-1') as { owner_id: string };
    getDb().prepare('INSERT INTO projects (id, name, path, owner_id) VALUES (?, ?, ?, ?)')
      .run('private-project', 'Private', nested, owner.owner_id);
    const member = getDb().prepare("SELECT id FROM users WHERE username = 'member'").get() as { id: string };

    expect(userOwnsFilesystemPath(member.id, join(nested, 'secret.txt'))).toBe(false);
  });

  it('passes malicious filenames to diff as literal argv values', async () => {
    const markerName = markerPath.split('/').pop()!;
    const maliciousPath = join(projectPath, `probe-$(touch ${markerName}).txt`);
    writeFileSync(maliciousPath, 'changed\n');

    const diff = await app.inject({
      method: 'POST', url: '/api/files/diff', headers: { cookie: ownerCookie },
      payload: { pathA: maliciousPath, pathB: join(projectPath, 'plain.txt') },
    });
    expect(diff.statusCode).toBe(200);
    expect(existsSync(markerPath)).toBe(false);

    const deniedCreate = await app.inject({
      method: 'POST', url: '/api/git/create-repo', headers: { cookie: memberCookie },
      payload: { path: projectPath, name: 'member-repo' },
    });
    expect(deniedCreate.statusCode).toBe(403);

  });

  it('recognizes an authorized repository owned by another system user without global trust',async()=>{
    execFileSync('git',['init','-q'],{cwd:projectPath});vi.stubEnv('GIT_TEST_ASSUME_DIFFERENT_OWNER','true');
    try{const response=await app.inject({url:'/api/git/status?path='+encodeURIComponent(projectPath),headers:{cookie:ownerCookie}});expect(response.statusCode).toBe(200);expect(response.json().branch).toBeTruthy();}finally{vi.unstubAllEnvs();}
  });
  it('lists local and available remote branches without fetching new refs', async () => {
    const remote = join(projectPath, '..', 'remote.git');
    execFileSync('git', ['init','-q','--bare',remote],{cwd:projectPath});
    execFileSync('git', ['init','-q','-b','fixture-local'],{cwd:projectPath});
    execFileSync('git', ['-c','user.name=Fixture','-c','user.email=fixture@example.test','commit','--allow-empty','-qm','fixture'],{cwd:projectPath});
    execFileSync('git', ['push',remote,'HEAD:refs/heads/fixture-remote'],{cwd:projectPath});
    execFileSync('git', ['remote','add','origin',remote],{cwd:projectPath});
    const url = '/api/git/branches?path='+encodeURIComponent(projectPath);
    const first = await app.inject({url,headers:{cookie:ownerCookie}});
    expect(first.json().branches.map((branch:{name:string})=>branch.name)).toEqual(['fixture-local']);
    expect((await app.inject({method:'POST',url:'/api/git/fetch',headers:{cookie:ownerCookie},payload:{path:projectPath}})).statusCode).toBe(200);
    expect((await app.inject({url,headers:{cookie:ownerCookie}})).json().branches.map((branch:{name:string})=>branch.name))
      .toEqual(['fixture-local','origin/fixture-remote']);
  });

  it('distinguishes inaccessible paths from non-repositories',async()=>{
    const response=await app.inject({url:'/api/git/status?path='+encodeURIComponent(join(projectPath,'missing')),headers:{cookie:ownerCookie}});expect(response.statusCode).toBe(503);expect(response.json().error).toContain('无法检测 Git 仓库');
  });
  it('disables repository hooks for server-side git commits', async () => {
    execFileSync('git', ['init', '-q'], { cwd: projectPath });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: projectPath });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: projectPath });
    execFileSync('git', ['add', '--', 'plain.txt'], { cwd: projectPath });
    const hookPath = join(projectPath, '.git', 'hooks', 'pre-commit');
    writeFileSync(hookPath, `#!/bin/sh\n: > "${markerPath}"\n`);
    chmodSync(hookPath, 0o755);

    const committed = await app.inject({
      method: 'POST', url: '/api/git/commit', headers: { cookie: ownerCookie },
      payload: { path: projectPath, message: 'safe commit' },
    });
    expect(committed.statusCode).toBe(200);
    expect(existsSync(markerPath)).toBe(false);

    const maliciousRevision = await app.inject({
      method: 'GET',
      url: `/api/git/show?path=${encodeURIComponent(projectPath)}&hash=${encodeURIComponent(`--output=${markerPath}`)}`,
      headers: { cookie: ownerCookie },
    });
    expect(maliciousRevision.statusCode).toBe(500);
    expect(existsSync(markerPath)).toBe(false);
  });
});

it('rejects combined Git revision lookups outside a worktree',async()=>{
  const read=async(path:string)=>app.inject({
    url:'/api/git/show?hash=HEAD&path='+encodeURIComponent(path),headers:{cookie:ownerCookie},
  });
  expect((await read(projectPath)).statusCode).toBe(400);
  expect((await read(join(projectPath,'missing'))).statusCode).toBe(503);
  execFileSync('git',['init','--bare','-q'],{cwd:projectPath});
  expect((await read(projectPath)).statusCode).toBe(400);
});

it('keeps Git reads current across edits and branch switches without spawning Git from the Linux server', async () => {
  const run = (...args:string[]) => execFileSync('git',args,{cwd:projectPath});
  run('init','-q','-b','first');
  run('add','plain.txt');
  run('-c','user.name=Test','-c','user.email=test@example.test','commit','-qm','initial');
  const read = async (name:string) => {
    const res=await app.inject({url:'/api/git/'+name+'?path='+encodeURIComponent(projectPath),headers:{cookie:ownerCookie}});
    expect(res.statusCode).toBe(200);
    return res.json();
  };
  const wrapper=join(projectPath,'bin');
  const pidLog=join(projectPath,'..','git-parents');
  if (process.platform==='linux') {
    mkdirSync(wrapper);
    writeFileSync(join(wrapper,'git'),'#!/bin/sh\necho "$PPID" >> "'+pidLog+'"\nPATH="${PATH#*:}" exec git "$@"\n',{mode:0o755});
    vi.stubEnv('PATH',wrapper+':'+process.env.PATH);
  }
  try {
    expect(await read('status')).toMatchObject({branch:'first',ahead:0,behind:0});
    if(process.platform==='linux')expect(readFileSync(pidLog,'utf8').trim().split('\n').length).toBeLessThanOrEqual(3);
    expect((await read('log')).commits[0].message).toBe('initial');
    const reads=()=>readFileSync(pidLog,'utf8').trim().split('\n').length;
    const beforeShow=process.platform==='linux'?reads():0;
    const show=await app.inject({url:'/api/git/show?hash=HEAD&path='+encodeURIComponent(projectPath),headers:{cookie:ownerCookie}});
    expect(show.json().diff).toContain('plain.txt');
    if (process.platform==='linux') {
      vi.unstubAllEnvs();
      expect(reads()-beforeShow).toBeLessThanOrEqual(3);
    }
    run('branch','tracking');
    run('branch','--set-upstream-to=tracking');
    run('-c','user.name=Test','-c','user.email=test@example.test','commit','--allow-empty','-qm','ahead');
    expect(await read('status')).toMatchObject({branch:'first',ahead:1,behind:0});
    run('switch','-qc','second');
    writeFileSync(join(projectPath,'plain.txt'),'changed\n');
    expect((await read('branches')).current).toBe('second');
    expect((await read('diff')).diff).toContain('+changed');
    run('switch','--detach','-q');
    expect((await read('status')).branch).toBe('HEAD');
    if (process.platform==='linux') {
      const parents=readFileSync(pidLog,'utf8').trim().split('\n');
      expect(parents).not.toContain(String(process.pid));
      expect(new Set(parents).size).toBe(1);
    }
  } finally { vi.unstubAllEnvs(); }
});
