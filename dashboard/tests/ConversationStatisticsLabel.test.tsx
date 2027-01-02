import {reading} from './metric-reading';
import type {UsageTariffGroup} from '../src/lib/api';
import {ConversationBoundary} from '../src/components/ConversationBoundary';
import {fireEvent,render,screen,within} from '@testing-library/react';
import {describe,expect,it} from 'vitest';
import {ConversationStatisticsLabel} from '../src/components/ConversationStatisticsLabel';
import {englishMetadataDuration,metadataDurationTitle,metadataTimestampTitle} from '../src/lib/conversation-timing';
const base={sequence:1,turn_id:'turn',tokens:{total_tokens:1000},requests:3,tool_calls:8,tool_rounds:4,complete:true};
const interval={tokens:{total_tokens:200},requests:1,tool_calls:2,tool_rounds:1,complete:true,shared_messages:1};
const label=()=>document.querySelector('.session-chat-message-statistics')!;
it('keeps unknown brief segment amounts and cache rate distinct from zero and supports older rows',()=>{
 const usage={before_tokens:38000,after_tokens:null,total_tokens:120,complete:true,costs:[
   {unit:'USD',amount:0.25,complete:true},{unit:'CNY',amount:1.5,complete:true},
 ]};
 const view=render(<ConversationBoundary kind="brief" usage={usage}/>);
 expect(screen.queryByRole('button',{name:'查看本段用量明细'})).toBeNull();
 expect(screen.getByRole('separator')).toHaveTextContent('本段 120 Token');
 view.rerender(<ConversationBoundary kind="brief" usage={{...usage,requests:1,tool_calls:0,
   tokens:{input_tokens:100,cached_input_tokens:null,output_tokens:20,reasoning_output_tokens:null,total_tokens:120}}}/>);
 fireEvent.click(screen.getByRole('button',{name:'查看本段用量明细'}));
 const tip=screen.getByRole('tooltip');
 expect(tip).toHaveTextContent('缓存率 —');
 expect(tip).toHaveTextContent('0 次工具调用');
 expect(within(tip).getByRole('row',{name:/合计/})).toHaveAccessibleName('合计 120 0.25 1.50');
 expect(within(tip).getByRole('row',{name:/未缓存输入/})).toHaveAccessibleName('未缓存输入 — — —');
 fireEvent.pointerDown(document.body);
 expect(screen.queryByRole('tooltip')).toBeNull();
});
describe('English message metadata',()=>{
 it('keeps totals and token categories separate across currencies',()=>{
  const costs=[{unit:'CNY',amount:0.01,complete:true,breakdown:{input:0.004,cache:0.006,output:0,reasoning:null}},
    {unit:'USD',amount:1.51,complete:true,breakdown:{input:0.004,cache:0.006,output:1.5,reasoning:null}}];
  render(<ConversationStatisticsLabel statistics={{...base,tokens:{total_tokens:12400000},costs}}/>);
  expect(label()).toHaveTextContent('12.4M (0.01 / 1.51)');
  for(const key of ['uncached input','cached input']){
   expect(screen.getAllByLabelText('Estimated '+key).map(el=>el.textContent)).toEqual(['<0.01','<0.01']);
  }
  expect(label().getAttribute('title')).not.toMatch(/USD|CNY|[$¥]/);
  expect(label()).toHaveAttribute('title',expect.stringContaining('Estimated: 0.01'));
 });
 it('shows fixed field/value ordering and rounds before calls for the current interval',()=>{
  render(<ConversationStatisticsLabel interval statistics={{...base,interval}}/>);expect(label()).toHaveTextContent('200 (—)｜—｜—｜—｜— · 1 round | 2 calls');expect(label()).toHaveAttribute('title',expect.stringContaining('Usage for this Item'));
 });
 it('uses conclusion interval data instead of native turn totals',()=>{
  render(<ConversationStatisticsLabel statistics={{...base,interval,conclusion:{...interval,start_at:null,end_at:null,elapsed_ms:null}}}/>);expect(label()).not.toHaveTextContent('summary ·');expect(label()).toHaveTextContent('200 (—)｜');expect(label()).not.toHaveTextContent('1K');expect(label()).toHaveAttribute('title',expect.stringContaining('Usage between completed Final boundaries'));
 });
 it('emphasizes the total cost in the usage row',()=>{
  render(<ConversationStatisticsLabel interval statistics={{...base,interval:{...interval,cost:{amount:1.267,unit:'credits',complete:true}}}}/>);
  expect(label().textContent).toMatch(/^200 \(0.05\)｜/);expect(label()).not.toHaveTextContent('Est. USD');expect(label()).not.toHaveTextContent('step ·');
  const total=screen.getByLabelText('Estimated total');
  expect(total).toHaveTextContent('0.05');
  expect(total).toHaveClass('session-chat-estimated-cost--total');
  expect(document.querySelector('.session-chat-tool-counts')).toHaveTextContent('1 round | 2 calls');
  expect(document.querySelector('.session-chat-estimated-cost')).not.toHaveTextContent('Est. Cr');
 });
 it('explains an unavailable estimate without substituting zero or cumulative Credit',()=>{
  render(<ConversationStatisticsLabel interval statistics={{...base,cost:{amount:100,unit:'credits',complete:true},interval:{...interval,cost:{amount:null,unit:'credits',complete:false}}}}/>);
  const total=screen.getByLabelText('Estimated total');
  expect(total).toHaveTextContent('—');
  expect(total).not.toHaveClass('session-chat-estimated-cost--total');
  expect(label()).not.toHaveTextContent('100');
  expect(label()).toHaveAttribute('title',expect.stringContaining('Pricing is unavailable'));
 });
 it('uses the same parentheses for every token count with API currency',()=>{
  const tokens={total_tokens:120,input_tokens:100,cached_input_tokens:60,reasoning_output_tokens:5,output_tokens:20};
  render(<ConversationStatisticsLabel statistics={{...base,tokens,cost:{amount:0.03,unit:'CNY',basis:'api',complete:true,breakdown:{input:0.01,cache:0.002,reasoning:0.001,output:0.018}}}}/>);
  expect(label()).toHaveTextContent('120 (0.03 | 60.00%)｜40 (0.01)｜60 (<0.01 | 60%)｜5 (<0.01)｜20 (0.02)');
 });
 it('does not split or duplicate a shared model request',()=>{
  render(<ConversationStatisticsLabel interval statistics={{...base,interval:{...interval,shared_messages:2}}}/>);expect(label()).toHaveTextContent('Shared request');expect(label()).toHaveAttribute('title',expect.stringContaining('2 updates share the same model request'));expect(label()).toHaveAttribute('title',expect.stringContaining('200 tokens'));
 });
 it('marks incomplete counters as lower bounds',()=>{
  render(<ConversationStatisticsLabel interval statistics={{...base,interval:{...interval,complete:false}}}/>);expect(label()).toHaveTextContent('≥200 (—)｜');expect(label()).toHaveTextContent('≥1 round | ≥2 calls');
 });
 it('keeps legacy snapshots described as cumulative usage',()=>{
  render(<ConversationStatisticsLabel interval statistics={base}/>);expect(label()).toHaveTextContent('1K (—)｜');expect(label()).toHaveTextContent('3 rounds | 8 calls');expect(label()).toHaveAttribute('title',expect.stringContaining('Cumulative usage'));
 });
 it('shows cache hit percentage beside cached input and provides exact counters and pricing in the tooltip',()=>{
  const tokens={total_tokens:10200,input_tokens:10000,cached_input_tokens:9999,reasoning_output_tokens:50,output_tokens:200};
  render(<ConversationStatisticsLabel interval statistics={{...base,interval:{...interval,tokens,cost:{amount:3.21,unit:'credits',complete:true,rate_date:'2026-11-14'}}}}/>);
  expect(label()).toHaveTextContent('10.2K (0.13 | 99.99%)｜1 (—)｜10K (— | 99.99%)｜50 (—)｜200 (—)');expect(screen.getByText(reading('99.99%'))).toHaveAttribute('class','session-chat-cache-hit');expect(label()).toHaveAttribute('title',expect.stringContaining('Input 1 (uncached); Cache 9,999; total input 10,000'));expect(label()).toHaveAttribute('title',expect.stringContaining('included in Output'));
 });
 it('shows the recorded cache rate for incomplete usage when total and output determine input',()=>{
  const tokens={total_tokens:1000,input_tokens:null,cached_input_tokens:800,reasoning_output_tokens:20,output_tokens:100};
  render(<ConversationStatisticsLabel interval statistics={{...base,interval:{...interval,coverage:'partial',reasons:['missing_usage'],complete:false,tokens}}}/>);
  expect(label()).toHaveTextContent('1K (— | 88.89%)｜100｜800 (88.89%)｜20｜100');
  expect(label()).toHaveAttribute('title',expect.stringContaining('total input 900; cache hit 88.89%'));
  expect(label()).toHaveAttribute('title',expect.stringContaining('有请求未上报完整用量'));
 });
 it('keeps cache ratios unknown when native counters conflict',()=>{
  const tokens={total_tokens:1000,input_tokens:900,cached_input_tokens:800,reasoning_output_tokens:20,output_tokens:100};
  render(<ConversationStatisticsLabel interval statistics={{...base,interval:{...interval,reasons:['counter_mismatch'],complete:false,tokens}}}/>);
  expect(label()).toHaveTextContent('≥1K (—)｜—｜≥800 (—)｜≥20｜≥100');
 });
 it('shows credit breakdown beside each token category',()=>{
  const tokens={total_tokens:1100,input_tokens:1000,cached_input_tokens:900,reasoning_output_tokens:20,output_tokens:100};
  render(<ConversationStatisticsLabel statistics={{...base,tokens,cost:{amount:3,unit:'credits',complete:true,breakdown:{input:1,cache:0.5,reasoning:0.3,output:1.5}}}}/>);
  expect(label()).toHaveTextContent('1.1K (0.12 | 90.00%)｜100 (0.04)｜900 (0.02 | 90%)｜20 (0.01)｜100 (0.06)');
  expect(document.querySelectorAll('.session-chat-estimated-cost')).toHaveLength(5);
  expect(document.querySelectorAll('.session-chat-estimated-cost--total')).toHaveLength(1);
  expect(screen.getByLabelText('Estimated uncached input')).not.toHaveClass('session-chat-estimated-cost--total');
 });
 it('keeps zero-input and invalid cache ratios unknown and suppresses inapplicable Credit fields',()=>{
  const view=render(<ConversationStatisticsLabel statistics={{...base,tokens:{input_tokens:0,cached_input_tokens:0,total_tokens:0},cost:null}}/>);expect(label()).not.toHaveTextContent('Est. Cr');expect(screen.getByLabelText(/Cache hit rate/)).toHaveTextContent('—');
  view.rerender(<ConversationStatisticsLabel statistics={{...base,tokens:{input_tokens:100,cached_input_tokens:101,total_tokens:100},cost:null}}/>);expect(screen.getByLabelText(/Cache hit rate/)).toHaveTextContent('—');
  expect(label()).toHaveAttribute('title',expect.stringContaining('Input unknown (uncached)'));
 });
 it('distinguishes a fully cached request from one with missing cache counters',()=>{
  const full={input_tokens:100,cached_input_tokens:100,output_tokens:20,total_tokens:120};
  const view=render(<ConversationStatisticsLabel statistics={{...base,tokens:full,cost:null}}/>);
  expect(label()).toHaveTextContent('120｜0｜100 (100%)');
  view.rerender(<ConversationStatisticsLabel statistics={{...base,tokens:{...full,cached_input_tokens:null},cost:null}}/>);
  expect(label()).toHaveTextContent('120｜总输入 100｜—');
  expect(label()).toHaveAttribute('title',expect.stringContaining('total input 100'));
 });
 it('marks partial credit estimates and never rounds tiny positive estimates to zero',()=>{
  render(<ConversationStatisticsLabel statistics={{...base,cost:{amount:.00001,unit:'credits',complete:false}}}/>);expect(label()).toHaveTextContent('<0.01*');
 });
 it('does not invent zero counters for unavailable statistics',()=>{
  render(<ConversationStatisticsLabel statistics={null} interval/>);expect(label()).toHaveTextContent('— rounds | — calls');expect(label()).not.toHaveTextContent('0 calls');
 });
 it('distinguishes a pending receipt from a recorded zero-tool request',()=>{
  const pending={...interval,coverage:'pending' as const,complete:false,tokens:null,requests:0,tool_calls:0,tool_rounds:0};
  const view=render(<ConversationStatisticsLabel interval statistics={{...base,interval:pending}}/>);
  expect(label()).toHaveTextContent(/^等待用量回执$/);
  view.rerender(<ConversationStatisticsLabel interval statistics={{...base,interval:{...pending,tool_calls:2,tool_rounds:1}}}/>);
  expect(label()).toHaveTextContent('— rounds | 2 calls');
  view.rerender(<ConversationStatisticsLabel interval statistics={{...base,interval:{...pending,coverage:'complete',complete:true,requests:1,tokens:{total_tokens:200}}}}/>);
  expect(label()).toHaveTextContent('1 round | 0 calls');
  expect(label()).not.toHaveTextContent('等待用量回执');
 });
 it('uses English units and timing tooltips',()=>{
  expect(englishMetadataDuration('本轮耗时 1时2分3秒')).toBe('1h 2m 3s');expect(englishMetadataDuration('耗时 19秒')).toBe('19s');expect(metadataDurationTitle('commentary')).toMatch(/^Time between/);expect(metadataTimestampTitle({id:'a',role:'assistant',text:'',timestamp:'2026-11-03T01:00:00Z'},true)).toMatch(/^Progress completion time:/);
 });
});
it('updates each token category with its Equivalent estimate while a Progress is live',()=>{
 const tokens={total_tokens:1100000,input_tokens:1000000,cached_input_tokens:900000,reasoning_output_tokens:10000,output_tokens:100000};
 const statistics={...base,interval:{...interval,tokens,cost:{amount:1.29,unit:'USD',basis:'public_usd_reference',complete:true,rate_date:'2026-11-22',breakdown:{input:0.2,cache:0.09,reasoning:0.1,output:1}}}};
 const view=render(<ConversationStatisticsLabel interval statistics={statistics}/>);
 expect(label()).toHaveTextContent('1.1M (1.29 | 90.00%)｜100K (0.20)｜900K (0.09 | 90%)｜10K (0.10)｜100K (1.00)');
 expect(label()).toHaveAttribute('title',expect.stringContaining('Equivalent estimate based on public model tariffs'));
 view.rerender(<ConversationStatisticsLabel interval statistics={{...statistics,interval:{...statistics.interval,cost:{...statistics.interval.cost,amount:1.58,breakdown:{input:0.3,cache:0.08,reasoning:0.2,output:1.2}}}}}/>);
 expect(label()).toHaveTextContent('1.1M (1.58 | 90.00%)｜100K (0.30)｜900K (0.08 | 90%)｜10K (0.20)｜100K (1.20)');
});

