import type { FastifyPluginAsync } from 'fastify';
import { protocolProxyPlugin } from '../services/agents/index.js';

export const protocolProxyRoutes: FastifyPluginAsync = protocolProxyPlugin;
