import { fileURLToPath } from 'node:url';
import { superviseE2eProcess } from './e2e-process.mjs';

async function startUi() {
  let server;
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    if (!server) process.exit(0);
    void server.close().then(() => process.exit(0), error => {
      console.error(error);
      process.exit(1);
    });
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  process.once('disconnect', stop);
  const { createServer } = await import('../dashboard/node_modules/vite/dist/node/index.js');
  server = await createServer({ mode: 'e2e', server: { host: '127.0.0.1', strictPort: true } });
  await server.listen();
  server.printUrls();
}

if (process.argv[2] === '--fixture-ui' && process.send) await startUi();
else superviseE2eProcess(fileURLToPath(import.meta.url), ['--fixture-ui']);