it('shows each context reading against its own window without capping the percentage or treating segment totals as occupancy',()=>{
 const usage={before_tokens:244743,after_tokens:37422,total_tokens:31547765,complete:true,costs:[]};
 const view=render(<ConversationBoundary kind="compact" usage={usage} before_window={262144} after_window={128000}/>);
 const boundary=screen.getByRole('separator');
 expect(boundary).toHaveTextContent('上下文 244,743 (93.4%) → 37,422 (29.2%) Token');
 expect(boundary).toHaveTextContent('本段 31,547,765 Token');
 view.rerender(<ConversationBoundary kind="compact" before_tokens={0} after_tokens={110} before_window={100} after_window={100}/>);
 expect(boundary).toHaveTextContent('0 (0%) → 110 (110%) Token');
 view.rerender(<ConversationBoundary kind="compact" before_tokens={100} before_window={0}/>);
 expect(boundary).toHaveTextContent('100 → — Token');
 expect(boundary).not.toHaveTextContent('%');
});
it('labels aggregate input when the provider omits the cache and reasoning split',()=>{
 render(<ConversationStatisticsLabel statistics={{...base,cost:null,tokens:{total_tokens:16000,input_tokens:15910,output_tokens:90}}}/>);
 expect(label()).toHaveTextContent('16K｜总输入 15.9K｜—｜—｜90');
 expect(label().title).toContain('未返回缓存明细');
});

