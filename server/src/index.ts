import { startKnowledgeJournal, stopKnowledgeJournal } from './services/shared-knowledge.js';
import {registerDevReload} from './dev-reload.js';
import { registerStartupRoutes } from './startup-routes.js';
import { initializeArchiveEncryption } from './services/archive-encryption-migration.js';
import {registerApiRoutes,registerApiWebsocket} from './routes/index.js';
import {startAccountUsage,stopAccountUsage} from './services/agents/codex/usage-collector.js';
import {refreshUsageReports,restoreUsageReports,stopUsageReports} from './services/agents/codex/usage-reports.js';
import {collectSessionStatisticsInventory,repairSessionPrices,startSessionStatistics,stopSessionStatistics} from './services/session-statistics.js';
import {startEngineBalance,stopEngineBalance} from './services/agents/codex/engine-balance.js';
import {startModelPricing,stopModelPricing} from './services/agents/model-pricing.js';
import {startProviderBillingSync,stopProviderBillingSync} from './services/agents/codex/provider-billing-sync.js';
import { installApiFallback } from './http-fallback.js';
// Increase libuv thread pool for async execFile / fs operations
process.env.UV_THREADPOOL_SIZE = '16';

// Enrich PATH for desktop-launched environments (task manager, dock, app menu).
// Interactive shells load nvm/fnm/volta via .bashrc/.zshrc, but desktop-launched
// processes inherit the bare session environment which typically lacks these.
import {enrichProcessPath} from './utils/enrich-path.js';
import { toolPath } from './services/agents/management-cli.js';
enrichProcessPath();
process.env.PATH = toolPath();

import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import {resolve,dirname} from 'path';
import {fileURLToPath} from 'url';
import {runRequestedSplit} from './db/maintenance.js';
import {startSdkPrewarm,stopSdkPrewarm} from './services/agents/sdk-prewarm.js';
import {stopSdkPool} from './services/agents/codex/sdk-runtime.js';
import {closeDb,initDb,getDb} from './db/index.js';
import {startHistoryReads} from './services/prompt-context.js';
import {startUsageQueries,warmInsights} from './services/usage-queries.js';
import {startWalCheckpointWorker} from './db/wal-checkpoint.js';
import {initProjects} from './routes/projects.js';
import {installPlatformApiRegistry} from './services/platform-ai/api-registry.js';
import {startDreamScheduler} from './services/knowledge-dreams.js';
import {scheduledWorkInProgress,startScheduledTaskScheduler,stopScheduledTaskScheduler} from './services/scheduled-task-runner.js';
import {initializePlatformSkills, watchBuiltinSkills} from './services/platform-skills.js';
import {migrateLegacyPromptSettings} from './services/legacy-prompt-migration.js';
import {stopDirectoryScan} from './services/resource-breakdown.js';
import {serverResourceSampler} from './services/server-resources.js';
import {backfillTabConversationMemory} from './services/tab-conversation-memory.js';
import {migrateTabStorage,prepareSuperAgentWorkspaces} from './services/tab-storage.js';
import {sweepProgramLogs} from './services/program-logs.js';
import {sweepAllPastes} from './services/paste-cleanup.js';
import {cleanupStaleRunningSessions,startPendingSessionWatchdog,} from './services/session-manager.js';
import {nativeConversationId} from './services/session-identity.js';
import {agentDescriptors,getAgent,agentForSession} from './services/agents/index.js';
import { installRunner } from './services/agents/runner/client.js';
import {detachManagedAgents} from './services/agents/host.js';
import {config} from './config.js';
import {authHook} from './auth.js';
import {appendFile,writeFile} from 'fs/promises';
const timingLogPath = process.env.AGENTMANAGER_TIMING_LOG;
const tlog = (message: string) => {
  if (!timingLogPath) return;
  void appendFile(timingLogPath, `[${new Date().toISOString()}] ${message}\n`).catch(() => {});
};

const __dirname = dirname(fileURLToPath(import.meta.url));
let server: FastifyInstance | null = null;
let shuttingDown = false;
let running = false;
const devRevision = config.isDev ? process.env.AGENTMANAGER_DEV_REVISION : undefined;
let detachRunner: (() => Promise<void>) | undefined;
let stopDreams: (() => Promise<void>) | undefined;
let stopSkillWatcher: (() => Promise<void>) | undefined;
let stopHistoryReads: (() => Promise<void>) | undefined;
let stopUsageQueries: (() => Promise<void>) | undefined;
let stopWalCheckpoint: (() => Promise<void>) | undefined;
const identityRecovery = new AbortController();
let backgroundIdentityRecovery: Promise<void[]> | undefined;

