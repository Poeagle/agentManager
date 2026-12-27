import Fastify, { type FastifyInstance } from 'fastify';
import { mkdirSync, rmdirSync, unlinkSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { authHook, createSession, createUser, findUserById, type User } from '../src/auth.js';
import { closeDb, getDb, initDb } from '../src/db/index.js';
import { initProjects, projectRoutes } from '../src/routes/projects.js';
import { userRoutes } from '../src/routes/users.js';
import { createTestDatabase } from './helpers/database.js';
import { config } from '../src/config.js';


let app: FastifyInstance;
let cleanup: () => void;
let projectPath: string;
let member: User;
let admin: User;
let adminCookie: string;
let memberCookie: string;

beforeEach(async () => {
  const database = createTestDatabase();
  cleanup = database.cleanup;
  projectPath = join(database.dir, 'project');
  mkdirSync(projectPath);
  admin = createUser({ username: 'admin', password: 'password1', role: 'admin' });
  member = createUser({ username: 'member', password: 'password1' });
  adminCookie = `agentmanager_session=${createSession(admin.id)}`;
  memberCookie = `agentmanager_session=${createSession(member.id)}`;
  app = Fastify({ logger: false });
  app.addHook('onRequest', authHook);
  await app.register(projectRoutes, { prefix: '/api' });
  await app.register(userRoutes, { prefix: '/api' });
});

afterEach(async () => { await app.close(); cleanup(); });

const createProject = (cookie: string) => app.inject({
  method: 'POST', url: '/api/projects', headers: { cookie },
  payload: { name: 'New project', path: projectPath },
});
const browse = () => app.inject({ method: 'GET', url: `/api/browse?path=${encodeURIComponent(projectPath)}`, headers: { cookie: memberCookie } });
const grant = (value: unknown, cookie = adminCookie) => app.inject({
  method: 'PATCH', url: `/api/users/${member.id}`, headers: { cookie }, payload: { can_create_projects: value },
});

it('denies members by default and does not let them grant themselves permission', async () => {
  expect(member.can_create_projects).toBe(0);
  expect((await createProject(memberCookie)).statusCode).toBe(403);
  expect((await browse()).statusCode).toBe(403);
  expect((await grant(true, memberCookie)).statusCode).toBe(403);
  expect(getDb().prepare('SELECT id FROM projects').all()).toHaveLength(0);
});

it('allows an administrator to grant creation and browsing without changing the member role', async () => {
  expect((await grant(true)).statusCode).toBe(200);
  expect(findUserById(member.id)).toMatchObject({ role: 'member', can_create_projects: 1 });
  expect((await browse()).statusCode).toBe(200);
  const created = await createProject(memberCookie);
  expect(created.statusCode).toBe(200);
  expect(created.json().project.owner_id).toBe(member.id);
  const listed = await app.inject({ method: 'GET', url: '/api/projects', headers: { cookie: memberCookie } });
  expect(listed.json().projects.map((p: { id: string }) => p.id)).toContain(created.json().project.id);
  expect((await grant(false)).statusCode).toBe(200);
  expect((await createProject(memberCookie)).statusCode).toBe(403);
  expect((await browse()).statusCode).toBe(403);
  const existing = await app.inject({ method: 'GET', url: `/api/projects/${created.json().project.id}`, headers: { cookie: memberCookie } });
  expect(existing.statusCode).toBe(200);
});

it('keeps administrators allowed and validates the permission value', async () => {
  for (const value of ['true', 1, null]) expect((await grant(value)).statusCode).toBe(400);
  expect((await createProject(adminCookie)).statusCode).toBe(200);
});

it('browses directory aliases and registers the canonical directory only once', async () => {
  const alias = join(projectPath, 'directory-link');
  const target = join(dirname(projectPath), 'destination');
  const nested = join(target, 'nested-link');
  const file = join(projectPath, 'file');
  mkdirSync(target);
  writeFileSync(file, 'fixture');
  symlinkSync(target, alias);
  symlinkSync(projectPath, nested);
  symlinkSync(file, join(projectPath, 'file-link'));
  symlinkSync(join(projectPath, 'missing'), join(projectPath, 'broken-link'));
  symlinkSync('loop', join(projectPath, 'loop'));

  const browsePath = (path: string) => app.inject({
    url: `/api/browse?path=${encodeURIComponent(path)}`,
    headers: { cookie: memberCookie },
  });
  expect((await grant(true)).statusCode).toBe(200);
  expect((await browsePath(projectPath)).json().dirs).toEqual([
    { name: 'directory-link', path: alias, hasChildren: true },
  ]);
  expect((await browsePath(alias)).json()).toMatchObject({
    path: alias, parent: projectPath, folderName: 'directory-link',
    dirs: [{ name: 'nested-link', path: join(alias, 'nested-link'), hasChildren: true }],
  });
  for (const invalidPath of ['file-link', 'broken-link', 'loop']) {
    expect((await browsePath(join(projectPath, invalidPath))).statusCode).toBe(404);
  }

  const register = (path: string) => app.inject({
    method: 'POST', url: '/api/projects', headers: { cookie: memberCookie },
    payload: { name: 'Directory alias', path },
  });
  const project = await register(alias);
  expect(project.statusCode).toBe(200);
  expect(project.json().project.path).toBe(realpathSync(target));
  expect((await register(target)).statusCode).toBe(409);
});

it('does not persist, return or export the removed browser configuration', async () => {
  const response = await app.inject({ method: 'POST', url: '/api/projects', headers: { cookie: adminCookie },
    payload: { name: 'Project without browser', path: projectPath, default_web_url: 'https://example.com', description: 'Keep description' } });
  expect(response.statusCode).toBe(200);
  const project = response.json().project;
  expect(project).not.toHaveProperty('default_web_url');
  expect(project.description).toBe('Keep description');
  const edited = await app.inject({ method: 'PATCH', url: `/api/projects/${project.id}`, headers: { cookie: adminCookie },
    payload: { name: 'Renamed project', default_web_url: 'https://other.example.com' } });
  expect(edited.statusCode).toBe(200);
  expect(edited.json().project).not.toHaveProperty('default_web_url');
  const exported = JSON.parse(readFileSync(join(dirname(config.dbPath), 'projects.json'), 'utf8'));
  expect(exported.projects[0]).toMatchObject({ name: 'Renamed project', description: 'Keep description' });
  expect(exported.projects[0]).not.toHaveProperty('default_web_url');
});

it('accepts the permission when creating a user and exposes it in the user list', async () => {
  const response = await app.inject({ method: 'POST', url: '/api/users', headers: { cookie: adminCookie },
    payload: { username: 'creator', password: 'password1', can_create_projects: true } });
  expect(response.statusCode).toBe(200);
  expect(response.json().user).toMatchObject({ role: 'member', can_create_projects: 1 });
  const list = await app.inject({ method: 'GET', url: '/api/users', headers: { cookie: adminCookie } });
  expect(list.json().users).toEqual(expect.arrayContaining([expect.objectContaining({ username: 'creator', can_create_projects: 1 })]));
});

it('migrates version 6 users with permission disabled and preserves their role', async () => {
  getDb().exec('ALTER TABLE users DROP COLUMN can_create_projects');
  getDb().pragma('user_version = 6');
  closeDb();
  await initDb();
  expect(findUserById(member.id)).toMatchObject({ role: 'member', can_create_projects: 0 });
  expect(findUserById(admin.id)).toMatchObject({ role: 'admin', can_create_projects: 0 });
});

it('lists project owners and grants without a database round trip for each row', async()=>{
  const db=getDb();
  const add=db.prepare('INSERT INTO projects(id,name,path,owner_id) VALUES(?,?,?,?)');
  for(let i=0;i<40;i++)add.run('p'+i,'p'+i,projectPath+i,member.id);
  db.prepare("INSERT INTO project_user_access(project_id,user_id,access_level,can_session,can_terminal,session_clients,granted_by) VALUES('p1',?,'read',0,0,'[]',?)").run(member.id,admin.id);
  for(const cookie of [adminCookie,memberCookie]){
    const sql=vi.spyOn(db,'prepare');
    try{
      const result=await app.inject({url:'/api/projects',headers:{cookie}});
      const rows=result.json().projects;
      expect(rows).toHaveLength(40);
      expect(rows[0]).toMatchObject({owner:{id:member.id,username:'member'},tool_access:{access_level:'delete'}});
      expect(rows[1].tool_access.access_level).toBe(cookie===memberCookie?'read':'delete');
      expect(sql.mock.calls.filter(([s])=>/FROM users|FROM project_user_access/i.test(String(s))).length).toBeLessThan(20);
    } finally {sql.mockRestore();}
  }
});

it('rolls back project registration if the owner grant cannot be persisted',async()=>{
  const db=getDb();
  db.exec("CREATE TRIGGER reject_owner BEFORE INSERT ON project_user_access BEGIN SELECT RAISE(ABORT,'blocked'); END");
  expect((await createProject(adminCookie)).statusCode).toBe(500);
  expect(db.prepare('SELECT id FROM projects').all()).toHaveLength(0);
});

it('persists all concurrently confirmed projects in one complete config snapshot', async () => {
  const names = Array.from({length:12}, (_, i) => 'parallel-'+i);
  const responses = await Promise.all(names.map(name => {
    const path = join(projectPath, name);
    mkdirSync(path);
    return app.inject({method:'POST', url:'/api/projects', headers:{cookie:adminCookie}, payload:{name,path}});
  }));
  expect(responses.map(r=>r.statusCode)).toEqual(names.map(()=>200));
  const {projects} = JSON.parse(readFileSync(join(dirname(config.dbPath), 'projects.json'), 'utf8'));
  expect(projects.map((p:{name:string})=>p.name).sort()).toEqual(names.sort());
});

it('reports committed project changes and retries the latest snapshot without repeating registration', async () => {
  const file = join(dirname(config.dbPath), 'projects.json');
  mkdirSync(file);
  const first = await createProject(adminCookie);
  expect(first.statusCode).toBe(200);
  expect(first.json()).toMatchObject({ok:true, snapshot_warning:expect.any(String)});
  expect((await createProject(adminCookie)).statusCode).toBe(409);
  const update = await app.inject({method:'PATCH', url:'/api/projects/'+first.json().project.id,
    headers:{cookie:adminCookie}, payload:{name:'Renamed'}});
  expect(update.json()).toMatchObject({ok:true, snapshot_warning:expect.any(String)});
  rmdirSync(file);
  await vi.waitFor(() => {
    expect(JSON.parse(readFileSync(file,'utf8')).projects).toEqual([expect.objectContaining({name:'Renamed'})]);
  }, {timeout:3000});
});

it('does not reimport a stale snapshot after the last project was deleted', async () => {
  const file = join(dirname(config.dbPath), 'projects.json');
  const created = await createProject(adminCookie);
  const stale = readFileSync(file);
  unlinkSync(file);
  mkdirSync(file);
  const deleted = await app.inject({method:'DELETE', url:'/api/projects/'+created.json().project.id, headers:{cookie:adminCookie}});
  expect(deleted.json()).toMatchObject({ok:true, snapshot_warning:expect.any(String)});
  await app.close();
  rmdirSync(file);
  writeFileSync(file, stale);
  await initProjects();
  expect(getDb().prepare('SELECT id FROM projects').all()).toEqual([]);
  expect(JSON.parse(readFileSync(file,'utf8')).projects).toEqual([]);
});
