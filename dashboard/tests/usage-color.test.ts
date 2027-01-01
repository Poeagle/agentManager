import {expect,it} from 'vitest';
import {metricColor} from '../src/lib/usage-color';
import {quotaColor} from '../src/lib/quota-color';
import {estimatedCostColor} from '../src/components/estimated-token-cost';

it('uses fixed bands across reports and treats missing readings as unknown',()=>{
  expect(metricColor('quota',3)).toBe(metricColor('quota',4.99));
  expect(metricColor('quota',3)).not.toBe(metricColor('quota',5));
  expect(metricColor('quota',0)).toContain('--usage-low');
  expect(metricColor('quota',100)).toContain('--usage-high');
  expect(metricColor('quota',120)).toBe(metricColor('quota',100));
  for(const unknown of [null,undefined,NaN,Infinity,-1])expect(metricColor('amount',unknown)).toBeUndefined();
  expect(estimatedCostColor(500,'credits')).toBe(estimatedCostColor(20,'USD'));
});

it('distinguishes remaining resources and cache efficiency from spending',()=>{
  for(const metric of ['balance','remaining','cacheRate'] as const){
    expect(metricColor(metric,0)).toContain('--usage-high');
    expect(metricColor(metric,metric==='balance'?1500:99)).toContain('--usage-low');
    expect(metricColor(metric,null)).toBeUndefined();
  }
  expect(quotaColor(92)).toContain('--usage-low');
  expect(quotaColor(2)).toContain('--usage-high');
  expect(metricColor('amount',1500)).toContain('--usage-high');
  expect(metricColor('quota',92)).toContain('--usage-high');
  expect(metricColor('tokens',2e9)).toContain('--usage-high');
});
