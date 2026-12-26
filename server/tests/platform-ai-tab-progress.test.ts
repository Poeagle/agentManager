import {expect,it} from 'vitest';
import {progressExcerpt} from '../src/services/platform-ai/tab-progress.js';
  it('keeps even very small excerpt budgets bounded',()=>{
    for(const limit of [0,1,10,30,1000])expect(progressExcerpt('x'.repeat(10000),limit).length).toBeLessThanOrEqual(limit);
  });