it('compacts each token field while preserving precise costs and unknown legacy prices',()=>{
 const tokens={total_tokens:12600,input_tokens:12469,cached_input_tokens:10400,reasoning_output_tokens:8,output_tokens:131};
 const tariffs=[{model:'example',requests:1,multiplier:0.09,rates:{input:2,cached:0.1,output:10},tokens:{input:2069,cache:10400,output:131,reasoning:8,write5:0,write60:0}}];
 const cost={unit:'USD',amount:0.00058392,complete:true,tariffs,breakdown:{input:0.00037242,cache:0.0000936,output:0.0001179,reasoning:0.0000072}};
 const view=render(<ConversationStatisticsLabel statistics={{...base,tokens,cost}}/>);
 const field=(key:string)=>label().querySelector(`[data-usage="${key}"]`)!;
 for(const [key,n,price,amount] of [['total','12.6K','2','0.00058392'],['input','2.07K','2','0.00037242'],['cache','10.4K','0.1','0.0000936'],['reasoning','8','10','0.0000072'],['output','131','10','0.0001179']]){
  fireEvent.mouseEnter(field(key));
  const tip=screen.getByRole('tooltip');
  if(key==='total')expect(within(tip).getByRole('row',{name:'输入 2.07K 2 0.00037242'})).toBeVisible();
  else expect(tip).toHaveTextContent(price);
  for(const text of [n+' Token','example','×0.09',amount])expect(tip).toHaveTextContent(text);
  expect(tip).not.toHaveTextContent(/USD|CNY|[$¥]/);
  if(key==='cache')expect(tip).toHaveTextContent('总输入 12.47K Token');
  if(key==='reasoning')expect(tip).toHaveTextContent('已含在输出');
  fireEvent.mouseLeave(field(key));
  expect(screen.queryByRole('tooltip')).toBeNull();
 }
 fireEvent.click(label().querySelector('.session-chat-cache-hit')!);
 expect(screen.getByRole('tooltip')).toHaveTextContent('缓存命中');
 fireEvent.pointerDown(document.body);
 expect(screen.queryByRole('tooltip')).toBeNull();
 view.rerender(<ConversationStatisticsLabel statistics={{...base,tokens,cost:{...cost,tariffs:undefined}}}/>);
 fireEvent.focus(field('output'));
 expect(screen.getByRole('tooltip')).toHaveTextContent('未记录');
 expect(screen.getByRole('tooltip')).toHaveTextContent('0.0001179');
 fireEvent.keyDown(field('output'),{key:'Escape'});
 expect(screen.queryByRole('tooltip')).toBeNull();
});

