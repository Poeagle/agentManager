import type { FastifyPluginAsync } from 'fastify';
import { protocolProxyPlugin } from '../services/agents/protocol-proxy.js';

export const protocolProxyRoutes: FastifyPluginAsync = protocolProxyPlugin;
