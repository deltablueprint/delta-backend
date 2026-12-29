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
import { authRoutes } from './routes/auth.js';
import { meRoutes } from './routes/me.js';
import { adminUserRoutes } from './routes/admin-users.js';
import { adminContentRoutes } from './routes/admin-content.js';
import { adminEnrollmentRoutes, myEnrollmentRoutes } from './routes/enrollments.js';
import { learningRoutes } from './routes/learning.js';
import { adminProgressRoutes } from './routes/admin-progress.js';
import { dashboardRoutes } from './routes/dashboard.js';
import { adminProgramRoutes } from './routes/admin-programs.js';
import { programRoutes } from './routes/programs.js';
import { adminQuizRoutes, quizRoutes } from './routes/quizzes.js';
import { adminCertificateRoutes, certificateRoutes } from './routes/certificates.js';
import { adminStatsRoutes } from './routes/admin-stats.js';
import { authPlugin } from './lib/auth.js';
import { googleVerifier, type GoogleVerifier } from './lib/google.js';
import { LogMailer, type Mailer } from './lib/mailer.js';
import { problem } from './lib/problem.js';
import { videoProviderFromConfig, type VideoProvider } from './lib/video/index.js';
import { videoWebhookRoutes } from './routes/video-webhooks.js';
import { adminVideoRoutes } from './routes/admin-videos.js';
import rateLimit from '@fastify/rate-limit';
import { adminSalesRoutes } from './routes/admin-sales.js';
import { shopRoutes, stripeWebhookRoutes } from './routes/shop.js';
import { RealStripeGateway, type StripeGateway } from './lib/billing/stripe.js';
import { RealJorttClient, type JorttClient } from './lib/billing/jortt.js';

export async function buildApp(opts: { logger?: boolean; mailer?: Mailer; googleVerifier?: GoogleVerifier; rateLimit?: boolean; video?: VideoProvider | null; stripe?: StripeGateway | null; jortt?: JorttClient | null } = {}) {
  const app = Fastify({ logger: opts.logger ?? { level: config.logLevel }, trustProxy: true });
  app.decorate('mailer', opts.mailer ?? new LogMailer(app.log));
  app.decorate('video', opts.video !== undefined ? opts.video : videoProviderFromConfig());
  app.decorate('googleVerifier', opts.googleVerifier ?? (config.googleClientId ? googleVerifier(config.googleClientId) : null));
  app.decorate(
    'stripe',
    opts.stripe !== undefined ? opts.stripe : config.stripe.secretKey && config.stripe.webhookSecret ? new RealStripeGateway(config.stripe.secretKey, config.stripe.webhookSecret) : null,
  );
  app.decorate('jortt', opts.jortt !== undefined ? opts.jortt : config.jortt.clientId && config.jortt.clientSecret ? new RealJorttClient(config.jortt) : null);

  // Alleen routes met config.rateLimit worden beperkt (login, registratie, reset, Google).
  // Werkt per proces in geheugen; bij meerdere instanties een gedeelde store (Redis) instellen.
  if (opts.rateLimit ?? config.rateLimitEnabled) {
    await app.register(rateLimit, {
      global: false,
      errorResponseBuilder: (_req, ctx) => ({
        statusCode: 429,
        message: `Te veel pogingen. Probeer het opnieuw over ${Math.ceil(ctx.ttl / 1000)} seconden.`,
      }),
    });
  }

  // Alle fouten als application/problem+json, zoals het contract belooft.
  app.setErrorHandler((err: { statusCode?: number; message: string }, request, reply) => {
    const status = err.statusCode && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500;
    if (status >= 500) request.log.error(err);
    if (status === 429) return problem(reply, 429, 'Te veel pogingen.', { detail: err.message });
    return problem(reply, status, status >= 500 ? 'Er ging iets mis.' : 'Ongeldig verzoek.', {
      ...(status < 500 ? { detail: err.message } : {}),
    });
  });
  app.setNotFoundHandler((_request, reply) => problem(reply, 404, 'Niet gevonden.'));

  await app.register(authPlugin);

  await app.register(helmet, { contentSecurityPolicy: false });
  // Frontend en API staan op een ander domein (deltablueprint.nl en api.deltablueprint.nl, lokaal
  // :5173 en :3000): zonder deze methods blokkeert de browser elke PUT, PATCH en DELETE. Retry-After
  // (bij 429) en Content-Disposition (downloads) moet de frontend kunnen lezen.
  await app.register(cors, {
    origin: config.corsOrigins,
    credentials: true,
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'],
    exposedHeaders: ['Retry-After', 'Content-Disposition'],
  });

  // Documentatie: /docs (Swagger UI) en /openapi.yaml, rechtstreeks uit het contract.
  await app.register(swagger, { mode: 'static', specification: { path: contractPath, baseDir: '.' } });
  await app.register(swaggerUi, { routePrefix: '/docs' });
  app.get('/openapi.yaml', (_req, reply) => reply.type('application/yaml').send(contractYaml));

  app.register(healthRoutes); // ook op / voor load balancers
  await app.register(
    async (v1) => {
      await v1.register(healthRoutes);
      await v1.register(catalogRoutes);
      await v1.register(authRoutes);
      await v1.register(meRoutes);
      await v1.register(adminUserRoutes);
      await v1.register(adminContentRoutes);
      await v1.register(adminVideoRoutes);
      await v1.register(videoWebhookRoutes);
      await v1.register(adminEnrollmentRoutes);
      await v1.register(myEnrollmentRoutes);
      await v1.register(learningRoutes);
      await v1.register(adminProgressRoutes);
      await v1.register(dashboardRoutes);
      await v1.register(programRoutes);
      await v1.register(adminProgramRoutes);
      await v1.register(quizRoutes);
      await v1.register(adminQuizRoutes);
      await v1.register(certificateRoutes);
      await v1.register(adminCertificateRoutes);
      await v1.register(adminStatsRoutes);
      await v1.register(adminSalesRoutes);
      await v1.register(shopRoutes);
      await v1.register(stripeWebhookRoutes);
      // Altijd als laatste: vult de rest van het contract met 501.
      await v1.register(notImplementedRoutes);
    },
    { prefix: '/v1' },
  );

  return app;
}
