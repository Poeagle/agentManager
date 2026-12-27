import type Database from 'better-sqlite3';
import {randomUUID} from 'node:crypto';
import {closeSync,fsyncSync,lstatSync,openSync,unlinkSync} from 'node:fs';
import {dirname} from 'node:path';

export const splitVersion=42;
export const shardVersion=43;
const partitions=new WeakMap<Database.Database,string[]>();
export const hasStatisticsDatabase=(db:Database.Database)=>partitions.has(db);
export const statisticsSchemas=(db:Database.Database)=>partitions.get(db)??['main'];
export function checkShardCount(count:number){
  if(![1,2,4,8].includes(count))throw Error('Expected 1, 2, 4 or 8 statistics writers');
}
// The source is already a stable, uniformly distributed digest. Keep this
// function identical for offline routing, the queue and every SQL writer.
export function statisticsIndex(source:string,count:number){
  return count===1||!source?0:(parseInt(source.slice(-8),16)>>>0)%count;
}
export function statisticsSchema(db:Database.Database,source:string){
  const schemas=statisticsSchemas(db);
  return schemas[statisticsIndex(source,schemas.length)];
}
export function perSource<T>(db:Database.Database,prepare:(schema:string)=>T){
  const statements=statisticsSchemas(db).map(prepare);
  return (source:string)=>statements[statisticsIndex(source,statements.length)];
}
// Keep cursor order for paged price repairs. A transaction reserves one
// writer before looking up prices and never holds it across shard boundaries.
export function writeStatisticsRows<T extends {source:string}>(
  db:Database.Database, rows:readonly T[], apply:(rows:readonly T[])=>void,
){
  const commit=db.transaction((schema:string,group:readonly T[])=>{
    db.exec(`UPDATE ${schema}.session_statistics_sources SET revision=revision WHERE 0`);
    apply(group);
  });
  for(let start=0;start<rows.length;){
    const schema=statisticsSchema(db,rows[start].source);
    let end=start+1;
    while(end<rows.length&&statisticsSchema(db,rows[end].source)===schema)end++;
    commit(schema,rows.slice(start,end));
    start=end;
  }
}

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
const schemaName=(i:number,n:number)=>n===1?'usage':'usage'+i;
const validId=(id:unknown):id is string=>typeof id==='string'&&/^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id);

// Cross-source reports see a disjoint union. Only template and segment
// references are local integers; namespace them without changing stored IDs.
// Source-specific writes always target a physical database, never this view.
export function statisticsLocalId(column:string,index:number,count:number){
  return count===1?column:`(${column}*8+${index})`;
}
function installViews(db:Database.Database,schemas:string[]){
  if(schemas.length===1)return;
  for(const table of [...tables,...views]){
    if(table==='statistics_inventory')continue; // Singleton in usage0.
    const localKey=table==='statistics_templates'||table==='statistics_segments'?'id'
      :['statistics_receipts','statistics_request_details','statistics_daily'].includes(table)?'template'
      :['statistics_messages','statistics_message_details'].includes(table)?'segment':null;
    const names=localKey?db.prepare("SELECT name FROM pragma_table_xinfo(?,'usage0') ORDER BY cid").pluck().all(table) as string[]:[];
    const union=schemas.map((schema,i)=>{
      const fields=localKey?names.map(n=>n===localKey?`${statisticsLocalId(n,i,schemas.length)} AS ${n}`:`"${n}"`).join(','):'*';
      return `SELECT ${fields} FROM ${schema}.${table}`;
    });
    db.exec(`CREATE TEMP VIEW ${table} AS ${union.join(' UNION ALL ')}`);
  }
}

export function attachStatistics(db:Database.Database){
  if(hasStatisticsDatabase(db))return;
  const version=db.pragma('user_version',{simple:true});
  if(version!==splitVersion&&version!==shardVersion)return;
  const ids=db.prepare('SELECT id FROM main.statistics_database'+(version===shardVersion?' ORDER BY shard':'')).pluck().all();
  const n=ids.length;
  checkShardCount(n);
  if((n===1)!==(version===splitVersion)||new Set(ids).size!==n)throw Error('Incomplete statistics manifest');
  const schemas=ids.map((id,i)=>{
    if(!validId(id))throw Error('Invalid statistics database reference');
    const path=pathFor(db,id),schema=schemaName(i,n);
    if(!lstatSync(path).isFile())throw Error('Expected a regular statistics database');
    db.prepare('ATTACH DATABASE ? AS '+schema).run(path);
    const row=db.prepare('SELECT * FROM '+schema+'.statistics_database').get() as {id:string;shard:number;total:number};
    if(db.pragma(schema+'.user_version',{simple:true})!==version||row?.id!==id||
      (n>1&&(row.shard!==i||row.total!==n)))throw Error('Mismatched statistics database');
    if(!db.readonly)db.pragma(schema+'.synchronous=NORMAL');
    return schema;
  });
  installViews(db,schemas);
  partitions.set(db,schemas);
}

