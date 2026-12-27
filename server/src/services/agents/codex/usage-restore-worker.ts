import Database from 'better-sqlite3';
import {join} from 'node:path';
import {parentPort,workerData} from 'node:worker_threads';
import {config} from '../../../config.js';
import {accountIndex} from '../../../db/account-index.js';
import {restoreArchiveRows} from './usage-archive.js';

// Open only the disposable index. Never hold a business database transaction
// while reading history or checkpointing the index WAL.
config.dbPath=workerData.path;
const index=new Database(join(accountIndex(config.dbPath)!,'index'),{fileMustExist:true});
try{
 const accounts=restoreArchiveRows(index,new Set<string>(workerData.registered));
 parentPort!.postMessage([...accounts]);
}finally{
 index.close();
}
