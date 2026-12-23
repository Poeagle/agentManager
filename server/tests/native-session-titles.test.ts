import Database from 'better-sqlite3';
import {beforeEach,afterEach,it,expect} from 'vitest';
import {createTestDatabase} from './helpers/database.js';
import {getDb} from '../src/db/index.js';
import {rememberCodexTitle} from '../src/services/agents/codex/thread-title.js';
import {nativeSessionTitle} from '../src/services/native-session-titles.js';
let fixture:ReturnType<typeof createTestDatabase>;beforeEach(()=>{fixture=createTestDatabase();const db=getDb();db.prepare("INSERT INTO sessions(id,task,cli_type,codex_session_id,agent_environment_id) VALUES('a','Terminal','codex','same','one'),('b','Terminal','codex','same','two')").run();});afterEach(()=>fixture.cleanup());
it('scopes a native title to its engine and persists subsequent generated names',()=>{
 rememberCodexTitle('same','First title','one');expect(nativeSessionTitle('a')).toBe('First title');expect(nativeSessionTitle('b')).toBeNull();rememberCodexTitle('same','New title','one');expect(nativeSessionTitle('a')).toBe('New title');rememberCodexTitle('same',' ','one');expect(nativeSessionTitle('a')).toBe('New title');
});
it('presents generated titles while preserving explicit user labels',async()=>{
 const {sessionPresenter}=await import('../src/services/session-labels.js');const db=getDb();db.prepare("INSERT INTO users(id,username,password_hash) VALUES('viewer','viewer','fixture')").run();db.prepare("INSERT INTO projects(id,name,path) VALUES('p','P','/fixture')").run();db.prepare("UPDATE sessions SET project_id='p' WHERE id='a'").run();rememberCodexTitle('same','Generated','one');
 db.prepare('INSERT INTO user_ui_state(user_id,key,value) VALUES(?,?,?)').run('viewer','project:p',JSON.stringify({terminalInstances:[{id:'a',label:'Session 1'}]}));const session={id:'a',project_id:'p',task:'Terminal'};expect(sessionPresenter('viewer')(session)).toMatchObject({native_title:'Generated',display_name:'Generated'});
 db.prepare('UPDATE user_ui_state SET value=?').run(JSON.stringify({terminalInstances:[{id:'a',label:'Session 1',customLabel:'My own name'}]}));expect(sessionPresenter('viewer')(session)).toMatchObject({native_title:'Generated',display_name:'My own name'});
});
it('supports a Codex API-provider environment without overwriting another engine title',()=>{
 const db=getDb();db.prepare("INSERT INTO sessions(id,task,cli_type,codex_session_id,agent_environment_id) VALUES('api','Terminal','codex','same','provider:api')").run();rememberCodexTitle('same','API generated title','provider:api');expect(nativeSessionTitle('api')).toBe('API generated title');expect(nativeSessionTitle('a')).toBeNull();expect(nativeSessionTitle('b')).toBeNull();
});

it('uses a neutral fallback for old automatic placeholders and keeps intentional tab names',async()=>{
 const {sessionPresenter}=await import('../src/services/session-labels.js');
 rememberCodexTitle('same','新会话','one');
 expect(sessionPresenter('viewer')({id:'a',task:'新会话',mode:'session'})).toMatchObject({native_title:null,tab_name:'工作会话'});
 const db=getDb();
 db.prepare("INSERT INTO users(id,username,password_hash) VALUES('viewer','viewer','fixture')").run();
 db.prepare("INSERT INTO projects(id,name,path) VALUES('p','P','/fixture')").run();
 db.prepare('INSERT INTO user_ui_state(user_id,key,value) VALUES(?,?,?)').run('viewer','project:p',
   JSON.stringify({terminalInstances:[{id:'a',label:'新会话',customLabel:'新会话'}]}));
 expect(sessionPresenter('viewer')({id:'a',project_id:'p',task:'新会话'}).tab_name).toBe('新会话');
});

it('keeps the Engine callback alive while a background writer owns SQLite, then accepts the next title',()=>{
 const db=getDb();
 rememberCodexTitle('same','Before replay','one');
 const writer=new Database(fixture.path);
 const timeout=db.pragma('busy_timeout',{simple:true});
 try{
  db.pragma('busy_timeout = 0');
  writer.exec('BEGIN IMMEDIATE');
  expect(()=>rememberCodexTitle('same','Before replay','one')).not.toThrow();
  expect(()=>rememberCodexTitle('same','During replay','one')).not.toThrow();
  expect(nativeSessionTitle('a')).toBe('Before replay');
 }finally{
  writer.close();
  db.pragma('busy_timeout = '+timeout);
 }
 rememberCodexTitle('same','After replay','one');
 expect(nativeSessionTitle('a')).toBe('After replay');
 expect(nativeSessionTitle('b')).toBeNull();
});
