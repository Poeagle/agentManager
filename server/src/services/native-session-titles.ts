import {broadcastEphemeral} from './event-store.js';
import {getDb} from '../db/index.js';
export function initNativeSessionTitles(){getDb().exec('CREATE TABLE IF NOT EXISTS session_native_titles(session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,title TEXT NOT NULL)');}
export function saveNativeSessionTitle(sessionId:string,value:unknown){
 if(typeof value!=='string')return;
 const title=value.trim().replace(/[\r\n\t]+/g,' ').slice(0,160);
 if(!title)return;
 const db=getDb();
 try {
  if(nativeSessionTitle(sessionId)===title)return;
  initNativeSessionTitles();
  const result=db.prepare(`INSERT INTO session_native_titles(session_id,title) VALUES(?,?)
    ON CONFLICT(session_id) DO UPDATE SET title=excluded.title WHERE title<>excluded.title`).run(sessionId,title);
  if(!result.changes)return;
 } catch(error) {
  // Title snapshots are replayed on the next Engine update. Contention with
  // a statistics writer must not abort the socket callback or shut down the server.
  const code=(error as {code?:string})?.code;
  if(code==='SQLITE_BUSY'||code?.startsWith('SQLITE_BUSY_'))return;
  throw error;
 }
 const session=db.prepare('SELECT project_id FROM sessions WHERE id=?').get(sessionId) as {project_id:string|null}|undefined;
 broadcastEphemeral({type:'session.title',session_id:sessionId,...session?.project_id?{project_id:session.project_id}:{},data:{title}});
}
export function nativeSessionTitleLookup() {
 const db = getDb();
 const titles = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_native_titles'").get()
   ? db.prepare('SELECT title FROM session_native_titles WHERE session_id=?') : undefined;
 return (sessionId:string) => (titles?.get(sessionId) as {title:string}|undefined)?.title ?? null;
}
export function nativeSessionTitle(sessionId:string){
 return nativeSessionTitleLookup()(sessionId);
}
