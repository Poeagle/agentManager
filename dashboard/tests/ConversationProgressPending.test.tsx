import {fireEvent,render,screen} from '@testing-library/react';
import {expect,it,vi} from 'vitest';
import {sessionAgent} from '../src/lib/agents';
import {ConversationProgressPending} from '../src/components/ConversationProgressPending';
import {pendingProgressStatistics,withObservedToolCounts} from '../src/lib/conversation-progress';
import type {ConversationProgressSegment,ConversationProgressStatistics} from '../src/lib/api';

const agent = sessionAgent({agent_id:'codex'});
const startedAt='2026-11-15T00:00:00Z',now=Date.parse(startedAt)+12000;
const tool={id:'one',label:'Run command · npm test',status:'running' as const,started_at:startedAt,completed_at:null,duration_ms:null,input_preview:'npm test -- --run',result_preview:'First output'};
it('renders one tool trigger with standard metadata and passes the selected invocation to the detail view',()=>{
  const props={number:7,startedAt,now,statistics:null,connected:true};
  const onOpenTool=vi.fn();
  const view=render(<ConversationProgressPending agent={agent} {...props} tool={tool} onOpenTool={onOpenTool}/>);
  expect(screen.getByLabelText('进展序号 7')).toBeVisible();
  expect(document.querySelector('time')).toHaveAttribute('datetime',startedAt);
  const metadata=document.querySelector('.session-chat-metadata-row')!;
  expect(metadata).toHaveTextContent('等待用量回执');
  expect(metadata).not.toHaveTextContent('Est. USD');
  expect(screen.getByText('Elapsed: 12s')).toBeVisible();
  const trigger=screen.getByRole('button',{name:/npm test/});
  expect(trigger).toHaveAttribute('aria-haspopup','dialog');
  expect(screen.queryByText('First output')).not.toBeInTheDocument();
  fireEvent.click(trigger);
  expect(onOpenTool).toHaveBeenCalledWith(tool);
  view.rerender(<ConversationProgressPending agent={agent} {...props} tool={{...tool,status:'completed'}}/>);
  expect(trigger).toHaveTextContent('完成');
  view.rerender(<ConversationProgressPending agent={agent} {...props} tool={{...tool,status:'failed'}}/>);
  expect(trigger).toHaveTextContent('失败');
});
const previous:ConversationProgressSegment={id:'segment',start_at:startedAt,end_at:null,end_reason:null,elapsed_ms:null,tokens:{total_tokens:1000},requests:1,tool_calls:2,tool_rounds:1,complete:true};
const live:ConversationProgressStatistics={turn_id:'turn',tokens:null,requests:2,tool_calls:4,tool_rounds:2,complete:true,segment:{...previous,tokens:{total_tokens:1200},requests:2,tool_calls:4,tool_rounds:2}};
it('shows this update usage without reusing cumulative segment totals',()=>{
  expect(pendingProgressStatistics(live,previous,true)).toMatchObject({tokens:{total_tokens:200},requests:1,tool_calls:2,tool_rounds:1});
  expect(pendingProgressStatistics({...live,segment:previous},previous,true)?.tokens).toBeNull();
});
it('keeps usage unknown across missing, incomplete, changed or regressing baselines',()=>{
  expect(pendingProgressStatistics(live,undefined,true)).toBeNull();expect(pendingProgressStatistics(live,{...previous,id:'other'},true)).toBeNull();
  expect(pendingProgressStatistics(live,{...previous,complete:false},true)).toBeNull();expect(pendingProgressStatistics(live,{...previous,requests:9},true)).toBeNull();
  expect(pendingProgressStatistics(null,previous,true)).toBeNull();
});

it('subtracts both the total and each priced token category for a pending Item',()=>{
  const prior={...previous,cost:{amount:7,unit:'credits',complete:true,breakdown:{input:1,cache:2,output:4,reasoning:3}}};
  const segment={...live.segment!,cost:{amount:12,unit:'credits',complete:true,breakdown:{input:2,cache:3,output:7,reasoning:5}}};
  const pending=pendingProgressStatistics({...live,segment},prior,true);
  expect(pending?.interval?.cost).toMatchObject({amount:5,breakdown:{input:1,cache:1,output:3,reasoning:2}});
  expect(pending?.interval?.tokens).toEqual({total_tokens:200});
});

it('uses the first native step after an insertion without a baseline from the previous Progress',()=>{
  const segment={...previous,id:'after-input',requests:1,tokens:{total_tokens:600}};
  const step={...segment,shared_messages:1,segment_id:segment.id,after_message_id:null,after_sequence:null,start_at:startedAt};
  expect(pendingProgressStatistics({...live,segment,step},undefined,false)?.interval).toEqual(step);
  expect(pendingProgressStatistics({...live,segment,step},previous,true,{id:'previous-item'})).toBeNull();
});

