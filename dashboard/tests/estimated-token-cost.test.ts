import {expect,it} from 'vitest';
import {compactUsageCosts,formatEstimatedTokenCost} from '../src/components/estimated-token-cost';

it('shows currency estimates to two decimal places and marks sub-cent amounts',()=>{
 expect(formatEstimatedTokenCost(1.2,'USD',false)).toBe('1.20');
 expect(formatEstimatedTokenCost(1.2,'CNY',true)).toBe('1.20*');
 expect(formatEstimatedTokenCost(0.004,'USD',false)).toBe('<0.01');
 expect(formatEstimatedTokenCost(0.004,'CNY',false)).toBe('<0.01');
});

it('converts Credits to USD and leaves unknown prices unknown',()=>{
 expect(formatEstimatedTokenCost(25,'credits',false)).toBe('1.00');
 expect(formatEstimatedTokenCost(0.004,'credits',false)).toBe('<0.01');
 expect(formatEstimatedTokenCost(null,'USD',false)).toBe('—');
});

it('keeps currencies separate, converts credits once and groups before rounding',()=>{
 const costs=[{unit:'CNY',amount:0,complete:true},{unit:'credits',amount:25,complete:true},
  {unit:'EUR',amount:null,complete:false},{unit:'USD',amount:0.125,complete:true}];
 expect(compactUsageCosts(costs).map(({unit,amount,complete})=>[unit,amount,complete])).toEqual([
  ['CNY',0,true],['USD',1.125,true],['EUR',null,false],
 ]);
 expect(formatEstimatedTokenCost(0,'EUR',true)).toBe('0.00*');
 expect(formatEstimatedTokenCost(0.003,'EUR',false)).toBe('<0.01');
 expect(formatEstimatedTokenCost(Number.NaN,'EUR',false)).toBe('—');
});
