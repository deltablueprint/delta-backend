import Fastify from 'fastify';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import { config } from './config.js';
import { contractPath, contractYaml } from './lib/contract.js';
import { healthRoutes } from './routes/health.js';
import { catalogRoutes } from './routes/catalog.js';
import { notImplementedRoutes } from './routes/not-implemented.js';

export async function buildApp(opts: { logger?: boolean } = {}) {
  const app = Fastify({ logger: opts.logger ?? { level: config.logLevel }, trustProxy: true });

  await app.register(helmet, { contentSecurityPolicy: false });
  await app.register(cors, { origin: config.corsOrigins, credentials: true });

  // Documentatie: /docs (Swagger UI) en /openapi.yaml, rechtstreeks uit het contract.
  await app.register(swagger, { mode: 'static', specification: { path: contractPath, baseDir: '.' } });
  await app.register(swaggerUi, { routePrefix: '/docs' });
  app.get('/openapi.yaml', (_req, reply) => reply.type('application/yaml').send(contractYaml));

  app.register(healthRoutes); // ook op / voor load balancers
  await app.register(
    async (v1) => {
      await v1.register(healthRoutes);
      await v1.register(catalogRoutes);
      // Altijd als laatste: vult de rest van het contract met 501.
      await v1.register(notImplementedRoutes);
    },
    { prefix: '/v1' },
  );

  return app;
}
