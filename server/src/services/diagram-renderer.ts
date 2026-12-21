import {fileURLToPath} from 'node:url';
import {createServiceWorker} from './service-worker.js';
import {z} from 'zod';

export const diagramInput = z.object({
  type: z.enum(['mermaid','svg','table']),
  content: z.string().trim().min(1).max(65536),
  theme: z.enum(['light','dark']).default('light'),
  width: z.number().int().min(280).max(1600).default(860),
  scale: z.number().int().min(1).max(3).default(2),
}).strict().refine(input => input.type !== 'mermaid' || input.content.length <= 12000, {path:['content']});
export type DiagramInput = z.infer<typeof diagramInput>;
export type RenderedDiagram = {png:Buffer; width:number; height:number; svg?:string};
export class DiagramError extends Error {}

const bundle = process.env.AGENTMANAGER_DIAGRAM_ASSETS || fileURLToPath(new URL('../../../dashboard/dist/diagram-renderer/', import.meta.url));

// Browser startup, Playwright protocol traffic and PNG decoding stay off
// the API event loop. Each request gets a fresh worker and browser profile.
export async function renderDiagram(input: DiagramInput): Promise<RenderedDiagram> {
  const worker = createServiceWorker(import.meta.url,'diagram-worker',{input,assets:bundle},192);
  let timer: NodeJS.Timeout | undefined;
  try {
    return await new Promise<RenderedDiagram>((resolve,reject) => {
      timer = setTimeout(() => reject(new DiagramError('渲染工作线程超时')),22000);
      worker.once('error',reject);
      worker.once('exit',() => reject(new Error('Renderer exited without a result')));
      worker.once('message',result => {
        if ('error' in result) return reject(result.error ? new DiagramError(result.error) : new Error('Renderer unavailable'));
        const {bytes,...metadata} = result;
        resolve({...metadata,png:Buffer.from(bytes.buffer,bytes.byteOffset,bytes.length)});
      });
    });
  } finally {
    clearTimeout(timer);
    await worker.terminate();
  }
}
