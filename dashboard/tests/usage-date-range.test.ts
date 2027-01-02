import {expect,it} from 'vitest';
import {usageDateRange,usageRangeLabel} from '../src/components/usage-date-range';

it('keeps selected dates independent of calendar groups, including leap days and year boundaries',()=>{
 for(const [from,to] of [['2026-11-14','2026-11-15'],['2024-02-28','2024-03-01'],['2025-12-31','2026-01-01']]){
  expect(usageDateRange(from,to)).toEqual({from,to});
 }
 expect(usageRangeLabel({from:'2026-11-14',to:'2026-11-14'})).toBe('2026-11-14');
 expect(usageDateRange('2026-11-15','2026-11-14')).toEqual({from:'2026-11-15',to:'2026-11-14'});
});
it('uses the available dates only for missing bounds, never rounding to whole weeks or months',()=>{
 const available=['2026-11-15','2026-11-14'];
 expect(usageDateRange('','',available)).toEqual({from:'2026-11-14',to:'2026-11-15'});
 expect(usageDateRange('','2026-11-16',available)).toEqual({from:'2026-11-14',to:'2026-11-16'});
 expect(usageDateRange('2026-11-13','',available)).toEqual({from:'2026-11-13',to:'2026-11-15'});
 expect(usageDateRange('','')).toEqual({from:'',to:''});
});
