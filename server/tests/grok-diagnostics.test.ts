import Fastify from 'fastify';
import { it, expect, vi } from 'vitest';
import { createUser, authHook } from '../src/auth.js';
import { createTestDatabase } from './helpers/database.js';
import { listenModelGateway } from './helpers/model-gateway.js';
import { codexProviderProxyRoutes } from '../src/routes/codex-provider-proxy.js';
import {
  saveGrokCredential,
  grokCliBaseUrl,
  grokTokenUrl,
} from '../src/services/agents/codex/grok-subscription.js';
import { writeAgentManagement } from '../src/services/agents/management-store.js';
import { agentContext } from '../src/services/agents/index.js';
import { managedProviders } from '../src/services/agents/stdio/providers.js';
import { modelAccounts } from '../src/services/agents/model-accounts.js';
import { TurnUsage } from '../src/services/agents/stdio/usage.js';
import { openGateway } from '../src/services/agents/stdio/provider.js';

const causes = {
  'upstream-502': '上游服务返回 HTTP 502',
  'connect-reset': '上游连接中断',
  empty: '上游没有返回响应正文',
  'expired-login': 'Grok 订阅授权失效',
  'refresh-after-401': 'Grok 订阅授权失效',
  'upstream-413': '请求过大',
  'upstream-429': '请求受限',
  success: '',
};
it.each(Object.keys(causes) as (keyof typeof causes)[])(
  'Freehand reports Grok failure stage for %s',
  async (scenario) => {
    const db = createTestDatabase(),
      app = Fastify();
    let gateway;
    try {
      const user = createUser({ username: 'fixture', role: 'admin', password: 'password1' }).id;
      const model = 'grok-4.7',
        id = 'grok-fixture';
      writeAgentManagement('codex', {
        defaults: {},
        providers: [
          {
            id,
            name: 'Grok 2',
            enabled: true,
            kind: 'responses',
            fields: {
              baseUrl: grokCliBaseUrl,
              protocol: 'responses',
              authMode: 'grok_subscription',
              models: [model],
              defaultModel: model,
            },
          },
        ],
      });
      saveGrokCredential(id, {
        accessToken: 'fixture',
        refreshToken: 'fixture',
        email: 'test@example.invalid',
        expiresAt: Date.now() + (scenario === 'expired-login' ? 0 : 3600000),
      });
      app.addHook('onRequest', authHook);
      await app.register(codexProviderProxyRoutes, { prefix: '/api' });
      const origin = await listenModelGateway(app);
      const context = agentContext({
        id: 'fixture',
        agent_id: 'freehand',
        created_by_user_id: user,
        agent_environment_id: 'provider:' + id,
        project_path: db.dir,
      });
      const usage = new TurnUsage(),
        errors: string[] = [];
      gateway = await openGateway(
        managedProviders('freehand', modelAccounts).source,
        context,
        model,
        () => usage,
        () => ({
          progress() {},
          failed(s) {
            errors.push(s);
          },
        }),
      );
      const send = globalThis.fetch;
      let auth = 0,
        requests = 0;

      vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
        if (String(url).startsWith(origin + '/api/codex-providers/')) {
          return send(url, init);
        }
        if (String(url) === grokTokenUrl) {
          auth++;
          return Response.json({ error: 'invalid_grant' }, { status: 400 });
        }
        if (String(url) !== grokCliBaseUrl + '/responses') throw Error('unexpected URL');
        requests++;
        if (scenario === 'empty') return new Response(null, { status: 204 });
        if (scenario === 'connect-reset')
          throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
        if (scenario === 'success')
          return new Response(
            'data: {"type":"response.completed","response":{"id":"ok","usage":{"input_tokens":151300,"output_tokens":75,"total_tokens":151375}}}\n\n',
            { headers: { 'content-type': 'text/event-stream' } },
          );
        return Response.json(
          { error: { message: 'private upstream data' } },
          { status: scenario === 'refresh-after-401' ? 401 : Number(scenario.slice(-3)) },
        );
      });
      const result = await send(gateway.url + '/responses', {
        method: 'POST',
        headers: {
          ...gateway.headers,
          Authorization: 'Bearer ' + gateway.token,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model,
          stream: true,
          input: 'fixture',
          tools: [{ type: 'function', name: 'fixture', parameters: { type: 'object' } }],
        }),
      });
      await result.text();
      const expected =
        scenario === 'success' ? 200 : scenario === 'upstream-413' ? 413 : scenario === 'upstream-429' ? 429 : 502;
      expect(result.status).toBe(expected);
      expect(requests).toBe(scenario === 'expired-login' ? 0 : 1);
      expect(auth).toBe(['expired-login', 'refresh-after-401'].includes(scenario) ? 1 : 0);
      expect(errors).toEqual(expected === 200 ? [] : [expect.stringContaining(causes[scenario])]);
      expect(errors.join('')).not.toContain('private upstream data');
    } finally {
      vi.restoreAllMocks();
      await gateway?.close();
      await app.close();
      db.cleanup();
    }
  },
);