it('shows a 100-character summary with the full preview available on hover',()=>{
  const command='echo '+ '界'.repeat(100)+' tail';
  render(<ConversationProgressPending agent={agent} number={7} startedAt={startedAt} now={now} statistics={null} connected tool={{...tool,input_preview:command}}/>);
  const label=document.querySelector('.session-chat-live-tool .conversation-card-title')!;
  expect(label.textContent).toBe('echo '+ '界'.repeat(95)+'…');
  expect(label).toHaveAttribute('title',command);
});
it('flattens multiline commands and leaves short commands intact',()=>{
  render(<ConversationProgressPending agent={agent} number={7} startedAt={startedAt} now={now} statistics={null} connected tool={{...tool,input_preview:'echo one\n  echo two'}}/>);
  expect(document.querySelector('.session-chat-live-tool .conversation-card-title')).toHaveTextContent('echo one echo two');expect(document.querySelector('.session-chat-live-tool .conversation-card-title')).not.toHaveTextContent('…');
});
it('hides unavailable elapsed time instead of displaying an empty timing placeholder',()=>{
 const props={number:7,now,statistics:null,connected:true};
 const view=render(<ConversationProgressPending agent={agent} {...props} startedAt={null}/>);
 expect(document.querySelector('.session-chat-message-duration')).toBeNull();expect(screen.queryByText(/Elapsed:/)).toBeNull();
 view.rerender(<ConversationProgressPending agent={agent} {...props} startedAt="invalid"/>);
 expect(document.querySelector('.session-chat-message-duration')).toBeNull();
 view.rerender(<ConversationProgressPending agent={agent} {...props} startedAt={startedAt}/>);
 expect(screen.getByText('Elapsed: 12s')).toBeVisible();
});

it('shows the latest native request token snapshot in the active Item',()=>{
 const liveUsage={native_id:'native',observed_at:startedAt,usage:{total:{total_tokens:9000},last:{total_tokens:2400,input_tokens:2200,cached_input_tokens:2100,reasoning_output_tokens:100,output_tokens:200},window:40000}};
 const view=render(<ConversationProgressPending agent={agent} number={7} startedAt={startedAt} now={now} statistics={null} liveUsage={liveUsage} connected tool={tool}/>);
 expect(screen.getByText(/Latest request · 2.4K tokens · input 2.2K · cache 2.1K · output 200/)).toBeVisible();
 view.rerender(<ConversationProgressPending agent={agent} number={7} startedAt={startedAt} now={now} statistics={null} liveUsage={liveUsage} connected tool={tool} showStatistics={false}/>);
 expect(screen.queryByText(/Latest request/)).not.toBeInTheDocument();
});

it('uses activity snapshots only as a fallback and never double-counts a tool already assigned to a recorded request',()=>{
 const fallback=withObservedToolCounts(null,2,'turn');expect(fallback).toMatchObject({tool_calls:2,tool_rounds:1,complete:false,tokens:null});
 const step={...live,sequence:0,segment_id:'segment',tokens:null,tool_calls:0,tool_rounds:0};expect(withObservedToolCounts(step,2,'turn')).toBe(step);
});

it('shows the latest completed tool and time since completion while waiting for the next step',()=>{
  const props={number:1,startedAt,now,statistics:null,connected:true,showStatistics:false};
  const image={...tool,tool_name:'view_image',input_preview:undefined,label:'查看图片 · first.png',status:'completed' as const,completed_at:startedAt};
  const view=render(<ConversationProgressPending agent={agent} {...props} tool={image}/>);
  expect(screen.getByRole('button')).toHaveTextContent('first.png');
  expect(screen.getByRole('button')).toHaveTextContent('等待下一步 12s');
  view.rerender(<ConversationProgressPending agent={agent} {...props} tool={{...image,completed_at:null}}/>);
  expect(screen.getByRole('button')).not.toHaveTextContent('12s');
  view.rerender(<ConversationProgressPending agent={agent} {...props} tool={tool}/>);
  expect(screen.getByRole('button')).not.toHaveTextContent('等待下一步');
});

it('subtracts previous tariff counters from a live segment before showing its prices',()=>{
  const cost=(input:number,requests:number)=>({amount:input/1e6,unit:'USD',complete:true,tariffs:[{
    model:'m',rates:{input:1,cached:0.1,output:2},multiplier:1,requests,
    tokens:{input,cache:0,output:0,reasoning:null,write5:0,write60:0},
  }]});
  const current={...live,segment:{...live.segment!,cost:cost(1200,2)}};
  const prior={...previous,cost:cost(1000,1)};
  expect(pendingProgressStatistics(current,prior,true)?.interval?.cost?.tariffs).toEqual(cost(200,1).tariffs);
  expect(pendingProgressStatistics(current,{...previous,cost:{...prior.cost,tariffs:undefined}},true)?.interval?.cost?.tariffs).toBeUndefined();
});
