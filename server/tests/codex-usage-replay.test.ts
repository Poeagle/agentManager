import {it,expect} from 'vitest';
import {createTestDatabase} from './helpers/database.js';
import {getDb} from '../src/db/index.js';
import {initAccountUsage} from '../src/services/agents/codex/account-usage.js';
import {openUsageReplay} from '../src/services/agents/codex/usage-replay.js';
import {assertUsageRebuildPreserves} from '../src/services/agents/codex/usage-rule-guard.js';

it('resumes at 499999 and verifies 500000, 500001 and 600000 distinct receipts against a retained ledger',()=>{
 const fixture=createTestDatabase();
 try{
  initAccountUsage();
  const db=getDb(),account='native',file='a'.repeat(64);
  const open=()=>openUsageReplay(db,account,'v1','UTC');
  const receipt=(i:number)=>({key:i.toString(16).padStart(64,'0'),day:'2026-01-01',hour:'2026-01-01T00:00:00Z',
    cwd:'/test',model:'gpt-6.1-sol',tier:null,tokens:{input_tokens:7,cached_input_tokens:2,output_tokens:3,
      reasoning_output_tokens:i===1?null:1,total_tokens:10}});
  let stage=open(),offset=0;
  try{
   for(const end of [499999,500000,500001,600000]){
    while(offset<end){
     const size=Math.min(8192,end-offset);
     const batch=Array.from({length:size},(_,index)=>receipt(offset+index+1));
     offset+=size;
     stage.append(batch,[[file,{offset}]],[file],false);
    }
    stage.append([receipt(1),receipt(end)],[],[file],false);
    stage.close(false);stage=open();
    expect(stage.checkpoints[file]).toEqual({offset:end});
    const rows=stage.prepare();
    const totals=rows.map(row=>JSON.parse(row.tokens));
    expect(totals).toContainEqual({...receipt(1).tokens,requests:1});
    const n=end-1;
    expect(totals).toContainEqual({input_tokens:7*n,cached_input_tokens:2*n,output_tokens:3*n,reasoning_output_tokens:n,total_tokens:10*n,requests:n});
    expect(db.prepare('SELECT count(*) FROM usage_stage.codex_usage_records').pluck().get()).toBe(end);
    if(end===600000){
     db.transaction(()=>{
      stage.publish();
      const save=db.prepare('INSERT INTO codex_usage_events VALUES(?,?,?,?,?,?,?)');
      for(const r of rows)save.run(account,r.event_key,r.day,r.cwd,r.model,r.tier,r.tokens);
     })();
     assertUsageRebuildPreserves(db,account,null);
     db.prepare('UPDATE main.codex_usage_records SET total_tokens=11 WHERE account=? AND event_id=?').run(account,Buffer.from(receipt(3).key,'hex'));
     expect(()=>assertUsageRebuildPreserves(db,account,null)).toThrow(/tokens 2026-01-01 ×1 #[A-F0-9]{12}/);
    }
    stage.close(false);stage=open();
   }
  }finally{stage.close(true);}
 }finally{fixture.cleanup();}
},180000);

it('blocks contradictory request counters on separate replay pages',()=>{
 const fixture=createTestDatabase();
 try{
  initAccountUsage();
  const stage=openUsageReplay(getDb(),'native','revision','UTC');
  const key='a'.repeat(64),file='b'.repeat(64);
  const receipt=(n:number)=>({key,request_key:key,day:'2026-01-01',hour:'2026-01-01T00:00:00Z',
   cwd:'/test',model:'gpt-6.1-sol',tier:null,tokens:{input_tokens:n,cached_input_tokens:0,output_tokens:0,reasoning_output_tokens:0,total_tokens:n}});
  try{
   stage.append([receipt(10)],[],[file],false);
   expect(()=>stage.append([receipt(11)],[],[file],false)).toThrow(/冲突/);
  }finally{stage.close(true);}
 }finally{fixture.cleanup();}
});
