import {sessionEnvironmentRoutes} from './session-environments.js';
import {remoteInstanceRoutes} from './remote-instances.js';
import {customerModelRoutes} from './customer-models.js';
import {engineAccessRoutes} from './engine-access.js';
import {codexEnvironmentRoutes} from './codex-environments.js';
import type {FastifyInstance} from 'fastify';
import fastifyWebsocket from '@fastify/websocket';
import {authRoutes} from './auth.js';
import {userRoutes} from './users.js';
import {rbacRoutes} from './rbac.js';
import {eventRoutes} from './events.js';
import {hooksRoutes} from './hooks.js';
import {sessionRoutes} from './sessions.js';
import {tabShareRoutes} from './tab-share.js';
import {taskRoutes} from './tasks.js';
import {streamRoutes} from './stream.js';
import {projectRoutes} from './projects.js';
import {fileRoutes} from './files.js';
import {gitRoutes} from './git.js';
import {agentDocsRoutes} from './agent-docs.js';
import {sharedKnowledgeRoutes} from './shared-knowledge.js';
import {agentRoutes} from './agent.js';
import {settingsRoutes} from './settings.js';
import {promptEnhancerRoutes} from './prompt-enhancer.js';
import {platformAiRoutes} from './platform-ai.js';
import {skillsRoutes} from './skills.js';
import {userStateRoutes} from './user-state.js';
import {scheduledTaskRoutes} from './scheduled-tasks.js';
import {workTrackingRoutes} from './work-tracking.js';
import {notificationRoutes} from './notifications.js';
import {codexProviderProxyRoutes} from './codex-provider-proxy.js';
import {protocolProxyRoutes} from './protocol-proxy.js';

export async function registerApiWebsocket(app: FastifyInstance): Promise<void> {
  const existingListeners = app.server.listeners('upgrade');
  const websocketListeners: typeof existingListeners = [];

  await app.register(fastifyWebsocket, {
    // The default hook can signal completion twice, running later preClose
    // hooks concurrently. Wait for the socket server before completing once.
    preClose(done: (error?: Error) => void) {
      for (const listener of websocketListeners) {
        app.server.removeListener('upgrade', listener as Parameters<typeof app.server.removeListener>[1]);
      }
      for (const client of app.websocketServer.clients) client.close();
      // Only during shutdown. A suspended peer may never read the close
      // frame. Leave time for the remaining hooks before the 5s dev restart.
      const deadline = setTimeout(() => {
        const remaining = app.websocketServer.clients;
        if (remaining.size) app.log.warn({ count: remaining.size }, 'Closing unresponsive WebSocket peers during shutdown');
        for (const client of remaining) client.terminate();
      }, 500);
      deadline.unref();
      app.websocketServer.close(error => {
        clearTimeout(deadline);
        done(error);
      });
    },
  });
  websocketListeners.push(...app.server.listeners('upgrade').filter(listener => !existingListeners.includes(listener)));
}

/** Explicit route inventory shared by startup and reachability checks. */
export const apiRoutePlugins = {remoteInstanceRoutes,engineAccessRoutes,codexEnvironmentRoutes,authRoutes, userRoutes, rbacRoutes, eventRoutes, hooksRoutes, sessionRoutes, sessionEnvironmentRoutes, tabShareRoutes, taskRoutes, streamRoutes, projectRoutes, fileRoutes, gitRoutes, agentRoutes, agentDocsRoutes, sharedKnowledgeRoutes, settingsRoutes, promptEnhancerRoutes, platformAiRoutes, skillsRoutes, userStateRoutes, scheduledTaskRoutes,notificationRoutes,workTrackingRoutes,codexProviderProxyRoutes,protocolProxyRoutes,customerModelRoutes};
export async function registerApiRoutes(app:FastifyInstance):Promise<void> {
 for(const plugin of Object.values(apiRoutePlugins))await app.register(plugin,{prefix:'/api'});
}
