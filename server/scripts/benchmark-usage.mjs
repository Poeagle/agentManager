// Run once before and once after build:usage-native using the same server build.
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,mkdirSync,writeFileSync,appendFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {encodeCsv,decodeCsv,receiptColumns,usageCodec} from '../dist/services/agents/codex/usage-csv.js';
import {localCommandInput,stopResidentScans} from '../dist/services/agents/codex/account-transport.js';
import {USAGE_SCAN} from '../dist/services/agents/codex/usage-scanner.js';

async function bench(label,run){
 const values=[];
 for(let i=0;i<24;i++){
  const start=performance.now();
  await run(i);
  if(i>=3)values.push(performance.now()-start);
 }
 values.sort((a,b)=>a-b);
 console.log(label,'ms median',values[10].toFixed(2),'p95',values[19].toFixed(2));
}

const day='2026-12-01',stamp=day+'T10:00:00.000Z';
const rows=Array.from({length:4000},(_,i)=>[stamp,{hex:i.toString(16).padStart(64,'0')},day,'UTC',day,
 '/data/example/app'+(i%10),'example-model','fast',null,stamp,stamp,
 ...receiptColumns.slice(11,-4).map(()=>1000),JSON.stringify({_session:'fixture-'+i,_timezone:'UTC'}),
 {hex:'a'.repeat(64)},{hex:'b'.repeat(64)},1]);
const csv=encodeCsv(receiptColumns,rows);
assert.deepEqual(decodeCsv(csv),rows);
console.log(usageCodec,rows.length,'rows',Buffer.byteLength(csv),'bytes');
await bench('write CSV',()=>encodeCsv(receiptColumns,rows));
await bench('read CSV',()=>decodeCsv(csv));

const home=mkdtempSync(join(tmpdir(),'usage-speed-'));
try{
 mkdirSync(join(home,'sessions'));
 const file=join(home,'sessions','rollout-test.jsonl');
 writeFileSync(file,JSON.stringify({type:'session_meta',payload:{cwd:'/project'}})+'\n');
 for(const resident of [undefined,'test']){
  let checkpoints={};
  await bench(resident?'resident parser':'fresh parser',async i=>{
   appendFileSync(file,JSON.stringify({type:'event_msg',timestamp:new Date(Date.parse(stamp)+i*60000).toISOString(),
    payload:{type:'token_count',info:{total_token_usage:{total_tokens:(i+1)*100},last_token_usage:{total_tokens:100,input_tokens:100,output_tokens:0}}}})+'\n');
   const body=JSON.stringify({home,mode:'daily',day,checkpoints,save_checkpoints:true,includeEvents:true});
   const result=JSON.parse(await localCommandInput(USAGE_SCAN,body,{resident}));
   Object.assign(checkpoints,result.checkpoints);
   assert.ok(result.rows.length);
  });
 }
}finally{
 await stopResidentScans();
 rmSync(home,{recursive:true,force:true});
}
