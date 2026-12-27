import {join} from 'node:path';
import {accountIndex} from '../../../db/account-index.js';
import Database from 'better-sqlite3';
import {createHash} from 'node:crypto';
import {closeSync, constants, fstatSync, openSync, unlinkSync} from 'node:fs';
import {tokenColumns} from '../../../db/statistics-storage.js';
import {createUsageStorage} from './usage-storage.js';
import {usageAggregateKey,type MatchedUsage} from './usage-time-migration.js';
import {projectedUsageAggregates} from './usage-aggregates.js';

export class ReplayFailure extends Error {}

type Receipt = {
  previous_day?:string; previously_seen?:boolean; before_baseline?:boolean;
  key:string; day:string; cwd:string; model:string|null; tier:string|null; provider?:string;
  hour:string; at?:string; session?:string; turn?:string; legacy_key?:string; request_key?:string;
  tokens:Record<string,number|null>; echo_tokens?:Record<string,number|null>;
};

// A private SQLite file survives worker interruption. Only complete pages and
// their byte cursors are durable. Never attach it while waiting for remote IO.
export function openUsageReplay(db:Database.Database, account:string, signature:string, timezone:string) {
  const digest=(s:string)=>createHash('sha256').update(s).digest('hex');
  const ram=accountIndex(db.name);
  const path=ram?join(ram,'replay-'+digest(account)):db.name+'.usage-replay-'+digest(account);
  const fd=openSync(path,constants.O_CREAT|constants.O_RDWR|constants.O_NOFOLLOW,0o600);
  try {
    const stat=fstatSync(fd);
    if(!stat.isFile() || stat.nlink!==1 || (stat.mode&0o077)!==0 || stat.uid!==process.getuid?.())throw Error('Invalid stage');
  } finally {closeSync(fd);}
  const stage=new Database(path);
  let attached=false;
  try {
    createUsageStorage(stage);
    stage.exec(`CREATE TABLE IF NOT EXISTS codex_usage_ledger(account TEXT PRIMARY KEY,timezone TEXT,signature TEXT);
      CREATE TABLE IF NOT EXISTS cursors(id TEXT PRIMARY KEY,data TEXT);
      CREATE TABLE IF NOT EXISTS matches(k TEXT PRIMARY KEY,data TEXT) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS echoes(id BLOB PRIMARY KEY,data TEXT) WITHOUT ROWID`);
    if(!stage.prepare('SELECT 1 FROM codex_usage_ledger WHERE account=? AND signature=?').get(account,digest(signature))){
      stage.transaction(()=>{
        stage.exec('DELETE FROM codex_usage_records; DELETE FROM cursors; DELETE FROM matches; DELETE FROM echoes; DELETE FROM codex_usage_ledger');
        stage.prepare('INSERT INTO codex_usage_ledger VALUES(?,?,?)').run(account,timezone,digest(signature));
      })();
    }
    const checkpoints:Record<string,unknown> = Object.fromEntries(
      (stage.prepare('SELECT id,data FROM cursors').all() as {id:string;data:string}[]).map(row=>[row.id,JSON.parse(row.data)]));
    const save=stage.prepare('INSERT OR REPLACE INTO cursors VALUES(?,?)');
    const record=stage.prepare(`INSERT OR IGNORE INTO codex_usage_records
      (account,event_id,seen_day,timezone,day,cwd,model,tier,provider,hour,at,${tokenColumns},metadata,legacy_key,request_key,expanded)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,${tokenColumns.map(()=>'?')},?,?,?,1)`);
    const counters=stage.prepare('SELECT '+tokenColumns.join(',')+' FROM codex_usage_records WHERE account=? AND event_id=?');
    const readMatch=stage.prepare('SELECT data FROM matches WHERE k=?').pluck();
    const saveMatch=stage.prepare('INSERT OR REPLACE INTO matches VALUES(?,?)');
    const echo=stage.prepare('INSERT INTO echoes VALUES(?,?)');
    const hash=(key?:string)=>key?Buffer.from(key,'hex'):null;
    return {
      checkpoints,
      append(events:Receipt[], cursors:[string,unknown][], ids:string[], invalidated:boolean){stage.transaction(()=>{
        const live=new Set(ids);
        if(invalidated || !Array.isArray(ids) || live.size>20000 || Object.keys(checkpoints).some(id=>!live.has(id)) ||
          cursors.some(([id])=>!live.has(id))) throw new ReplayFailure('扫描中断 · 文件被替换或移除');
        for(const event of events){
          const id=hash(event.key);
          const result=record.run(account,id,event.day,timezone,event.day,event.cwd,event.model||null,event.tier||null,
            event.provider||null,event.hour,event.at??null,...tokenColumns.map(k=>event.tokens[k]),
            JSON.stringify({cache_write_input_tokens:event.tokens.cache_write_input_tokens,_timezone:timezone,_turn:event.turn?.slice(0,200)??null,_session:typeof event.session==='string'?event.session.slice(0,200):null}),
            hash(event.legacy_key),hash(event.request_key));
          if(!result.changes&&event.request_key===event.key){
            const saved=counters.get(account,id) as Record<string,number|null>;
            if(tokenColumns.some(k=>saved[k]!=null&&event.tokens[k]!=null&&saved[k]!==event.tokens[k]))
              throw new ReplayFailure('历史请求的 Token 计数冲突');
          }
          if(result.changes && event.previous_day && (event.previously_seen || event.before_baseline)){
            const legacy=!event.previously_seen;
            const tokens=event.echo_tokens && event.key!==event.request_key ? event.echo_tokens : event.tokens;
            const row={day:event.previous_day,cwd:event.cwd,model:event.model,tier:event.tier,legacy,requests:1,tokens:{...tokens}};
            const key=usageAggregateKey(row,legacy);
            const prior=readMatch.get(key) as string|undefined;
            if(prior){
              const previous=JSON.parse(prior) as MatchedUsage;
              row.requests+=previous.requests;
              for(const k of tokenColumns)row.tokens[k]=tokens[k]==null||previous.tokens[k]==null?null:tokens[k]!+previous.tokens[k]!;
            }
            saveMatch.run(key,JSON.stringify(row));
          }
          if(result.changes && event.echo_tokens && event.request_key)echo.run(id,JSON.stringify(event.echo_tokens));
        }
        for(const [id,value] of cursors){save.run(id,JSON.stringify(value));checkpoints[id]=value;}
      })();},
      prepare(){
        const rows=projectedUsageAggregates(account,null,null,stage);
        db.prepare('ATTACH DATABASE ? AS usage_stage').run(path);
        attached=true;
        return rows;
      },
      matches():MatchedUsage[]{
        return (stage.prepare('SELECT data FROM matches').pluck().all() as string[]).map(data=>JSON.parse(data));
      },
      publish(){
        db.prepare('INSERT OR REPLACE INTO '+(ram?'codex_usage_live':'codex_usage_records')+' SELECT * FROM usage_stage.codex_usage_records WHERE account=?').run(account);
      },
      close(discard:boolean){
        try {if(attached)db.exec('DETACH DATABASE usage_stage');}
        finally {stage.close();}
        if(discard)unlinkSync(path);
      }
    };
  }catch(error){stage.close();throw error;}
}
