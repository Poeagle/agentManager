// Run after build and build:history. Fresh processes separate RSS measurements.
// Time the real uncached file reader, with identical logs and public outputs.
import {isMainThread,Worker,workerData,parentPort} from 'node:worker_threads';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';

const variants=['original','typescript','rust'];
if (!isMainThread) {
  const {kind,filePath,variant,n}=workerData;
  const {decodeHistoryTail}=await import('../dist/services/prompt-context.js');
  const {getAgent}=await import('../dist/services/agents/index.js');
  const {workerScanner,scanBytes}=await import('../dist/services/history-scan.js');
  if (variant==='original') delete getAgent(kind).history.file.candidateTypes;
  const scanner=workerScanner()(filePath);
  assert.equal(scanner!==scanBytes,variant==='rust');
  const scratch=variant==='original'?undefined:Buffer.alloc(4*1024*1024);
  const samples=[];
  const outputs=[];
  for(let i=-6;i<n;i++){
    const query={kind,filePath,rounds:i%2===0?1:undefined};
    const t=performance.now();
    const result=await decodeHistoryTail(query,scanner,scratch);
    const ms=performance.now()-t;
    const slot=Math.abs(i%2);
    if(!outputs[slot])outputs[slot]=result;
    assert.deepEqual(result,outputs[slot]);
    if(i===-1)workerData.cpu=process.cpuUsage();
    if(i>=0)samples.push(+ms.toFixed(4));
  }
  const cpu=process.cpuUsage(workerData.cpu);
  parentPort.postMessage({outputs,samples,cpuMs:(cpu.user+cpu.system)/1000/n,rssMiB:process.resourceUsage().maxRSS/1024});
} else if (process.argv[2]==='--child') {
  const data=JSON.parse(process.argv[3]);
  const worker=new Worker(new URL(import.meta.url),{workerData:data,env:{...process.env,
    OCTOALLY_HISTORY_RUST_PERCENT:data.variant==='rust'?'100':'0'}});
  worker.once('message',result=>console.log(JSON.stringify(result)));
  worker.once('error',err=>{throw err;});
} else {
  const dir=mkdtempSync(join(tmpdir(),'history-benchmark-'));
  try {
    const n=300;
    const dense=process.argv.includes("--dense");
    const tool=JSON.stringify({type:'response_item',payload:{type:'tool_output',output:'工具🙂'.repeat(dense?42:390)}})+'\n';
    for (const kind of ['claude','codex']){
      const filePath=join(dir,kind+'.jsonl');
      const rows=kind==='claude'?
        [{type:'user',message:{role:'user',content:'question'}},{type:'assistant',message:{role:'assistant',stop_reason:'end_turn',content:'answer'}}]:
        [{type:'event_msg',payload:{type:'user_message',message:'question'}},{type:'event_msg',payload:{type:'task_complete',last_agent_message:'answer'}}];
      const bytes=Buffer.from(JSON.stringify(rows[0])+'\n'+tool.repeat(dense?8192:1024)+JSON.stringify(rows[1]));
      writeFileSync(filePath,bytes);
      let oracle;
      for(let round=0;round<3;round++)for(let j=0;j<3;j++){
        const variant=variants[(j+round)%3];
        const data={filePath,kind,variant,n};
        const {outputs,...metrics}=JSON.parse(execFileSync(process.execPath,[fileURLToPath(import.meta.url),'--child',JSON.stringify(data)],
          {encoding:'utf8',timeout:120000,stdio:['ignore','pipe','inherit']}).trim().split('\n').at(-1));
        assert.deepEqual(outputs[0].turns,[{user:'question',assistant:'answer'}]);
        assert.equal(outputs[1].messages.length,2);
        oracle??=outputs;
        assert.deepEqual(outputs,oracle);
        console.log(JSON.stringify({kind,round,variant,dense,bytes:bytes.length,...metrics}));
      }
    }
  } finally {rmSync(dir,{recursive:true,force:true});}
}
