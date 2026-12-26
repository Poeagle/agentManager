import Fastify,{type FastifyInstance} from 'fastify';
import {mkdirSync,renameSync,utimesSync,symlinkSync,writeFileSync} from 'fs';
import {join} from 'path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {authHook,createUser,createSession} from '../src/auth.js';
import {tabFileDirectory} from '../src/services/tab-storage.js';
import {getDb} from '../src/db/index.js';
import {fileRoutes} from '../src/routes/files.js';
import {createTestDatabase} from './helpers/database.js';
let app:FastifyInstance,cleanup:()=>void,root:string,outside:string,cookie:string,owner:string,memberCookie:string;
beforeEach(async()=>{
 const db=createTestDatabase();cleanup=db.cleanup;root=join(db.dir,'project');outside=join(db.dir,'outside');mkdirSync(root);mkdirSync(outside);
 owner=createUser({username:'owner',password:'password1',role:'admin'}).id;cookie=`agentmanager_session=${createSession(owner)}`;
 const member=createUser({username:'member',password:'password2'}).id;memberCookie=`agentmanager_session=${createSession(member)}`;
 getDb().prepare('INSERT INTO projects(id,name,path,owner_id) VALUES (?,?,?,?)').run('project','Project',root,owner);
 app=Fastify({logger:false});app.addHook('onRequest',authHook);await app.register(fileRoutes,{prefix:'/api'});
});
afterEach(async()=>{await app.close();cleanup();});
const get=(path:string,auth=cookie)=>app.inject({url:`/api/files/stat?project_id=project&path=${encodeURIComponent(path)}`,headers:{cookie:auth}});
describe('preview path metadata',()=>{
 it('recognizes dotted directories and classifies files without reading their bytes',async()=>{
  const dir=join(root,'reports.md'),file=join(root,'binary');mkdirSync(dir);writeFileSync(file,Buffer.from([0,255,1]));expect((await get(dir)).json()).toEqual({path:dir,type:'directory'});expect((await get(file)).json()).toEqual({path:file,type:'file',version:expect.any(String)});
 });
 it('matches the read version and detects same-size atomic replacement with preserved mtime',async()=>{
  const path=join(root,'draft.md'),temp=join(root,'next.md');
  const read=async()=> (await app.inject({url:'/api/files/read?'+new URLSearchParams({path,project_id:'project'}),headers:{cookie}})).json();
  writeFileSync(path,'one');utimesSync(path,100,100);
  const before=(await get(path)).json().version;
  expect(before).toEqual(expect.any(String));
  expect(await read()).toMatchObject({version:before,content:'one'});
  writeFileSync(temp,'two');utimesSync(temp,100,100);renameSync(temp,path);
  const after=(await get(path)).json().version;
  expect(after).not.toBe(before);
  expect(await read()).toMatchObject({version:after,content:'two'});
 });
 it('exposes allowed symlinks as expandable directories',async()=>{
  mkdirSync(join(root,'reports'));symlinkSync(join(root,'reports'),join(root,'linked'));expect((await get(join(root,'linked'))).json().type).toBe('directory');const listing=await app.inject({url:`/api/files?project_id=project&path=${encodeURIComponent(root)}`,headers:{cookie}});expect(listing.json().files.find((entry:any)=>entry.name==='linked').type).toBe('directory');
 });
 it('rejects traversal and external symlinks even for administrators',async()=>{
  symlinkSync(outside,join(root,'escape'));for(const path of [outside,join(root,'..','outside'),join(root,'escape')])expect((await get(path)).statusCode).toBe(403);
 });
 it('allows unscoped authorized files while rejecting unassigned paths and private resources',async()=>{
  const path=join(outside,'external.py');writeFileSync(path,'print(42)');
  const request=(route:string,target:string,auth=cookie)=>app.inject({url:`/api${route}?path=${encodeURIComponent(target)}`,headers:{cookie:auth}});
  expect((await request('/files/stat',path)).json()).toEqual({path,type:'file',version:expect.any(String)});
  expect((await request('/files/read',path)).json().content).toBe('print(42)');
  expect((await request('/files/stat',path,memberCookie)).statusCode).toBe(403);expect((await request('/files/stat',path,'')).statusCode).toBe(401);
  const secret=join(outside,'.env');writeFileSync(secret,'secret');getDb().prepare('INSERT INTO user_shared_resources (user_id,directory,scope_path,env_file) VALUES (?,?,?,?)').run(owner,outside,outside,secret);expect((await request('/files/stat',secret)).statusCode).toBe(403);
 });
 it('accepts an authorized project path through a filesystem alias without widening scoped reads',async()=>{
  const file=join(root,'inside.py'),alias=join(outside,'project-alias');writeFileSync(file,'ok');symlinkSync(root,alias);
  const member=createUser({username:'project-member',password:'password2'}).id;getDb().prepare('UPDATE projects SET owner_id=? WHERE id=?').run(member,'project');
  const auth=`agentmanager_session=${createSession(member)}`,target=join(alias,'inside.py');
  const unscoped=await app.inject({url:`/api/files/stat?path=${encodeURIComponent(target)}`,headers:{cookie:auth}});expect(unscoped.statusCode).toBe(200);expect(unscoped.json().type).toBe('file');
  expect((await get(target,auth)).statusCode).toBe(403);
 });
 it('protects credential paths from metadata access',async()=>{
  const path=join(root,'.env');writeFileSync(path,'PRIVATE_SECRET=must-not-leak');getDb().prepare('INSERT INTO user_shared_resources (user_id,directory,scope_path,env_file) VALUES (?,?,?,?)').run(owner,root,root,path);const response=await get(path);expect(response.statusCode).toBe(403);expect(response.body).not.toContain('must-not-leak');
 });
 it('requires project access and authentication',async()=>{expect((await get(root,memberCookie)).statusCode).toBe(403);expect((await get(root,'')).statusCode).toBe(401);});
 it('distinguishes missing nested files from inaccessible project and agent paths',async()=>{
  getDb().prepare("INSERT INTO sessions(id,project_id,task,status,mode,cli_type,created_by_user_id) VALUES ('report','project','Report','running','session','codex',?)").run(owner);
  const artifacts=tabFileDirectory('report','artifacts',true);
  for(const directory of [root,artifacts]){
    const target=join(directory,'artifacts','nested','report.xlsx');
    expect((await get(target,memberCookie)).statusCode).toBe(403);
    expect((await get(target)).statusCode).toBe(404);
    symlinkSync(outside,join(directory,'escape'));
    symlinkSync(join(outside,'missing'),join(directory,'dangling'));
    for(const name of ['escape','dangling']){
      expect((await get(join(directory,name,'absent','report.xlsx'))).statusCode).toBe(403);
    }
  }
  const file=join(artifacts,'report.xlsx');
  writeFileSync(file,'report');
  expect((await get(file)).json()).toEqual({path:file,type:'file',version:expect.any(String)});
  expect((await get(file,memberCookie)).statusCode).toBe(403);
 });
 it('keeps missing descendants of a restricted nested project private',async()=>{
  const member=createUser({username:'outer-owner',password:'password2'}).id;
  const auth='agentmanager_session='+createSession(member);
  getDb().prepare('UPDATE projects SET owner_id=? WHERE id=?').run(member,'project');
  const nested=join(root,'restricted');mkdirSync(nested);
  getDb().prepare('INSERT INTO projects(id,name,path,owner_id) VALUES (?,?,?,?)').run('nested','Nested',nested,owner);
  expect((await get(join(root,'artifacts','missing.pdf'),auth)).statusCode).toBe(404);
  expect((await get(join(nested,'artifacts','missing.pdf'),auth)).statusCode).toBe(403);
 });
 it('reports missing paths',async()=>{expect((await get(join(root,'gone'))).statusCode).toBe(404);expect((await get('')).statusCode).toBe(400);});
});
it('indexes the whole owned agent directory across pages, excluding hidden files, links and other agents',async()=>{
  getDb().prepare("INSERT INTO sessions(id,project_id,task,status,mode,cli_type,created_by_user_id) VALUES ('archive','project','Report','running','session','codex',?)").run(owner);
  const dir=tabFileDirectory('archive','artifacts',true);
  mkdirSync(join(dir,'2026'));
  writeFileSync(join(dir,'2026','验收.md'),'yes');
  for(let i=0;i<257;i++)writeFileSync(join(dir,i+'.md'),'ok');
  writeFileSync(join(dir,'.secret'),'no');
  symlinkSync(outside,join(dir,'alias'));
  symlinkSync(join(dir,'0.md'),join(dir,'copy'));
  const list=(directory='',offset=0,auth=cookie)=>app.inject({url:'/api/files/artifacts',query:{session_id:'archive',directory,offset:String(offset)},headers:{cookie:auth}});
  expect((await list('',0,memberCookie)).statusCode).toBe(403);
  expect((await list('..')).statusCode).toBe(400);
  expect((await list('alias')).statusCode).toBe(403);
  const a=(await list()).json(),b=(await list('',a.next_offset)).json();
  expect([...a.files,...b.files]).toHaveLength(257);
  expect([...a.directories,...b.directories]).toEqual(['2026']);
  expect((await list('2026')).json().files).toMatchObject([{name:'验收.md',size:3,modified:expect.any(String)}]);
});