// Event loop lag detector — logs when the event loop is blocked for >100ms
let _lagLast = Date.now();
setInterval(() => {
  const now = Date.now();
  const lag = now - _lagLast - 50; // expected 50ms interval
  _lagLast = now;
  if (lag > 100) {
    tlog(`[LAG] Event loop blocked for ${lag}ms`);
  }
}, 50).unref();

async function start() {
  if (config.manageCodexEngines && !process.env.AGENTMANAGER_CODEX_STREAM_SOCKET?.trim()) {
    process.env.AGENTMANAGER_CODEX_STREAM_SOCKET = config.nativeCodexSocket;
  }
  const app = Fastify({
    logger: {
      level: config.logLevel,
      transport: {
        target: 'pino-pretty',
        options: { colorize: true },
      },
    },
  });
  server = app;
  installPlatformApiRegistry(app);
  if (devRevision) registerDevReload(app,
    () => running && !shuttingDown && !scheduledWorkInProgress() && !hasLiveTurns(),
    () => shutdown(0));

  if (timingLogPath) await writeFile(timingLogPath, '').catch(() => {});

  // Initialize database, load projects from user config, and clean up orphaned sessions
  let t = Date.now();
  try{
    const cutover=await runRequestedSplit(config.dbPath);
    if(cutover)console.log('Offline statistics migration',cutover);
  }catch(error){
    // initDb will independently validate the last committed manifest.
    console.error('Offline statistics migration failed', (error as Error).message);
  }
  const {startUsageArchive}=await import('./services/agents/codex/usage-archive.js');
  await initDb(startUsageArchive);
  await import('./services/agents/codex/management.js').then(module => module.migrateApiWindows());
  await import('./services/agents/api-upstreams.js').then(module => module.migrateEngineKeys());
  process.env.AGENTMANAGER_ARCHIVE_KEY_FILE ??= 'auto';
  tlog(`[STARTUP] initDb: ${Date.now() - t}ms`);
  const archiveStart = Date.now();
  await initializeArchiveEncryption();
  await startKnowledgeJournal();
  tlog(`[STARTUP] archive encryption: ${Date.now() - archiveStart}ms`);

  // Compile on the read-only connections while projects and skills initialize.
  stopUsageQueries=startUsageQueries();

  // Override port from settings DB if not set via env var
  if (!process.env.PORT) {
    try {
      const row = getDb().prepare('SELECT value FROM settings WHERE key = ?').get('server_port') as { value: string } | undefined;
      if (row?.value) {
        const parsed = parseInt(row.value, 10);
        if (parsed > 0 && parsed < 65536) config.port = parsed;
      }
    } catch {}
  }

  t = Date.now();
  await initProjects();
  await migrateLegacyPromptSettings();
  const skillsRoot = await initializePlatformSkills();
  if (process.env.npm_lifecycle_event === 'dev') {
    try { stopSkillWatcher = watchBuiltinSkills(skillsRoot); }
    catch (error) { console.warn('Builtin Skill watcher unavailable', error); }
  }
  tlog(`[STARTUP] initProjects: ${Date.now() - t}ms`);
  t = Date.now();
  if (process.env.NODE_ENV !== 'test' && !process.env.AGENTMANAGER_TEST_INLINE_AGENTS) detachRunner = installRunner(app.log);
  await cleanupStaleRunningSessions();
  tlog(`[STARTUP] cleanupStale: ${Date.now() - t}ms`);
  t = Date.now();
  const failedWorkspaces = prepareSuperAgentWorkspaces();
  if (failedWorkspaces) app.log.warn({failedWorkspaces}, 'Some superAgent workspaces need attention');
  const migrated = await migrateTabStorage();
  tlog(`[STARTUP] migrateTabStorage: ${Date.now() - t}ms`);
  if (Object.values(migrated).some(Boolean)) app.log.info(migrated, 'Agent storage migration');
  void sweepProgramLogs();
  setInterval(sweepProgramLogs, 12 * 60 * 60 * 1000).unref();
  void sweepAllPastes();
  setInterval(sweepAllPastes, 12 * 60 * 60 * 1000).unref();
  startPendingSessionWatchdog();
  startScheduledTaskScheduler();
  stopDreams = startDreamScheduler();
  startEngineBalance();
  if (config.manageCodexEngines) startSdkPrewarm();
  startSessionStatistics();
  stopHistoryReads=startHistoryReads();
  startProviderBillingSync();
  serverResourceSampler.start();

  // Plugins
  await app.register(cors, {
    origin: config.isDev ? true : false,
  });
  await registerApiWebsocket(app);

  // Auth: gate every /api/* behind login (public allowlist lives in authHook).
  app.addHook('onRequest', authHook);
  installApiFallback(app);
  await registerApiRoutes(app);

  registerStartupRoutes(app, shutdown, devRevision);

  // Serve dashboard in production
  if (!config.isDev) {
    const dashboardPath = resolve(__dirname, '../../dashboard/dist');
    await app.register(fastifyStatic, {
      root: dashboardPath,
      prefix: '/',
      cacheControl: false,
    });

    // No-cache for index.html so Electron always picks up new builds
    app.addHook('onSend', async (_req, reply, payload) => {
      const ct = reply.getHeader('content-type');
      if (typeof ct === 'string' && ct.includes('text/html')) {
        reply.header('Cache-Control', 'no-cache, no-store, must-revalidate');
      }
      return payload;
    });

    // SPA fallback
    app.setNotFoundHandler(async (req, reply) => {
      if (req.url.split('?')[0] === '/api' || req.url.startsWith('/api/')) return reply.code(404).send({ error: 'API route not found' });
      reply.header('Cache-Control', 'no-cache, no-store, must-revalidate');
      return reply.sendFile('index.html');
    });
  }

  // Start
  t = Date.now();
  await app.listen({ port: config.port, host: config.host });
  running = true;
  stopWalCheckpoint = startWalCheckpointWorker(getDb(), err => app.log.warn({ err }, 'Background SQLite checkpoint unavailable; using automatic checkpointing'));
  tlog(`[STARTUP] listen: ${Date.now() - t}ms`);
  tlog(`[STARTUP] server ready at ${Math.round(process.uptime() * 1000)}ms`);
  backgroundIdentityRecovery = Promise.all(agentDescriptors().map(async ({ id }) => {
    const identity = getAgent(id).identity;
    if (!identity.recoverInBackground || identityRecovery.signal.aborted) return;
    const started = Date.now();
    try {
      await identity.recoverInBackground(identityRecovery.signal);
      if (!identityRecovery.signal.aborted) {
        const durationMs = Date.now() - started;
        tlog(`[BACKGROUND] ${id} identity recovery: ${durationMs}ms`);
        app.log.info({ agent: id, durationMs }, 'Background session identity recovery finished');
      }
    } catch (err) {
      app.log.warn({ err, agent: id }, 'Background session identity recovery failed');
    }
  }));
  const refreshReports = (first?:import('./services/agents/codex/usage-collector.js').PublishedAccount) => refreshUsageReports(first).catch((error: NodeJS.ErrnoException) =>
    app.log.warn({code: error.code, errorType: error.name}, 'Codex usage reports unavailable; background retry scheduled'));
  // Schedule quota sampling and inventory at startup. Only scans, recalculation
  // and receipt reconciliation wait for the account index.
  const usageReady = startAccountUsage(async (_,first) => {
    await refreshReports(first);
    warmInsights();
  }, collectSessionStatisticsInventory);
  void usageReady.then(ready => {
    if (ready && !shuttingDown) {warmInsights();void refreshReports();}
  });
  startModelPricing(async signal => {
    // A retained provider receipt needs the restored account ledger.
    await usageReady;
    if (signal.aborted) return;
    const started = performance.now();
    const changed = await repairSessionPrices(signal);
    if (!signal.aborted) app.log.info({changed, elapsedMs:Math.round(performance.now()-started)}, 'Price repair worker finished');
  });
  void restoreUsageReports().catch(() => app.log.warn('Unable to restore account usage reports'));
  void backfillTabConversationMemory(() => !shuttingDown).then(result => {
    if (result) app.log.info(result,'Agent conversation archive backfill');
  }, err => app.log.warn({err},'Agent conversation archive backfill failed'));
  console.log(`\n🌊 Agents running at http://localhost:${config.port}`);
  console.log(`   API: http://localhost:${config.port}/api`);
  if (config.isDev) {
    console.log(`   Dashboard: http://localhost:${process.env.VITE_PORT || '42011'} (Vite dev server)`);
  }
}

