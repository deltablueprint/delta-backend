// Alle instellingen komen uit omgevingsvariabelen; zie .env.example.
const env = process.env;

function list(value: string | undefined, fallback: string[]): string[] {
  if (!value) return fallback;
  return value.split(',').map((s) => s.trim()).filter(Boolean);
}

export const config = {
  nodeEnv: env.NODE_ENV ?? 'development',
  port: Number(env.PORT ?? 3000),
  host: env.HOST ?? '0.0.0.0',
  databaseUrl: env.DATABASE_URL ?? '',
  jwtSecret: env.JWT_SECRET ?? 'dev-only-change-me',
  corsOrigins: list(env.CORS_ORIGINS, [
    'http://localhost:5173',
    'http://localhost:3001',
    'https://deltablueprint.nl',
    'https://www.deltablueprint.nl',
  ]),
  logLevel: env.LOG_LEVEL ?? 'info',
};

if (config.nodeEnv === 'production' && config.jwtSecret === 'dev-only-change-me') {
  throw new Error('JWT_SECRET moet gezet zijn in productie.');
}
