import {assignPeriodQuota,quotaShare} from '../src/shared/account-metrics.js';
import {computeIntervals} from '../src/services/agents/codex/quota-ledger.js';
import {describe,it,expect} from 'vitest';
import type {QuotaEvent,QuotaSample} from '../src/services/agents/codex/quota-allocation.js';
const sample=(minute:number,used:number,extra:Partial<QuotaSample>={}):QuotaSample=>({checked_at:`2026-01-01T00:${String(minute).padStart(2,'0')}:00.000Z`,used,reset_at:Date.parse('2026-01-08T00:00:00Z')/1000,email:'a@example.invalid',...extra});
const event=(minute:number,cwd:string,input:number,model='gpt-6.1-sol'):QuotaEvent=>({at:`2026-01-01T00:${String(minute).padStart(2,'0')}:00.000Z`,day:'2026-01-01',hour:'2026-01-01T00:00:00+00:00',cwd,model,tier:null,tokens:JSON.stringify({input_tokens:input,cached_input_tokens:0,output_tokens:0})});

describe('period quota allocation',()=>{
 it.each([
  {points:4,amounts:[53.85,17.35,35.65,7.16],expected:['1.89','0.61','1.25','0.25']},
  {points:49,amounts:[438,470.56,141.58,44.31,1.94,11.87,7.16,4.72,2.62,1.30,.44,.25],expected:['19.08','20.50']},
 ])('allocates the full $points points using unrounded USD totals',({points,amounts,expected})=>{
  const rows=amounts.map(estimated_usd=>({date:'2026-12-28',tokens:{},estimated_usd,actual_quota:0 as number|null}));
  assignPeriodQuota(rows,[{hour:'2026-12-28T00:00:00Z',quota:points}],day=>day);
  expect(rows.slice(0,expected.length).map(row=>row.actual_quota?.toFixed(2))).toEqual(expected);
  expect(rows.reduce((n,row)=>n+row.actual_quota!,0)).toBeCloseTo(points,12);
 });
 it('distinguishes absent readings, zero readings and missing or invalid prices',()=>{
  expect(quotaShare(1,5,0)).toBe(0);
  expect(quotaShare(0,5,2)).toBe(0);
  for(const amount of [null,undefined,-1,Infinity,NaN,6])expect(quotaShare(amount,5,2)).toBeNull();
  for(const points of [null,undefined,-1,Infinity,NaN])expect(quotaShare(1,5,points)).toBeNull();
  expect(quotaShare(0,0,1)).toBeNull();
 });
 it('keeps gaps, resets, unknown prices, pending samples and real zero changes distinct',()=>{
  const check=(last:QuotaSample,model='gpt-6.1-sol',covered=25)=>
    [...computeIntervals([sample(0,1),last],[event(1,'a',100,model)],sample(covered,1).checked_at,'UTC')][0];
  expect(check(sample(20,2))).toMatchObject({reason:'gap',change:null});
  expect(check(sample(5,2,{reset_at:1}))).toMatchObject({reason:'window',change:null});
  expect(check(sample(5,2),'unknown')).toMatchObject({reason:'unknown_weight',change:1});
  expect(check(sample(5,2),undefined,4)).toMatchObject({reason:'pending',change:1});
  expect(check(sample(5,1))).toMatchObject({reason:null,change:0});
 });
});
