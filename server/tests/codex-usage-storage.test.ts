import {seedUsageLedger} from './helpers/usage-ledger.js';
import {beforeEach,afterEach,it,expect,vi} from 'vitest';
import {createTestDatabase} from './helpers/database.js';
import {getDb} from '../src/db/index.js';
import {config} from '../src/config.js';
import {initAccountUsage,cachedAccountUsage,cachedGroupUsage,USAGE_RULE_VERSION} from '../src/services/agents/codex/account-usage.js';
import {CREDIT_RATE_DATE} from '../src/services/agents/codex/usage-credits.js';
let fixture:ReturnType<typeof createTestDatabase>;
beforeEach(()=>{vi.stubEnv('TZ','UTC');fixture=createTestDatabase();initAccountUsage();const db=getDb();db.prepare('INSERT INTO codex_usage_status VALUES(?,?,NULL,0)').run('native','2026-11-14T08:00:00Z');db.prepare('INSERT INTO codex_usage_ledger(account,last_day,timezone) VALUES(?,?,?)').run('native','2026-11-14','UTC');db.prepare('INSERT INTO codex_usage_snapshots VALUES(?,1)').run('native');db.prepare('INSERT INTO codex_usage_dedup_status(account,ready) VALUES(?,1)').run('native');db.prepare("INSERT INTO codex_usage_rule_versions(account,version,state) VALUES(?,?,'ready')").run('native',USAGE_RULE_VERSION);});
afterEach(()=>{fixture.cleanup();vi.unstubAllEnvs();});
it('reports SQLite storage for both granularities',()=>{
 for(const report of [cachedAccountUsage('native'),cachedGroupUsage(['native'],'hour',true)])
  expect(report.storage).toEqual({kind:'database',path:config.dbPath});
});

it('reads one published generation for hourly rows, daily coverage and observed quota',()=>{
 const day='2026-11-14',hour=`${day}T07:00:00+00:00`;
 const tokens={input_tokens:100,cached_input_tokens:20,output_tokens:10,reasoning_output_tokens:0,total_tokens:110};
 seedUsageLedger('native',{
  day,timezone:'UTC',checkpoint:`${day}T08:00:00Z`,quota:[],observed:[[hour,2]],
  history:[],current:[[day,`${day}T07:30:00Z`,'/project','gpt-6.2-sol',null,tokens,1]],
 });
  const report=cachedGroupUsage(['native'],'hour',true,{from:day,to:day});
  expect(report).toMatchObject({partial:false,quota_hours:[{hour,quota:2}],
   rows:[{hour,tokens,models:[{model:'gpt-6.2-sol',actual_quota:null}]}]});
});

it.each(['2027-03-01T07:59:59Z','2027-03-01T08:00:00Z'])(
 'recalculates archived subscription credits independently of the paid-credit promotion at %s', now=>{
 vi.spyOn(Date,'now').mockReturnValue(Date.parse(now));
 const tokens={input_tokens:1000000,cached_input_tokens:900000,output_tokens:1000,reasoning_output_tokens:100,total_tokens:1001000};
 seedUsageLedger('native',{day:'2026-11-14',timezone:'UTC',checkpoint:'2026-11-14T08:00:00Z',current:[],history:[
  ['2026-11-13','2026-11-13T07:00:00+00:00','/p','gpt-6.2-sol','priority',tokens,1,null],
  ['2026-11-13','2026-11-13T07:00:00+00:00','/p','gpt-6.2-astra','ultrafast',tokens,1,null],
 ],quota:[]});
 for(const result of [cachedAccountUsage('native'),cachedGroupUsage(['native'],'hour',true)]){
  expect(result.storage.kind).toBe('database');expect(result.credit_rate_date).toBe(CREDIT_RATE_DATE);
  expect(result.rows[0]).toMatchObject({estimated_credits:195,credit_coverage:{covered:2,total:2},tokens:{total_tokens:2002000}});
 }
});
