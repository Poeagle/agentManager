import {randomUUID} from 'node:crypto';
import type {FastifyInstance} from 'fastify';
import {DiagramError, diagramInput, renderDiagram} from '../services/diagram-renderer.js';

const lifetime = 5 * 60_000;
const downloadPath = '/diagrams/render/:id/:format';
const download = (id:string, format:string) => ({endpoint_id:'GET /api'+downloadPath, path_params:{id,format}});

type Artifact = {owner:string; expires:number; timer:NodeJS.Timeout; png:Buffer; svg?:Buffer};

// Registered inside agentRoutes so both direct and delegated calls require
// the same live agent_api permissions. No caller-selected filesystem paths.
export function registerDiagramRoutes(app:FastifyInstance) {
  const outputs = new Map<string,Artifact>();
  const active = new Set<string>();
  app.addHook('onClose', async () => {
    for (const output of outputs.values()) clearTimeout(output.timer);
    outputs.clear();
  });

  app.post('/diagrams/render',{bodyLimit:384*1024},async (req,reply) => {
    const parsed = diagramInput.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({error:'无效的渲染参数 '+parsed.error.issues.map(i=>i.path.join('.') || 'body').join(', ')});
    const owner = req.user!.id;
    if (active.has(owner) || active.size >= 2) return reply.code(429).send({error:'渲染繁忙，请稍后逐项提交'});
    active.add(owner);
    const {type,theme,width,scale} = parsed.data;
    try {
      const output = await renderDiagram(parsed.data);
      const svg = output.svg ? Buffer.from(output.svg) : undefined;
      let total = output.png.length + (svg?.length ?? 0);
      for (const item of outputs.values()) total += item.png.length + (item.svg?.length ?? 0);
      if (outputs.size >= 128 || total > 64*1024*1024) return reply.code(429).send({error:'渲染临时空间已满，请稍后重试'});
      const id = randomUUID(), expires = Date.now()+lifetime;
      const timer = setTimeout(() => outputs.delete(id),lifetime).unref();
      outputs.set(id,{png:output.png,svg,owner,expires,timer});
      reply.header('Cache-Control','private, no-store');
      return {theme,container_width:width,scale,expires_at:expires,items:[{
        index:0,type,width:output.width,height:output.height,png:download(id,'png'),
        ...(output.svg && {svg:download(id,'svg')}),
      }]};
    } catch (error) {
      if (error instanceof DiagramError) return reply.code(422).send({error:type+'[0] '+error.message});
      return reply.code(503).send({submission:'rejected',error:type+'[0] 渲染服务不可用，请检查平台渲染资源和 Chromium 沙箱'});
    } finally { active.delete(owner); }
  });

  app.get<{Params:{id:string;format:string}}>(downloadPath,async (req,reply) => {
    const {id,format} = req.params;
    const output = outputs.get(id);
    reply.header('Cache-Control','private, no-store');
    const body = format === 'png' || format === 'svg' ? output?.[format] : undefined;
    if (!output || !body || output.owner !== req.user!.id || output.expires <= Date.now()) {
      return reply.code(404).send({error:'文件不可用或已过期'});
    }
    return reply.header('Content-Disposition','attachment; filename="diagram.'+format+'"')
      .header('Content-Security-Policy',"default-src 'none'; sandbox")
      .header('X-Content-Type-Options','nosniff')
      .type(format === 'png' ? 'image/png' : 'image/svg+xml')
      .send(body);
  });
}
