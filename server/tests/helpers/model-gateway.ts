import type { FastifyInstance } from 'fastify';
import { config } from '../../src/config.js';
import { customerModelRoutes } from '../../src/routes/customer-models.js';

// A single test platform port for every agent and customer in this fixture.
export async function listenModelGateway(app: FastifyInstance) {
  const previous = config.port;
  await app.register(customerModelRoutes, { prefix: '/api' });
  app.addHook('onClose', async () => {
    config.port = previous;
  });
  const origin = await app.listen({ port: 0, host: '127.0.0.1' });
  config.port = Number(new URL(origin).port);
  return origin;
}