start().catch((err) => {
  console.error('Agents 启动失败:', err);
  void shutdown(1);
});

function hasLiveTurns() {
  if (agentDescriptors().some(({id})=>getAgent(id).lifecycle.hasActiveTurns?.())) return true;
  const sessions = getDb().prepare(`SELECT id,agent_id,cli_type,agent_session_host,
    native_session_id,claude_session_id,codex_session_id,agent_environment_id,status
    FROM sessions WHERE status IN ('running','detached')`).all() as import('./services/agents/types.js').AgentSession[];
  return sessions.some(session => {
    try {
      const native = nativeConversationId(session);
      if (!native) return false;
      const state = agentForSession(session).runtime.liveExecution?.(session, native, true);
      return state === 'running' || state === 'waiting_for_input';
    } catch {
      return true;
    }
  });
}

// Graceful shutdown: stop accepting work, persist output, detach workers,
// checkpoint, and close the database. Cleanup steps are isolated so one failure
// cannot skip the remaining steps.
async function shutdown(exitCode = 0): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  stopScheduledTaskScheduler();
  await stopSkillWatcher?.();
  console.log('\n🌊 Shutting down Agents...');
  const recordFailure = (step: string, error: unknown) => {
    console.error(`Shutdown ${step} failed:`, error);
    exitCode ||= 1;
  };

  // Local SDK turns still need their tools and live connections while draining.
  const sdkStopped = stopSdkPrewarm();
  await stopDreams?.();
  await sdkStopped;
  if (exitCode === 0) {
    const deadline = AbortSignal.timeout(60_000);
    const drained = agentDescriptors().map(async ({id}) => {
      try { await getAgent(id).lifecycle.drainForShutdown?.(deadline); }
      catch (error) { recordFailure(`${id} turn drain`, error); }
    });
    await Promise.race([Promise.all(drained), new Promise<void>(resolve => {
      deadline.addEventListener('abort', () => {
        console.warn('Timed out waiting for active agent turns during shutdown');
        resolve();
      }, {once:true});
    })]);
  }
  const started = performance.now();
  let phase = 'stop background tasks';
  const slowShutdown = setTimeout(() => console.warn('Shutdown still waiting for', phase), 2000);
  slowShutdown.unref();
  const forceExit = setTimeout(() => process.exit(exitCode || 1), 5000);
  forceExit.unref();

  identityRecovery.abort();
  const closeServer = server?.close().catch((error) => recordFailure('server close', error));
  try { await stopDirectoryScan(); } catch (error) { recordFailure('directory scan stop', error); }
  try { await serverResourceSampler.stop(); } catch (error) { recordFailure('resource sampler stop', error); }
  try { await Promise.all([stopAccountUsage(),stopUsageReports(),stopEngineBalance(),stopModelPricing(),stopProviderBillingSync()]); } catch (error) { recordFailure('scheduler stop', error); }
  try { await stopSdkPool(); } catch (error) { recordFailure('SDK shutdown', error); }
  try { detachManagedAgents();for(const descriptor of agentDescriptors())await getAgent(descriptor.id).quota.shutdown?.(); } catch (error) { recordFailure('quota reader stop', error); }
  phase = 'server connections and close hooks';
  if (closeServer) await closeServer;
  await detachRunner?.();
  phase = 'workers and identity recovery';
  try { await stopSessionStatistics(); } catch (error) { recordFailure('session statistics stop', error); }
  await backgroundIdentityRecovery;
  try { await stopHistoryReads?.(); } catch (error) { recordFailure('history reader stop', error); }
  try { await stopUsageQueries?.(); } catch (error) { recordFailure('usage reader stop', error); }
  try { await stopKnowledgeJournal(); } catch (error) { recordFailure('knowledge journal stop', error); }
  try { await stopWalCheckpoint?.(); } catch (error) { recordFailure('WAL checkpoint worker stop', error); }
  phase = 'database checkpoint';
  try { getDb().pragma('wal_checkpoint(TRUNCATE)'); } catch (error) { recordFailure('database checkpoint', error); }
  try { closeDb(); } catch (error) { recordFailure('database close', error); }

  clearTimeout(slowShutdown);
  clearTimeout(forceExit);
  console.log('Shutdown cleanup completed in', Math.round(performance.now() - started), 'ms');
  process.exit(exitCode);
}

process.once('SIGINT', () => { void shutdown(0); });
process.once('SIGTERM', () => { void shutdown(0); });
process.on('uncaughtException', (err) => {
  console.error('Uncaught exception — cleaning up sessions:', err);
  void shutdown(1);
});
process.on('unhandledRejection', (reason) => {
  console.error('Unhandled rejection — cleaning up sessions:', reason);
  void shutdown(1);
});
