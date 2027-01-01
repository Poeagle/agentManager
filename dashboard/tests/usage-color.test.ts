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

it('colors remaining quota by the displayed magnitude',()=>{
  for (const remaining of [0,2,25,45,75,92,100]) {
    expect(quotaColor(remaining)).toBe(metricColor('quota',remaining));
  }
  expect(quotaColor(92)).toContain('--usage-high');
  expect(quotaColor(2)).toContain('--usage-low');
});
