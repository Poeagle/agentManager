import {afterEach,expect,it} from 'vitest';
import {encodeCsv,decodeCsv} from '../src/services/agents/codex/usage-csv.js';
import * as transport from '../src/services/agents/codex/account-transport.js';

afterEach(async()=>transport.stopResidentScans());

it('matches the original JSON cell encoding for nested, quoted, unicode and nullable values',()=>{
 const rows=Array.from({length:1000},(_,i)=>[i,'中,"文\n😀\\',null,{a:[1e-10,true,'\\"'],b:i}]);
 const csv='a,b,c,d\n'+rows.map(row=>row.map(v=>'"'+JSON.stringify(v).replaceAll('"','""')+'"').join(',')+'\n').join('');
 expect(encodeCsv(['a','b','c','d'],rows)).toBe(csv);
 expect(decodeCsv(csv)).toEqual(rows);
 expect(()=>decodeCsv(csv.slice(0,-1))).toThrow();
 expect(()=>decodeCsv(csv+'"\n')).toThrow();
});

it('reuses the scanner but isolates requests, restarts on configuration changes and shuts down',async()=>{
 const script=`import sys,os,json
print(json.dumps([os.getpid(),json.load(sys.stdin),globals().get('last')]))
last=1
sys.exit(0)`;
 const run=async(n:number,s=script)=>JSON.parse(await transport.localCommandInput(s,JSON.stringify(n),{resident:'test'}));
 const [pid]=await run(1);
 expect(await run(2)).toEqual([pid,2,null]);
 expect((await run(3,script+'\n'))[0]).not.toBe(pid);
 await transport.stopResidentScans();
 expect(()=>process.kill(pid,0)).toThrow();
});

it('discards a scanner on timeout, oversized responses and cancellation',async()=>{
 const resident='slow',script='import time; time.sleep(10)';
 await expect(transport.localCommandInput(script,'{}',{resident,timeoutMs:60})).rejects.toThrow();
 await expect(transport.localCommandInput('print("123456")','{}',{resident,maxOutputBytes:3})).rejects.toThrow();
 const controller=new AbortController();
 const task=transport.localCommandInput(script,'{}',{resident,signal:controller.signal});
 controller.abort();
 await expect(task).rejects.toThrow();
 expect(await transport.localCommandInput('print(42)','{}',{resident})).toBe('42');
});
