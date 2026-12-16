import type { FastifyPluginAsync } from 'fastify';
import { contract } from '../lib/contract.js';

export const healthRoutes: FastifyPluginAsync = async (app) => {
  app.get('/health', async () => ({ status: 'ok', version: contract.info.version }));
};
