import type { FastifyPluginAsync } from 'fastify';
import { contractOperations } from '../lib/contract.js';
import { problem } from '../lib/problem.js';

/**
 * Registreert elke operatie uit openapi.yaml die nog geen echte route heeft,
 * met een 501-antwoord. Zo bestaat elk pad uit het contract ook in de backend,
 * en ziet de frontend duidelijk wat nog niet af is (gebruik zolang de mock server).
 */
export const notImplementedRoutes: FastifyPluginAsync = async (app) => {
  for (const op of contractOperations()) {
    if (app.hasRoute({ method: op.method.toUpperCase() as 'GET', url: app.prefix + op.path })) continue;
    app.route({
      method: op.method.toUpperCase() as 'GET',
      url: op.path,
      handler: (_req, reply) =>
        problem(reply, 501, 'Nog niet geïmplementeerd', {
          detail: `${op.operationId} staat in het contract maar is nog niet gebouwd. Gebruik de mock server.`,
          operation_id: op.operationId,
        }),
    });
  }
};
