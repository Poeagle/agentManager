import {describe,expect,it,vi} from 'vitest';
import {existsSync} from 'node:fs';
import {getAgent} from '../src/services/agents/index.js';
import {guardedScanner,loadNativeScan,scanBytes,type HistoryScanner} from '../src/services/history-scan.js';

const required=process.env.OCTOALLY_REQUIRE_NATIVE==='1';
const installed=process.platform==='linux' && process.arch==='x64' &&
  existsSync(new URL('../dist/native/history-linux-x64-gnu.node',import.meta.url));
const collect=(scan:HistoryScanner,bytes:Buffer,partial:boolean,types:readonly string[])=>{
  const rows:string[]=[];
  scan(bytes,partial,types,(start,end)=>rows.push(bytes.toString('utf8',start,end)));
  return rows;
};

describe.each(['claude','codex'])('history byte filtering for %s',agent=>{
  const codec=getAgent(agent).history.file!;
  const types=codec.candidateTypes!;
  const row='{"type":"'+types[0]+'"}';
  function check(scan:HistoryScanner) {
    const records=[row,'', '字段🙂', '{"type":"ignored","nested":'+row+'}',row+row,
      ' "type":"type":"'+types[0]+'"', '{"type":"ignored"}', '{"type":"incomplete',
      '{"payload":"'+ 'x'.repeat(100_000) +'"}', ...types.flatMap(type=>
        ['',' ','\t','\r','\u00a0','\ufeff','\v'].map(space=>`{"type"${space}:${space}"${type}"}`))];
    const input=Buffer.concat([Buffer.from(records.join('\r\n')+'\n'),Buffer.from([0xff]),Buffer.from(row)]);
    for(const partial of [true,false]) {
      const expected=input.toString('utf8').split('\n').slice(Number(partial)).filter(codec.relevant);
      expect(collect(scan,input,partial,types).filter(codec.relevant)).toEqual(expected);
      expect(collect(scan,Buffer.alloc(0),partial,types)).toEqual([]);
    }
    expect(collect(scan,Buffer.from(row),true,types)).toEqual([]);
    expect(collect(scan,Buffer.from(row),false,types)).toEqual([row]);
  }
  it('preserves every candidate in the original text filter',()=>check(scanBytes));
  it.runIf(installed || required)('loads the real binary, checks byte offsets and caps output',()=>{
    const native=loadNativeScan();
    const warn=vi.fn();
    check(guardedScanner(()=>native,warn));
    expect(warn).not.toHaveBeenCalled();
    expect(native(Buffer.from(row+'\n'+row),false,types,1)).toBeNull();
    const many=Buffer.from((row+'\n').repeat(131073));
    expect(native(many,false,types,200000)).toBeNull();
    let count=0;
    guardedScanner(()=>native,warn)(many,false,types,()=>count++);
    expect(count).toBe(131073);
    expect(warn).not.toHaveBeenCalled();
  });
  it('uses TypeScript for a missing module, invalid ABI, invalid offsets or a recoverable exception',()=>{
    const warn=vi.fn();
    check(guardedScanner(()=>{throw Error('load');},warn));
    check(guardedScanner(()=>()=>new Uint32Array(),warn));
    for (const invalid of [[0],[0,5],[0,row.length,0,row.length],[0,999999],null]) {
      let calls=0;
      const scan=guardedScanner(()=>()=>{
        if(!calls++)return Uint32Array.of(2,15);
        if(invalid===null)throw Error('native');
        return Uint32Array.from(invalid);
      },warn);
      for(let i=0;i<2;i++)expect(collect(scan,Buffer.from(row),false,types)).toEqual([row]);
      expect(calls).toBe(2);
    }
    expect(warn.mock.calls).toEqual([['unavailable'],['unavailable'],...Array(5).fill(['disabled'])]);
  });
});
