import {describe,expect,it} from 'vitest';
import {getAgent} from '../src/services/agents/index.js';
import {scanBytes} from '../src/services/history-scan.js';

const collect=(bytes:Buffer,partial:boolean,types:readonly string[])=>{
  const rows:string[]=[];
  scanBytes(bytes,partial,types,(start,end)=>rows.push(bytes.toString('utf8',start,end)));
  return rows;
};

describe.each(['claude','codex'])('history byte filtering for %s',agent=>{
  const codec=getAgent(agent).history.file!;
  const types=codec.candidateTypes!;
  const row='{"type":"'+types[0]+'"}';
  it('preserves every candidate in the original text filter',()=>{
    const records=[row,'', '字段🙂', '{"type":"ignored","nested":'+row+'}',row+row,
      ' "type":"type":"'+types[0]+'"', '{"type":"ignored"}', '{"type":"incomplete',
      '{"payload":"'+ 'x'.repeat(100_000) +'"}', ...types.flatMap(type=>
        ['',' ','\t','\r','\u00a0','\ufeff','\v'].map(space=>`{"type"${space}:${space}"${type}"}`))];
    const input=Buffer.concat([Buffer.from(records.join('\r\n')+'\n'),Buffer.from([0xff]),Buffer.from(row)]);
    for(const partial of [true,false]) {
      const expected=input.toString('utf8').split('\n').slice(Number(partial)).filter(codec.relevant);
      expect(collect(input,partial,types).filter(codec.relevant)).toEqual(expected);
      expect(collect(Buffer.alloc(0),partial,types)).toEqual([]);
    }
    expect(collect(Buffer.from(row),true,types)).toEqual([]);
    expect(collect(Buffer.from(row),false,types)).toEqual([row]);
  });
});
