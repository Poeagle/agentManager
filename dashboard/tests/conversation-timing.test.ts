import {groupConversationProgress} from '../src/lib/conversation-progress';
import {describe,expect,it} from 'vitest';
import {conversationTimings,elapsedBetween,formatElapsed,progressTiming} from '../src/lib/conversation-timing';
import type {ConversationMessage} from '../src/lib/api';
describe('conversation elapsed time',()=>{
  it('never counts the screenshot outage and the next human question as a progress duration',()=>{
    const messages:ConversationMessage[]=[{id:'last-progress',role:'assistant',phase:'commentary',turn_id:'old',timestamp:'2026-10-30T04:18:18.028Z',text:'图片验证完成'},
      {id:'next-question',role:'user',turn_id:'new',timestamp:'2026-10-30T05:55:23.219Z',text:'服务器连不上了'},
      {id:'new-progress',role:'assistant',phase:'commentary',turn_id:'new',timestamp:'2026-10-30T05:55:42.367Z',text:'开始排查'}];
    const times=conversationTimings(messages);
    expect(times.has('last-progress')).toBe(false);expect(times.get('new-progress')?.label).toBe('耗时 19秒');
  });
  it('does not cross known turn boundaries, errors or time an old historical tail as current work',()=>{
    const first:ConversationMessage={id:'old',role:'assistant',phase:'commentary',turn_id:'old',timestamp:'2026-10-30T04:18:18Z',text:'旧进展'};
    const next:ConversationMessage={id:'new',role:'assistant',phase:'commentary',turn_id:'new',timestamp:'2026-10-30T05:55:23Z',text:'新进展'};
    expect(conversationTimings([first,next]).has('old')).toBe(false);
    expect(conversationTimings([first]).has('old')).toBe(false);
    expect(conversationTimings([first,{...next,phase:'error',turn_id:'old'}]).size).toBe(0);
  });
  it('shows historical step intervals and total reply time without depending on reconnect time',()=>{
    const message=(id:string,role:'user'|'assistant',phase:'commentary'|'final'|undefined,timestamp:string|null):ConversationMessage=>({id,role,phase,timestamp,text:id});
    const messages=[message('u','user',undefined,'2026-10-30T07:40:00Z'),message('a','assistant','commentary','2026-10-30T07:40:26Z'),message('b','assistant','commentary','2026-10-30T07:42:12Z'),message('f','assistant','final','2026-10-30T07:43:00Z')];
    const timing=conversationTimings(messages);
    expect(timing.get('a')?.label).toBe('耗时 26秒');expect(timing.get('b')?.label).toBe('耗时 1分46秒');
    expect(timing.get('f')?.label).toBe('本轮耗时 3分0秒');
    expect(conversationTimings(messages.slice(0,3)).get('b')?.label).toBe('耗时 1分46秒');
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
    expect(conversationTimings([input,answer]).get('done')?.label).toBe('本轮耗时 56秒');
  });
  it('keeps in-flight follow-ups but resets after each answer',()=>{
    const message=(id:string,role:'user'|'assistant',phase:'commentary'|'final'|undefined,second:number,turn_id='one'):ConversationMessage=>({id,role,phase,turn_id,timestamp:new Date(Date.UTC(2026,10,3,0,0,second)).toISOString(),text:id});
    const messages=[message('u','user',undefined,0),message('extra','user',undefined,5),message('first','assistant','final',10),message('next','user',undefined,40,'two'),message('progress','assistant','commentary',45,'two'),message('second','assistant','final',50,'two'),message('more','user',undefined,55,'two'),message('third','assistant','final',60,'two')];
    const timings=conversationTimings(messages);
    expect(timings.get('first')?.label).toBe('本轮耗时 10秒');expect(timings.get('second')?.label).toBe('本轮耗时 10秒');expect(timings.get('third')?.label).toBe('本轮耗时 5秒');
  });
  it('rejects old starts after interruption, queued inputs and repeated conclusions',()=>{
    const base:ConversationMessage={id:'a',role:'user',text:'start',timestamp:'2026-01-01T01:00:00Z',turn_id:'a'};
    const next={...base,id:'b',timestamp:'2026-01-01T02:00:00Z',turn_id:'b'};
    const final:ConversationMessage={...next,id:'c',role:'assistant',phase:'final',timestamp:'2026-01-01T02:00:12Z'};
    expect(conversationTimings([base,next,{...next,id:'queued',queued:true,turn_id:'q'},final]).get('c')?.label).toBe('本轮耗时 12秒');
    const usage={tokens:null,requests:1,tool_calls:0,tool_rounds:0,complete:true};
    const repeated:ConversationMessage={...final,id:'d',statistics:{...usage,sequence:1,turn_id:'b',
      segment:{...usage,id:'part',start_at:next.timestamp,end_at:final.timestamp,elapsed_ms:12000,end_reason:'completed'}}};
    expect(conversationTimings([next,final,repeated]).has('d')).toBe(false);
  });
  it('uses only task-local evidence on a partial page',()=>{
    const statistics={sequence:1,turn_id:'two',tokens:null,requests:1,tool_calls:0,tool_rounds:0,complete:true,conclusion:{tokens:null,requests:1,tool_calls:0,tool_rounds:0,complete:true,shared_messages:1,start_at:'2026-11-03T00:00:00Z',end_at:'2026-11-03T00:02:00Z',elapsed_ms:120000}};
    const message:ConversationMessage={id:'final',role:'assistant',phase:'final',timestamp:statistics.conclusion.end_at,text:'done',statistics};
    expect(conversationTimings([message]).has('final')).toBe(false);
    message.statistics={...statistics,segment:{...statistics.conclusion,id:'s',start_at:'2026-11-03T00:01:30Z',end_reason:'completed'}};
    expect(conversationTimings([message]).get('final')?.label).toBe('本轮耗时 30秒');
    message.statistics={...statistics,conclusion:{...statistics.conclusion,start_at:null,elapsed_ms:null}};
    expect(conversationTimings([{id:'u',role:'user',timestamp:'2026-11-03T00:01:00Z',text:'follow-up'},message]).get('final')?.label).toBe('本轮耗时 1分0秒');
  });
});