// Run only on an unpublished database or an exclusively locked installation
// with a verified backup. No cross-file atomic WAL commit is assumed.
export function splitStatistics(db:Database.Database,count=1){
  checkShardCount(count);
  const from=db.pragma('user_version',{simple:true});
  if(from!==41&&!(from===splitVersion&&count>1&&hasStatisticsDatabase(db)))throw Error('Expected v41 or paired v42');
  const src=from===41?'main':'usage';
  const version=count===1?splitVersion:shardVersion;
  const files=Array.from({length:count},(_,i)=>{
    const id=randomUUID();
    return {id,path:pathFor(db,id),schema:schemaName(i,count)};
  });
  const schema=db.prepare(`SELECT type,name,tbl_name,sql FROM ${src}.sqlite_schema WHERE sql IS NOT NULL ORDER BY rowid`).all() as
    {type:string;name:string;tbl_name:string;sql:string}[];
  const objects=schema.filter(obj=>tables.includes(obj.tbl_name)||views.includes(obj.tbl_name));
  const names=new Set(objects.map(obj=>obj.name));
  if([...tables,...views].some(name=>!names.has(name)))throw Error('Incomplete statistics schema');
  const created:string[]=[],linked:string[]=[];
  const foreignKeys=db.pragma('foreign_keys',{simple:true});
  const totals=new Map<string,number>();
  const copied=new Map<string,number>();
  if(count>1)db.function('statistics_partition',{deterministic:true},(source:string)=>statisticsIndex(source,count));
  try{
    db.pragma('foreign_keys=OFF');
    for(const [i,{id,path,schema:dest}] of files.entries()){
      closeSync(openSync(path,'wx',0o600));
      created.push(path);
      db.prepare('ATTACH DATABASE ? AS '+dest).run(path);
      linked.push(dest);
      db.pragma(dest+'.synchronous=FULL');
      db.pragma(dest+'.journal_mode=DELETE');
      const ddl=(row:typeof objects[number])=>{
        const match=/^CREATE (?:UNIQUE )?(?:TABLE|VIEW|INDEX|TRIGGER) /i.exec(row.sql);
        if(!match)throw Error('Unsupported statistics schema');
        db.prepare(match[0]+dest+'.'+row.sql.slice(match[0].length)).run();
      };
      db.transaction(()=>{
        for(const row of objects)if(row.type==='table')ddl(row);
        for(const table of tables){
          const fields=db.prepare('SELECT name FROM pragma_table_info(?,?) ORDER BY cid').pluck().all(table,src)
            .map(n=>'"'+String(n).replaceAll('"','""')+'"').join(',');
          const rows=(s:string)=>db.prepare(`SELECT count(*) FROM ${s}.${table}`).pluck().get() as number;
          if(i===0)totals.set(table,rows(src));
          // Templates are tiny immutable dictionaries; large segment blobs
          // are copied only if a local message actually references them.
          let where='';
          if(count>1){
            if(table==='statistics_inventory')where=i?' WHERE 0':'';
            else if(table==='statistics_segments')where=` WHERE id IN (SELECT segment FROM ${src}.statistics_messages WHERE segment IS NOT NULL AND statistics_partition(source)=${i})`;
            else if(table!=='statistics_templates')where=' WHERE statistics_partition(source)='+i;
          }
          const {changes}=db.prepare(`INSERT INTO ${dest}.${table}(${fields}) SELECT ${fields} FROM ${src}.${table}${where}`).run();
          if(rows(dest)!==changes)throw Error('Statistics row count mismatch in '+table);
          copied.set(table,(copied.get(table)??0)+changes);
        }
        for(const row of objects)if(row.type!=='table')ddl(row);
        if(count===1){
          db.exec(`CREATE TABLE ${dest}.statistics_database(id TEXT PRIMARY KEY)`);
          db.prepare(`INSERT INTO ${dest}.statistics_database VALUES(?)`).run(id);
        }else{
          db.exec(`CREATE TABLE ${dest}.statistics_database(id TEXT PRIMARY KEY,shard INTEGER,total INTEGER)`);
          db.prepare(`INSERT INTO ${dest}.statistics_database VALUES(?,?,?)`).run(id,i,count);
        }
        db.pragma(dest+'.user_version='+version);
      })();
      if(db.pragma(dest+'.quick_check',{simple:true})!=='ok'||db.pragma(dest+'.foreign_key_check',{simple:true})!==undefined)
        throw Error('Statistics database verification failed');
      if(db.pragma(dest+'.journal_mode=WAL',{simple:true})!=='wal')throw Error('Statistics WAL unavailable');
      sync(path);
      db.pragma(dest+'.synchronous=NORMAL');
    }
    for(const [name,total] of totals){
      if(name==='statistics_segments'&&count>1)continue; // Verified by local foreign keys.
      if(copied.get(name)!==total*(name==='statistics_templates'?count:1))throw Error('Incomplete statistics copy: '+name);
    }
    if(process.platform!=='win32')sync(dirname(db.name));
    db.pragma('main.synchronous=FULL');
    db.transaction(()=>{
      if(from===41){
        for(const name of views)db.exec('DROP VIEW main.'+name);
        for(const name of tables.slice().reverse())db.exec('DROP TABLE main.'+name);
      }else db.exec('DROP TABLE main.statistics_database');
      if(count===1){
        db.exec('CREATE TABLE main.statistics_database(id TEXT PRIMARY KEY)');
        db.prepare('INSERT INTO main.statistics_database VALUES(?)').run(files[0].id);
      }else{
        db.exec('CREATE TABLE main.statistics_database(id TEXT UNIQUE NOT NULL,shard INTEGER PRIMARY KEY)');
        files.forEach(({id},i)=>db.prepare('INSERT INTO main.statistics_database VALUES(?,?)').run(id,i));
      }
      if(db.pragma('main.foreign_key_check',{simple:true})!==undefined)throw Error('Main database verification failed');
      db.pragma('main.user_version='+version);
    })();
    if(from===splitVersion)db.exec('DETACH DATABASE usage');
    installViews(db,linked);
    partitions.set(db,linked);
    return files[0].path;
  } finally {
    if(db.pragma('user_version',{simple:true})===from){
      for(const schema of linked)db.exec('DETACH DATABASE '+schema);
      for(const path of created)unlinkSync(path);
    }
    db.pragma('main.synchronous=NORMAL');
    db.pragma('foreign_keys='+(foreignKeys?'ON':'OFF'));
  }
}
