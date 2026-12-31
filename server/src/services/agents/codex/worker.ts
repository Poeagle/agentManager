import {apiSourceAgents} from '../api-keys.js';
import {createServiceWorker} from '../../service-worker.js';

export function createCodexWorker(
  module: 'usage-report-restore-worker' | 'usage-restore-worker' | 'usage-report-worker' | 'usage-collection-worker' | 'legacy-binding-worker',
  data: Record<string, unknown>,
  maxOldGenerationSizeMb: number,
){
  return createServiceWorker(import.meta.url,module,{...data,apiSourceAgents:apiSourceAgents()},maxOldGenerationSizeMb);
}
