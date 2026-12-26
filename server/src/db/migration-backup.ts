import Database from 'better-sqlite3';
import {randomUUID} from 'node:crypto';
import {closeSync,fsyncSync,linkSync,openSync,unlinkSync} from 'node:fs';
import {dirname} from 'node:path';

// Pin a single committed SQLite snapshot, including WAL frames. Only publish
// the private file after the backup has closed and passed its checks.
export async function migrationBackup(db:Database.Database, tag:string, online=false) {
  const suffix=new Date().toISOString().replace(/[:.]/g,'-')+'-'+randomUUID();
  const path=db.name+'.pre-'+tag+'-'+suffix+'.bak';
  const pending=path+'.partial';
  closeSync(openSync(pending,'wx',0o600));
  try {
    db.exec('BEGIN');
    try {
      const version=db.pragma('user_version',{simple:true});
      const pages=db.pragma('page_count',{simple:true});
      const result=await db.backup(pending,{progress:()=>2048});
      if(result.remainingPages || result.totalPages!==pages)throw Error('Incomplete migration snapshot');
      const snapshot=new Database(pending,{readonly:true,fileMustExist:true});
      try {
        if(snapshot.pragma('user_version',{simple:true})!==version ||
           snapshot.pragma('page_count',{simple:true})!==pages ||
           (online && snapshot.pragma('quick_check',{simple:true})!=='ok'))
          throw Error('Invalid migration snapshot');
      } finally { snapshot.close(); }
    } finally { db.exec('ROLLBACK'); }
    const file=openSync(pending,'r+');
    try { fsyncSync(file); } finally { closeSync(file); }
    linkSync(pending,path);
    if(process.platform!=='win32'){
      const dir=openSync(dirname(path),'r');
      try { fsyncSync(dir); } finally { closeSync(dir); }
    }
    return path;
  } finally {
    for(const ext of ['','-wal','-shm','-journal']){
      try { unlinkSync(pending+ext); }
      catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
    }
  }
}
