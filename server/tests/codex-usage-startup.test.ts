import {execFileSync, spawn} from 'node:child_process';
import {once} from 'node:events';
import {closeSync, constants, rmSync, openSync, readFileSync, unlinkSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {expect, it, vi} from 'vitest';
import {closeDb, getDb} from '../src/db/index.js';
import {startUsageArchive, flushUsageArchive} from '../src/services/agents/codex/usage-archive.js';
import {usageCsvDirectory} from '../src/services/agents/codex/usage-csv.js';
import {createTestTempDirectory} from '../../scripts/test-temp-directory.mjs';
import {createTestDatabase} from './helpers/database.js';

// Hold the manifest read open. Native CSV readers reject non-regular files,
// so the partition itself must remain a real, checksummed file.
// This does not depend on machine speed, fixture size or an artificial production delay.
it.skipIf(process.platform==='win32')('allows login and authorized reads while CSV restore is stalled, then publishes the report',async()=>{
  const fixture=createTestDatabase();
  const scratch=createTestTempDirectory('octoally-startup-');
  let writer:number|undefined;
  let stop: (()=>Promise<void>)|undefined;
  try {
    startUsageArchive();
    const day='2026-12-03';
    // The registered account starts reading its manifest inside the restore transaction.
    getDb().prepare("INSERT INTO codex_usage_file_checkpoints VALUES('native','file','{}')").run();
    getDb().prepare("INSERT INTO codex_usage_event_ids VALUES('native',zeroblob(32),?,'UTC')").run(day);
    flushUsageArchive('native');
    const file=join(usageCsvDirectory('native'),'manifest.json');
    closeDb();
    const partition=readFileSync(file);
    unlinkSync(file);
    execFileSync('mkfifo',[file]);
    const child=spawn(process.execPath,['--import','tsx','--input-type=module','--eval',
      "globalThis.fetch=async()=>{throw Error('offline fixture')}; await import('./src/index.ts');"],{
      env:{HOME:scratch,PATH:scratch,TMPDIR:scratch,HOST:'127.0.0.1',PORT:'0',NODE_ENV:'test',
        CODEX_HOME:join(scratch,'codex'),AGENTMANAGER_MANAGE_CODEX_ENGINES:'false',
        AGENTMANAGER_CODEX_STREAM_SOCKET:join(fixture.dir,'test.sock'),AGENTMANAGER_SKIP_UPDATE_CHECK:'1',
        AGENTMANAGER_DB_PATH:fixture.path,AGENTMANAGER_ARCHIVE_KEY_FILE:'auto'},
      stdio:['ignore','pipe','pipe'],
    });
    const exited=once(child,'close');
    stop=async()=>{
      if(child.exitCode===null&&child.signalCode===null)child.kill('SIGTERM');
      const force=setTimeout(()=>child.kill('SIGKILL'),7000);
      try {await exited;} finally {clearTimeout(force);}
    };
    let logs='';
    for(const stream of [child.stdout,child.stderr])stream.on('data',chunk=>{logs=(logs+chunk).slice(-8000);});
    await vi.waitFor(()=>{
      if(child.exitCode!==null)throw Error(logs);
      writer=openSync(file,constants.O_WRONLY|constants.O_NONBLOCK);
    },{timeout:15000});
    const url=await vi.waitFor(()=>{
      const origin=logs.match(/Server listening at (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
      if(!origin)throw Error('API did not listen during CSV restore: '+logs);
      return origin+'/api';
    },{timeout:3000});
    const request=(path:string,options:RequestInit={})=>fetch(url+path,{...options,signal:AbortSignal.timeout(3000)});
    expect((await request('/health')).status).toBe(200);
    const report='/codex/environments/native/insights';
    expect((await request(report)).status).toBe(401);
    const login={method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({username:'isolated-admin',password:'test-password'})};
    expect((await request('/auth/setup',login)).ok).toBe(true);
    const auth=await request('/auth/login',login);
    expect(auth.ok).toBe(true);
    const headers={cookie:auth.headers.get('set-cookie')!.split(';')[0]};
    for(const path of ['/projects','/sessions','/auth/me/daily-usage?timezone=UTC']){
      expect((await request(path,{headers})).status,path).toBe(200);
    }
    for(const query of ['', '?view=periods', '?view=rankings', '?view=cycle']){
      const response=await request(report+query,{headers});
      expect((await response.json()).usage,query).toMatchObject({report_pending:true,rows:[]});
    }
    expect((await request(report+'/rebuild?background=true',{method:'POST',headers})).status).toBe(503);
    unlinkSync(file);
    writeFileSync(file,partition);
    writeFileSync(writer!,partition);
    closeSync(writer!);
    writer=undefined;
    await vi.waitFor(async()=>{
      const {usage}=await (await request(report,{headers})).json();
      expect(usage.report_generated_at).toBeTruthy();
      expect(usage.report_pending).toBeUndefined();
    },{timeout:15000,interval:200});
  } finally {
    if(writer!==undefined)closeSync(writer);
    await stop?.();
    fixture.cleanup();
    rmSync(scratch,{recursive:true,force:true});
  }
},45000);