describe('answer price summary',()=>{
 const group=(input:number,cache:number,output:number)=>({
  model:'grok-4.7',requests:1,multiplier:1,rates:{input:2,cached:0.5,output:6},
  tokens:{input,cache,output,reasoning:null,write5:0,write60:0},
 });
 function show(tariffs:UsageTariffGroup[],total_tokens:number,amount:number){
  render(<ConversationStatisticsLabel statistics={{...base,tokens:{total_tokens},cost:{unit:'USD',complete:true,tariffs,amount}}}/>);
  fireEvent.mouseEnter(label().querySelector('[data-usage="total"]')!);
  return within(screen.getByRole('tooltip'));
 }
 it('updates the total tooltip cache rate and its color with the recorded input',()=>{
  const summary=(input:number,cache:number,mismatch=false)=>{
   const tokens={input_tokens:input,cached_input_tokens:cache,output_tokens:663,total_tokens:input+663};
   const cost={unit:'USD',complete:true,amount:null,tariffs:[group(input-cache,cache,663)]};
   return <ConversationStatisticsLabel interval statistics={{...base,interval:{...interval,tokens,cost,reasons:mismatch?['counter_mismatch']:[]}}}/>;
  };
  const view=render(summary(89367,89330));
  fireEvent.mouseEnter(label().querySelector('[data-usage="total"]')!);
  const tip=within(screen.getByRole('tooltip'));
  const cacheHeader=()=>tip.getByRole('rowheader',{name:/缓存/});
  expect(cacheHeader()).toHaveTextContent('缓存 (99.96%)');
  expect(tip.getByText('99.96').style.color).toContain('--usage-low');
  view.rerender(summary(100,0));
  expect(cacheHeader()).toHaveTextContent('缓存 (0.00%)');
  expect(tip.getByText('0.00').style.color).toContain('--usage-high');
  view.rerender(summary(100,100));
  expect(cacheHeader()).toHaveTextContent('缓存 (100.00%)');
  view.rerender(summary(100,90,true));
  expect(cacheHeader()).toHaveTextContent(/^缓存$/);
  view.rerender(summary(0,0));
  expect(cacheHeader()).toHaveTextContent(/^缓存$/);
 });
 it('shows one summary for repeated model requests with exact amounts',()=>{
  const tip=show([group(4223,105472,4492),group(6119,109568,5108),group(11639,115584,4652)],366857,0.294786);
  expect(tip.getAllByText('grok-4.7')).toHaveLength(1);
  expect(tip.getByText('3 轮')).toBeVisible();
  for(const row of ['输入 21.98K 2 0.043962','缓存 330.62K 0.5 0.165312','输出 14.25K 6 0.085512']){
   expect(tip.getByRole('row',{name:row})).toBeVisible();
  }
  expect(tip.getByText(reading('366.86K Token'))).toBeVisible();
  expect(tip.getByText(reading('0.294786'))).toBeVisible();
 });
 it('keeps compact counts separate from the raw counts used for prices',()=>{
  const tip=show([group(88979,3444548,7397)],3540924,1.944614);
  expect(tip.getByText(reading('3.54M Token'))).toBeVisible();
  for(const row of ['输入 88.98K 2 0.177958','缓存 3.44M 0.5 1.722274','输出 7.4K 6 0.044382']){
   expect(tip.getByRole('row',{name:row})).toBeVisible();
  }
 });
 it('uses billions for large totals',()=>{
  const tip=show([group(0,3230000000,0)],3230000000,1615);
  expect(tip.getByText(reading('3.23B Token'))).toBeVisible();
 });
 it('keeps 100 rounds in one table and counts requests in pre-aggregated groups',()=>{
  const tariffs=Array.from({length:99},()=>group(1,2,3));
  tariffs[0]={...group(2,4,6),requests:2};
  const tip=show(tariffs,600,0.0021);
  expect(tip.getByText('100 轮')).toBeVisible();
  expect(tip.getAllByRole('row')).toHaveLength(4);
  expect(tip.getByRole('row',{name:'输入 100 2 0.0002'})).toBeVisible();
 });
 it('applies the original rate and multiplier before summing mixed models and cache writes',()=>{
  const second=group(200,0,0);
  const tip=show([group(100,0,0),{...second,model:'other',multiplier:2,
   rates:{...second.rates,input:4,cache_write_5m:5,cache_write_1h:8},
   tokens:{...second.tokens,write5:20,write60:10}}],330,0.00216);
  expect(tip.getByText('grok-4.7 等 2 个模型')).toBeVisible();
  expect(tip.getByText('倍率 ×1–2')).toBeVisible();
  expect(tip.getByRole('row',{name:'输入 300 2–4 0.0018'})).toBeVisible();
  expect(tip.getByRole('row',{name:'写入 5m 20 5 0.0002'})).toBeVisible();
  expect(tip.getByRole('row',{name:'写入 1h 10 8 0.00016'})).toBeVisible();
 });
 it('distinguishes missing cache prices from a zero subtotal',()=>{
  const missing=group(1,10,0);
  const tip=show([group(1,10,0),{...missing,rates:{...missing.rates,cached:null}}],22,0.000009);
  expect(tip.getByRole('row',{name:'缓存 20 — —'})).toBeVisible();
  expect(tip.getByRole('row',{name:'输出 0 6 0'})).toBeVisible();
 });
});

it('shows a two-decimal cache rate with the compact total only for valid input counters',()=>{
 const tokens={total_tokens:71800,input_tokens:71000,cached_input_tokens:70290,output_tokens:800};
 const usage={...base,tokens,cost:{amount:0.01,unit:'USD' as const,basis:'api' as const,complete:true}};
 const view=render(<ConversationStatisticsLabel statistics={usage}/>);
 expect(label().querySelector('[data-usage="total"]')).toHaveTextContent('71.8K (0.01 | 99.00%)');
 view.rerender(<ConversationStatisticsLabel statistics={{...usage,tokens:{...tokens,cached_input_tokens:null}}}/>);
 expect(label().querySelector('[data-usage="total"]')).toHaveTextContent(/^71.8K \(0.01\)$/);
});