it('measures between the displayed receipt timestamps even if the message was persisted later',()=>{
  const at=(s:number)=>new Date(Date.UTC(2026,11,26,17,0,s)).toISOString();
  const statistics={turn_id:'turn',sequence:1,requests:1,tool_calls:0,tool_rounds:0,tokens:null,complete:true};
  const step:ConversationMessage={id:'step',role:'assistant',phase:'commentary',text:'working',timestamp:at(30),
    statistics:{...statistics,item_at:at(10)}};
  const times=conversationTimings([{id:'input',role:'user',text:'start',timestamp:at(0)},step,
    {...step,id:'next',timestamp:at(40),statistics:{...statistics,sequence:2,item_at:at(25)}}]);
  expect(times.get('step')?.label).toBe('耗时 10秒');
  expect(times.get('next')?.label).toBe('耗时 15秒');
});

it('uses visible step boundaries through hidden reasoning, queued input and a follow-up',()=>{
  const at=(s:number)=>new Date(Date.UTC(2026,11,26,17,0,s)).toISOString();
  const input:ConversationMessage={id:'u',role:'user',text:'start',timestamp:at(0),turn_id:'a'};
  const step:ConversationMessage={id:'p',role:'assistant',phase:'commentary',text:'work',timestamp:at(10),turn_id:'a'};
  const times=conversationTimings([input,step,{...step,id:'hidden',text:'',timestamp:at(15),content_blocks:[{type:'thinking',text:'thinking'}]},
    {...input,id:'queued',queued:true,timestamp:at(18)},{...step,id:'next',timestamp:at(22)},
    {...input,id:'extra',timestamp:at(23)},{...step,id:'after',timestamp:at(30)}]);
  expect(times.get('next')?.label).toBe('耗时 12秒');
  expect(times.get('after')?.label).toBe('耗时 7秒');
});

it('uses the earliest local segment on partial pages and never borrows a later receipt as the start',()=>{
  const at=(s:number)=>new Date(Date.UTC(2026,11,26,17,0,s)).toISOString();
  const usage={turn_id:'t',sequence:1,requests:1,tool_calls:0,tool_rounds:0,tokens:null,complete:true};
  const segment={...usage,id:'one',start_at:at(0),end_at:at(20),elapsed_ms:20000,end_reason:'interrupted' as const};
  const step:ConversationMessage={id:'first',role:'assistant',phase:'commentary',text:'checking',timestamp:at(10),
    statistics:{...usage,segment}};
  const second={...step,id:'next',timestamp:at(18),statistics:{...usage,segment:{...segment,id:'two',start_at:at(15),elapsed_ms:5000}}};
  expect(progressTiming(groupConversationProgress([step,second]),0).elapsedMs).toBe(20000);
  const incomplete={...step,statistics:undefined};
  expect(progressTiming(groupConversationProgress([incomplete,second]),0).elapsedMs).toBeNull();
});
