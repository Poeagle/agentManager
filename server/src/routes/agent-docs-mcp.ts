import type { FastifyInstance, FastifyRequest } from 'fastify';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { z } from 'zod';
import { searchTabKnowledge } from '../services/shared-knowledge.js';

export function registerAgentDocsMcp(app: FastifyInstance, projectFor: (req: FastifyRequest) => string) {
  app.route({ method: ['POST', 'GET', 'DELETE'], url: '/mcp', bodyLimit: 32 * 1024, handler: async (req, reply) => {
    const localPeer = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '');
    if (!localPeer || req.headers.origin || !['localhost', '127.0.0.1', '::1', '[::1]'].includes(req.hostname)) {
      return reply.code(403).send({ error: '此 MCP 入口仅供本机受管 Agent 使用' });
    }
    if (req.method !== 'POST') return reply.code(405).header('Allow', 'POST').send();

    const server = new McpServer({ name: 'AgentManager', version: '1.0.0' });
    server.registerTool('memory', {
      description: 'Search published shared memory for durable project or platform facts. Start with a short keyword. Returns summaries; use agent-docs to read the saved text.',
      inputSchema: z.strictObject({
        action: z.literal('search'),
        query: z.string().trim().min(1).max(160),
        scope: z.enum(['project', 'platform']).optional(),
        limit: z.number().int().min(1).max(50).optional(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    }, async ({ query, scope, limit = 5 }) => {
      const result = await searchTabKnowledge(projectFor(req), { kind: 'memory', q: query, scope, limit });
      return { structuredContent: result, content: [{ type: 'text', text: JSON.stringify(result) }] };
    });

    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    try {
      await server.connect(transport);
      const headers = new Headers();
      for (const name of ['accept', 'content-type', 'mcp-protocol-version', 'mcp-session-id']) {
        const value = req.headers[name];
        if (typeof value === 'string') headers.set(name, value);
      }
      const request = new Request('http://localhost/mcp', { method: 'POST', headers });
      const response = await transport.handleRequest(request, { parsedBody: req.body });
      return reply.code(response.status).headers(Object.fromEntries(response.headers)).send(await response.text());
    } finally {
      await server.close();
    }
  } });
}
