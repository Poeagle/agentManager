import type Database from 'better-sqlite3';

type SchemaRow={type:string;name:string;rootpage:number;tbl_name:string;sql:string};
function schemaObjects(db:Database.Database) {
  const rows=db.prepare(`SELECT type,name,tbl_name,rootpage,sql FROM sqlite_schema
    WHERE type IN ('table','index','trigger') AND name NOT GLOB 'sqlite_*'`).all() as SchemaRow[];
  return new Map(rows.map(row=>[row.type+':'+row.name,row]));
}

// Only inspect the previous committed catalog if DDL actually ran. The WAL
// writer owns the transaction until validation succeeds or rolls back.
export function affectedChildren(db:Database.Database,original:Database.Database) {
  const before=schemaObjects(original),after=schemaObjects(db);
  const parents=new Set<string>();
  const children=new Set<string>();
  const columns=(conn:Database.Database,table:string)=>conn.prepare(
    'SELECT name,type,"notnull",dflt_value,pk,hidden FROM pragma_table_xinfo(?) ORDER BY cid').all(table);
  const keys=(conn:Database.Database,table:string)=>conn.prepare(
    'SELECT * FROM pragma_foreign_key_list(?) ORDER BY id,seq').all(table);
  for(const [key,row] of before){
    const next=after.get(key);
    if(row.type==='index' && (!next||row.sql!==next.sql))throw Error('Replacing indexes requires a full migration');
    if(row.type!=='table')continue;
    if(!next || next.rootpage!==row.rootpage)throw Error('Table rebuild requires a full migration');
    if(next.sql===row.sql)continue;
    const old=columns(original,row.name),current=columns(db,row.name);
    if(current.length<=old.length || JSON.stringify(old)!==JSON.stringify(current.slice(0,old.length)))
      throw Error('Unplanned table rewrite during additive migration');
    if(JSON.stringify(keys(original,row.name))!==JSON.stringify(keys(db,row.name)))children.add(row.name);
  }
  const unique=db.prepare('SELECT 1 FROM pragma_index_list(?) WHERE name=? AND "unique"=1 AND partial=0');
  for(const [key,row] of after){
    if(before.has(key))continue;
    if(row.type==='table'||(row.type==='index' && unique.get(row.tbl_name,row.name)))
      parents.add(row.tbl_name.toLowerCase());
    if(row.type==='trigger' && row.name.startsWith('sessions_agent_identity_'))children.add('sessions');
  }
  if(parents.size){
    // SQLite checks foreign keys from the child side. Restoring a parent or
    // its unique key can expose orphans in otherwise untouched children.
    const edges=db.prepare(`SELECT s.name AS child,f."table" AS parent FROM sqlite_schema s
      JOIN pragma_foreign_key_list(s.name) f WHERE s.type='table'`).all() as {child:string;parent:string}[];
    for(const {child,parent} of edges){
      if(!before.has('table:'+child)||parents.has(parent.toLowerCase()))children.add(child);
    }
  }
  return [...children].sort();
}

export function validateReferences(db:Database.Database,tables:'all'|string[]){
  // Stop at the first violation instead of materializing every failing row.
  if(tables==='all'){
    if(db.prepare('PRAGMA foreign_key_check').get())throw Error('Foreign key validation failed after migration');
  }else if(tables.length){
    const invalid=db.prepare('SELECT 1 FROM pragma_foreign_key_check(?) LIMIT 1');
    for(const table of tables)if(invalid.get(table))throw Error('Foreign key validation failed after repair');
  }
}
