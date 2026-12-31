// Launched only by remote-instances.test.ts. Use the real HTTP, MCP, WebSocket,
// identity and SQLite layers, replacing just the final native input adapter.
import Fastify from 'fastify';
import { createTestDatabase } from './database.js';
import { getDb } from '../../src/db/index.js';
import { authHook, createSession, createUser } from '../../src/auth.js';
import { registerApiWebsocket } from '../../src/routes/index.js';
import { agentRoutes } from '../../src/routes/agent.js';
import { agentDocsRoutes } from '../../src/routes/agent-docs.js';
import { remoteInstanceRoutes } from '../../src/routes/remote-instances.js';
import { getSession } from '../../src/services/session-manager.js';
import { agentDocsLaunch } from '../../src/services/agent-docs.js';
import { getAgent } from '../../src/services/agents/index.js';
import { installPlatformApiRegistry } from '../../src/services/platform-ai/api-registry.js';
import { config } from '../../src/config.js';
if (!process.send || config.manageCodexEngines) throw Error('Requires isolated test worker');
const db = createTestDatabase();
const user = createUser({ username: 'tester', role: 'admin', password: 'fixture-password' }).id;
const member = createUser({ username: 'member', password: 'fixture-password' }).id;
getDb().prepare('INSERT INTO projects(id,name,path,owner_id) VALUES(?,?,?,?)').run('p', 'Project', db.dir, user);
for (const id of ['local', 'other']) {
  getDb()
    .prepare(
      "INSERT INTO sessions(id,project_id,task,status,mode,cli_type,created_by_user_id,native_session_id) VALUES(?,'p',?,'running','session','claude',?,?)",
    )
    .run(id, id, user, 'native-' + id);
}
getDb()
  .prepare("INSERT INTO user_ui_state(user_id,key,value) VALUES(?,'project:p',?)")
  .run(user, JSON.stringify({ terminalLabels: { local: 'Remote Finance', other: 'Private' } }));
getDb()
  .prepare(
    "INSERT INTO sessions(id,task,status,mode,cli_type,created_by_user_id,native_session_id) VALUES('web','web','running','session','claude',?,'native-web')",
  )
  .run(user);
getDb()
  .prepare(
    "INSERT INTO platform_ai_conversations(id,user_id,external_chat_id,external_user_id,title,session_id) VALUES('web-chat',?,'manager:web-chat',?,'Coordinator','web')",
  )
  .run(user, user);
getDb()
  .prepare(
    "INSERT INTO platform_ai_channel_tabs(id,user_id,conversation_id,name) VALUES('web-chat',?,'web-chat','Coordinator')",
  )
  .run(user);
const submissions: string[] = [];
let observed = 0,
  plaintext = false;
function inspect(token: string) {
  app.websocketServer.once('connection', (socket) => {
    socket.prependListener('message', (data: Buffer, binary: boolean) => {
      observed++;
      if (!binary || data.includes('encrypted fixture') || data.includes(token)) plaintext = true;
    });
  });
}
// Opt the fixture into the project-only dispatch contract.
getAgent('claude').input.supportsProjectAutomation = true;
let verifiedProject = false;
getAgent('claude').input.submit = async (_ctx, input, _clientId, _attachments, options) => {
  verifiedProject = options?.projectAutomation?.userId === user && options.projectAutomation.projectId === 'p' && !options.directBrowser;
  submissions.push(input);
  if (input.endsWith('drop-ack')) {
    for (const socket of app.websocketServer.clients) socket.terminate();
  }
  return true;
};
async function createServer(port = 0) {
  const app = Fastify();
  installPlatformApiRegistry(app);
  await registerApiWebsocket(app);
  app.addHook('onRequest', authHook);
  for (const plugin of [agentRoutes, agentDocsRoutes, remoteInstanceRoutes])
    await app.register(plugin, { prefix: '/api' });
  const origin = await app.listen({ host: '127.0.0.1', port });
  config.port = Number(new URL(origin).port);
  return app;
}
let app = await createServer();
const origin = 'http://127.0.0.1:' + config.port;
const auth = (tab: string) =>
  'Bearer ' + agentDocsLaunch(getSession(tab)!)!.environment.AGENT_MANAGER_COLLABORATION_SESSION;
const stop = async () => {
  await app.close();
  db.cleanup();
  process.exit(0);
};
process.once('disconnect', stop);
process.on('message', async (action) => {
  if (action.startsWith('inspect:')) {
    inspect(action.slice(8));
    process.send!('done');
  } else if (action === 'wire') {
    const stored = getDb().prepare('SELECT body FROM remote_messages').all() as { body: string }[];
    process.send!({
      observed,
      plaintext,
      storedPlaintext: stored.some((row) => row.body.includes('encrypted fixture')),
    });
  } else if (action === 'stop') void stop();
  else if (action === 'disconnect') {
    for (const s of app.websocketServer.clients) s.terminate();
    process.send!('done');
  } else if (action === 'restart') {
    const port = config.port;
    await app.close();
    app = await createServer(port);
    process.send!('done');
  } else if (action === 'expire') {
    getDb().prepare('UPDATE remote_links SET expires=1 WHERE expires>0').run();
    process.send!('done');
  } else if (action === 'restore') {
    getDb().prepare("UPDATE users SET role='admin' WHERE id=?").run(user);
    process.send!('done');
  } else if (action === 'disable') {
    getDb().prepare("UPDATE users SET role='member' WHERE id=?").run(user);
    process.send!('done');
  } else if (action === 'verified') process.send!(verifiedProject);
  else if (action === 'submitted') process.send!(submissions);
});
process.send({
  origin,
  cookie: 'agentmanager_session=' + createSession(user),
  internal: 'agentmanager_session=' + createSession(user, { ip: null, userAgent: null, kind: 'internal' }),
  web: auth('web'),
  denied: 'agentmanager_session=' + createSession(member),
  auth: auth('local'),
  other: auth('other'),
});
