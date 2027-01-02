import type { FastifyInstance } from 'fastify';

// Only the dev supervisor requests a reload. Never force a busy child to exit.
export function registerDevReload(app: FastifyInstance, idle: () => boolean, shutdown: () => Promise<void>) {
  let writes = 0;
  let draining = false;
  app.addHook('onRequest', (request, reply, done) => {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method)) {
      if (draining) { void reply.code(503).send({error:'Backend reloading'}); return; }
      writes++;
      reply.raw.once('close', () => { writes--; });
    }
    done();
  });
  process.on('message', message => {
    if (message !== 'dev:reload' || draining || writes || !idle()) return;
    draining = true;
    process.send?.('dev:draining', () => {});
    void shutdown();
  });
  process.once('disconnect', () => { void shutdown(); });
}
