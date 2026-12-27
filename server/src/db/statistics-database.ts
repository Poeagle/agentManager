import type Database from 'better-sqlite3';
import {randomUUID} from 'node:crypto';
import {closeSync,fsyncSync,lstatSync,openSync,unlinkSync} from 'node:fs';
import {dirname} from 'node:path';

export const splitVersion=42;
const attached=new WeakSet<Database.Database>();
export const hasStatisticsDatabase=(db:Database.Database)=>attached.has(db);
const tables=[
  'session_statistics_sources','statistics_templates','statistics_segments','statistics_receipts',
  'statistics_messages','statistics_native_parents','session_statistics_identities','session_statistics_models',
  'session_statistics_cache_drops','statistics_input_attempts','session_statistics_events','session_tab_usage_sources',
  'statistics_inventory','statistics_attribution','statistics_report_versions','provider_usage_hours',
  'statistics_daily','statistics_day_changes',
];
const views=['statistics_request_details','statistics_message_details','session_statistics_requests','session_statistics_items'];
const pathFor=(db:Database.Database,id:string)=>db.name+'.statistics-'+id+'.db';
function sync(path:string){
  const fd=openSync(path,'r');
  try{fsyncSync(fd);}finally{closeSync(fd);}
}

export function attachStatistics(db:Database.Database){
  if(hasStatisticsDatabase(db)||db.pragma('user_version',{simple:true})!==splitVersion)return;
  const id=db.prepare('SELECT id FROM main.statistics_database').pluck().get();
  if(typeof id!=='string'||!/^([0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12})$/.test(id))throw Error('Invalid statistics database reference');
  const path=pathFor(db,id);
  if(!lstatSync(path).isFile())throw Error('Expected a regular statistics database');
  db.prepare('ATTACH DATABASE ? AS usage').run(path);
  if(db.pragma('usage.user_version',{simple:true})!==splitVersion||
    db.prepare('SELECT id FROM usage.statistics_database').pluck().get()!==id)
    throw Error('Mismatched statistics database');
  if(!db.readonly)db.pragma('usage.synchronous=NORMAL');
  attached.add(db);
}

// Run only on a new, unpublished database or an exclusively locked v41
// installation with a verified backup. Publish the side file durably BEFORE
// committing the main reference. No cross-file atomic WAL commit is assumed.
export function splitStatistics(db:Database.Database){
  if(db.pragma('user_version',{simple:true})!==41)throw Error('Expected a v41 database');
  const id=randomUUID(),stats=pathFor(db,id);
  const schema=db.prepare("SELECT type,name,tbl_name,sql FROM main.sqlite_schema WHERE sql IS NOT NULL ORDER BY rowid").all() as
    {type:string;name:string;tbl_name:string;sql:string}[];
  const objects=schema.filter(obj=>tables.includes(obj.tbl_name)||views.includes(obj.tbl_name));
  const names=new Set(objects.map(obj=>obj.name));
  if([...tables,...views].some(name=>!names.has(name)))throw Error('Incomplete statistics schema');
  const ddl=(row:typeof objects[number])=>{
    const match=/^CREATE (?:UNIQUE )?(?:TABLE|VIEW|INDEX|TRIGGER) /i.exec(row.sql);
    if(!match)throw Error('Unsupported statistics schema');
    db.prepare(match[0]+'usage.'+row.sql.slice(match[0].length)).run();
  };
  closeSync(openSync(stats,'wx',0o600));
  let linked=false,published=false;
  const foreignKeys=db.pragma('foreign_keys',{simple:true});
  try{
    db.prepare('ATTACH DATABASE ? AS usage').run(stats);
    linked=true;
    db.pragma('foreign_keys=OFF');
    db.pragma('usage.synchronous=FULL');
    db.pragma('usage.journal_mode=DELETE');
    db.transaction(()=>{
      for(const row of objects)if(row.type==='table')ddl(row);
      for(const name of tables){
        const columns=db.prepare("SELECT name FROM pragma_table_info(?,'main') ORDER BY cid").pluck().all(name) as string[];
        const fields=columns.map(c=>'"'+c.replaceAll('"','""')+'"').join(',');
        const {changes}=db.prepare('INSERT INTO usage.'+name+'('+fields+') SELECT '+fields+' FROM main.'+name).run();
        const count=(schema:string)=>db.prepare('SELECT count(*) FROM '+schema+'.'+name).pluck().get();
        if(count('main')!==changes||count('usage')!==changes)throw Error('Statistics row count mismatch in '+name);
      }
      // Build write triggers last so incremental aggregates are not replayed.
      for(const row of objects)if(row.type!=='table')ddl(row);
      db.exec('CREATE TABLE usage.statistics_database(id TEXT PRIMARY KEY)');
      db.prepare('INSERT INTO usage.statistics_database VALUES(?)').run(id);
      db.pragma('usage.user_version='+splitVersion);
    })();
    if(db.pragma('usage.quick_check',{simple:true})!=='ok'||db.pragma('usage.foreign_key_check',{simple:true})!==undefined)
      throw Error('Statistics database verification failed');
    if(db.pragma('usage.journal_mode=WAL',{simple:true})!=='wal')throw Error('Statistics WAL unavailable');
    sync(stats);
    if(process.platform!=='win32')sync(dirname(stats));
    db.pragma('synchronous=FULL');
    db.transaction(()=>{
      for(const name of views)db.exec('DROP VIEW main.'+name);
      for(const name of tables.slice().reverse())db.exec('DROP TABLE main.'+name);
      db.exec('CREATE TABLE main.statistics_database(id TEXT PRIMARY KEY)');
      db.prepare('INSERT INTO main.statistics_database VALUES(?)').run(id);
      if(db.pragma('main.foreign_key_check',{simple:true})!==undefined)throw Error('Main database verification failed');
      db.pragma('main.user_version='+splitVersion);
    })();
    published=true;
    attached.add(db);
    db.pragma('usage.synchronous=NORMAL');
    return stats;
  } finally {
    if(!published&&db.pragma('user_version',{simple:true})===41){
      if(linked)db.exec('DETACH DATABASE usage');
      unlinkSync(stats);
    }
    db.pragma('synchronous=NORMAL');
    db.pragma('foreign_keys='+(foreignKeys?'ON':'OFF'));
  }
}
