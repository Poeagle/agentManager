import Database from 'better-sqlite3';

// Large merges need a second pass over ambiguous aliases. Keep small reports
// in memory and spill larger indexes to a private SQLite temporary database.
// Values are snapshots. Call set again after modifying a retrieved object.
export class UsageIndex<T> {
  private memory=new Map<string,T>();
  private disk?:Database.Database;
  private read?:Database.Statement;
  private write?:Database.Statement;

  set(key:string,value:T){
    if(!this.disk && this.memory.size<32768){this.memory.set(key,value);return;}
    if(!this.disk){
      const db=this.disk=new Database('');
      db.exec('PRAGMA journal_mode=OFF; PRAGMA cache_size=-4096; CREATE TABLE entries(k TEXT PRIMARY KEY,v TEXT) WITHOUT ROWID; BEGIN');
      this.read=db.prepare('SELECT v FROM entries WHERE k=?').pluck();
      this.write=db.prepare('INSERT OR REPLACE INTO entries VALUES(?,?)');
      for(const [k,v] of this.memory)this.write.run(k,JSON.stringify(v));
      this.memory.clear();
    }
    this.write!.run(key,JSON.stringify(value));
  }
  get(key:string):T|undefined{
    if(!this.disk)return this.memory.get(key);
    const raw=this.read!.get(key) as string|undefined;
    return raw===undefined?undefined:JSON.parse(raw);
  }
  *[Symbol.iterator]():IterableIterator<[string,T]>{
    if(!this.disk){yield* this.memory;return;}
    for(const {k,v} of this.disk.prepare('SELECT k,v FROM entries').iterate() as Iterable<{k:string;v:string}>)yield [k,JSON.parse(v)];
  }
  close(){this.disk?.close();}
}
