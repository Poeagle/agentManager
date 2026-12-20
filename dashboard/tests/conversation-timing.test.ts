import {describe,expect,it} from 'vitest';
import {conversationTimings,elapsedBetween,formatElapsed} from '../src/lib/conversation-timing';
import type {ConversationMessage} from '../src/lib/api';
describe('conversation elapsed time',()=>{
  it('never counts the screenshot outage and the next human question as a progress duration',()=>{
    const messages:ConversationMessage[]=[{id:'last-progress',role:'assistant',phase:'commentary',turn_id:'old',timestamp:'2026-10-30T04:18:18.028Z',text:'图片验证完成'},
      {id:'next-question',role:'user',turn_id:'new',timestamp:'2026-10-30T05:55:23.219Z',text:'服务器连不上了'},
      {id:'new-progress',role:'assistant',phase:'commentary',turn_id:'new',timestamp:'2026-10-30T05:55:42.367Z',text:'开始排查'}];
    const times=conversationTimings(messages,Date.parse('2026-10-30T05:55:50Z'),true,'new');
    expect(times.has('last-progress')).toBe(false);expect(times.get('new-progress')?.label).toBe('耗时 19秒');
  });
  it('does not cross known turn boundaries, errors or time an old historical tail as current work',()=>{
    const first:ConversationMessage={id:'old',role:'assistant',phase:'commentary',turn_id:'old',timestamp:'2026-10-30T04:18:18Z',text:'旧进展'};
    const next:ConversationMessage={id:'new',role:'assistant',phase:'commentary',turn_id:'new',timestamp:'2026-10-30T05:55:23Z',text:'新进展'};
    expect(conversationTimings([first,next],Date.now(),false).has('old')).toBe(false);
    expect(conversationTimings([first],Date.now(),true,'new').has('old')).toBe(false);
    expect(conversationTimings([first,{...next,phase:'error',turn_id:'old'}],Date.now(),false).size).toBe(0);
  });
  it('shows historical step intervals and total reply time without depending on reconnect time',()=>{
    const message=(id:string,role:'user'|'assistant',phase:'commentary'|'final'|undefined,timestamp:string|null):ConversationMessage=>({id,role,phase,timestamp,text:id});
    const messages=[message('u','user',undefined,'2026-10-30T07:40:00Z'),message('a','assistant','commentary','2026-10-30T07:40:26Z'),message('b','assistant','commentary','2026-10-30T07:42:12Z'),message('f','assistant','final','2026-10-30T07:43:00Z')];
    const timing=conversationTimings(messages,Date.parse('2027-01-01'),false);
    expect(timing.get('a')?.label).toBe('耗时 26秒');expect(timing.get('b')?.label).toBe('耗时 1分46秒');
    expect(timing.get('f')?.label).toBe('本轮耗时 3分0秒');
    expect(conversationTimings(messages.slice(0,3),Date.parse('2026-10-30T07:43:12Z'),true).get('b')?.label).toBe('耗时 1分46秒');
    expect(conversationTimings(messages.slice(0,3),Date.now(),false).get('b')?.label).toBe('耗时 1分46秒');
  });
  it('does not invent elapsed time for missing or inconsistent timestamps',()=>{
    expect(elapsedBetween(null,Date.now())).toBeNull();expect(elapsedBetween('invalid',Date.now())).toBeNull();
    expect(elapsedBetween('2026-10-30','2026-10-29')).toBeNull();expect(formatElapsed(3661000)).toBe('1时1分1秒');
  });
  it('excludes idle time even when the billing interval starts at the previous answer',()=>{
    const at=(clock:string)=>'2026-12-20T'+clock+'Z';
    const statistics={sequence:3,turn_id:'next',tokens:null,requests:1,tool_calls:0,tool_rounds:0,complete:true,
      conclusion:{tokens:null,requests:1,tool_calls:0,tool_rounds:0,complete:true,shared_messages:1,
        start_at:at('12:01:02'),end_at:at('13:35:57'),elapsed_ms:5695000}};
    const input:ConversationMessage={id:'next',role:'user',text:'again',timestamp:at('13:35:01')};
    const answer:ConversationMessage={id:'done',role:'assistant',phase:'final',text:'done',timestamp:at('13:35:57'),statistics};
    expect(conversationTimings([input,answer],0,false).get('done')?.label).toBe('本轮耗时 56秒');
  });
  it('keeps in-flight follow-ups but resets after each answer',()=>{
    const message=(id:string,role:'user'|'assistant',phase:'commentary'|'final'|undefined,second:number,turn_id='one'):ConversationMessage=>({id,role,phase,turn_id,timestamp:new Date(Date.UTC(2026,10,3,0,0,second)).toISOString(),text:id});
    const messages=[message('u','user',undefined,0),message('extra','user',undefined,5),message('first','assistant','final',10),message('next','user',undefined,40,'two'),message('progress','assistant','commentary',45,'two'),message('second','assistant','final',50,'two'),message('more','user',undefined,55,'two'),message('third','assistant','final',60,'two')];
    const timings=conversationTimings(messages,Date.now(),false);
    expect(timings.get('first')?.label).toBe('本轮耗时 10秒');expect(timings.get('second')?.label).toBe('本轮耗时 10秒');expect(timings.get('third')?.label).toBe('本轮耗时 5秒');
  });
  it('rejects old starts after interruption, queued inputs and repeated conclusions',()=>{
    const base:ConversationMessage={id:'a',role:'user',text:'start',timestamp:'2026-01-01T01:00:00Z',turn_id:'a'};
    const next={...base,id:'b',timestamp:'2026-01-01T02:00:00Z',turn_id:'b'};
    const final:ConversationMessage={...next,id:'c',role:'assistant',phase:'final',timestamp:'2026-01-01T02:00:12Z'};
    expect(conversationTimings([base,next,{...next,id:'queued',queued:true,turn_id:'q'},final],0,false).get('c')?.label).toBe('本轮耗时 12秒');
    const usage={tokens:null,requests:1,tool_calls:0,tool_rounds:0,complete:true};
    const repeated:ConversationMessage={...final,id:'d',statistics:{...usage,sequence:1,turn_id:'b',
      segment:{...usage,id:'part',start_at:next.timestamp,end_at:final.timestamp,elapsed_ms:12000,end_reason:'completed'}}};
    expect(conversationTimings([next,final,repeated],0,false).has('d')).toBe(false);
  });
  it('uses only task-local evidence on a partial page',()=>{
    const statistics={sequence:1,turn_id:'two',tokens:null,requests:1,tool_calls:0,tool_rounds:0,complete:true,conclusion:{tokens:null,requests:1,tool_calls:0,tool_rounds:0,complete:true,shared_messages:1,start_at:'2026-11-03T00:00:00Z',end_at:'2026-11-03T00:02:00Z',elapsed_ms:120000}};
    const message:ConversationMessage={id:'final',role:'assistant',phase:'final',timestamp:statistics.conclusion.end_at,text:'done',statistics};
    expect(conversationTimings([message],Date.now(),false).has('final')).toBe(false);
    message.statistics={...statistics,segment:{...statistics.conclusion,id:'s',start_at:'2026-11-03T00:01:30Z',end_reason:'completed'}};
    expect(conversationTimings([message],Date.now(),false).get('final')?.label).toBe('本轮耗时 30秒');
    message.statistics={...statistics,conclusion:{...statistics.conclusion,start_at:null,elapsed_ms:null}};
    expect(conversationTimings([{id:'u',role:'user',timestamp:'2026-11-03T00:01:00Z',text:'follow-up'},message],Date.now(),false).get('final')?.label).toBe('本轮耗时 1分0秒');
  });
});
