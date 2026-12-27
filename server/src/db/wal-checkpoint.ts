import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';
import type Database from 'better-sqlite3';

const require = createRequire(import.meta.url);

/** Keep checkpoint disk flushes off Fastify's thread. Retain SQLite's automatic
 * checkpoint until the worker opens the database and completes its first pass. */
export function startWalCheckpointWorker(db: Database.Database, warn: (error: Error) => void) {
  const defaultThreshold = db.pragma('wal_autocheckpoint', { simple: true });
  let worker: Worker;
  try {
    worker = new Worker(`
      const { parentPort, workerData } = require('node:worker_threads');
      const { statSync } = require('node:fs');
      const Database = require(workerData.driver);
      function watch(path) {
        const db = new Database(path, { fileMustExist: true, timeout: 0 });
        db.pragma('synchronous = NORMAL');
        // A read mark at the latest frame allows PASSIVE to flush through
        // that frame while preventing the next writer from having to restart
        // and sync the WAL header. Move it on writes and expire it at idle.
        let releaseAt = 0;
        const cursor = new Database(path, { readonly: true, timeout: 0 });
        const read = cursor.prepare('SELECT count(*) FROM sqlite_schema');
        const release = () => { if (cursor.inTransaction) cursor.exec('ROLLBACK'); };
        function pin() {
          release();
          cursor.exec('BEGIN');
          read.get();
        }
        const oversized = () => statSync(path + '-wal', {throwIfNoEntry:false})?.size > 64 * 1024 * 1024;
        let version;
        let remaining = true;
        function checkpoint() {
          try {
            const next = db.pragma('data_version', { simple: true });
            const changed = version !== next;
            if (!changed && performance.now() >= releaseAt) release();
            if (!remaining && !changed) return;
            if (oversized()) release();
            else if (changed) {
              pin();
              releaseAt = performance.now() + 15_000;
            }
            const [result] = db.pragma('wal_checkpoint(PASSIVE)');
            remaining = result.busy !== 0 || result.checkpointed < result.log;
            if (result.log <= 0) release();
            // Do not hold our own reader across a truncate, including when
            // the log crossed the size limit during the checkpoint.
            if (!remaining && oversized()) {
              release();
              remaining = db.pragma('wal_checkpoint(TRUNCATE)')[0].busy !== 0;
            }
            version = next;
          } catch (error) {
            release();
            if (!/^(SQLITE_BUSY|SQLITE_LOCKED)(_|$)/.test(error.code ?? '')) throw error;
            remaining = true;
          }
        }
        checkpoint();
        const timer = setInterval(checkpoint, 1000);
        return () => {
          clearInterval(timer);
          release();
          cursor.close();
          db.close();
        };
      }
      const stops=workerData.paths.map(watch);
      parentPort.once('message', () => {
        for(const stop of stops)stop();
        parentPort.close();
      });
      parentPort.postMessage('ready');
    `, {
      name: 'sqlite-wal',
      eval: true,
      execArgv: [],
      workerData: {
        paths: db.prepare("SELECT file FROM pragma_database_list WHERE name='main' OR name='usage' OR name GLOB 'usage[0-7]'").pluck().all(),
        driver: require.resolve('better-sqlite3'),
      },
    });
  } catch (error) {
    warn(error as Error);
    return async () => {};
  }

  let stopping = false;
  let failure: Error | undefined;
  const restoreAutomatic = () => {
    if (db.open) db.pragma(`wal_autocheckpoint = ${defaultThreshold}`);
  };
  worker.once('message', () => {
    if (!stopping && db.open) db.pragma('wal_autocheckpoint = 0');
  });
  worker.once('error', error => { failure = error; });
  const exited = new Promise<void>(resolve => {
    worker.once('exit', code => {
      if (!stopping) {
        restoreAutomatic();
        warn(failure ?? new Error(`WAL checkpoint worker exited with code ${code}`));
      }
      resolve();
    });
  });
  worker.unref();
  return async () => {
    if (!stopping) {
      stopping = true;
      restoreAutomatic();
      worker.ref();
      worker.postMessage('stop');
    }
    await exited;
  };
}
