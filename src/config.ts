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
  // Levensduur van tokens, in seconden.
  accessTokenTtl: Number(env.ACCESS_TOKEN_TTL ?? 15 * 60),
  refreshTokenTtl: Number(env.REFRESH_TOKEN_TTL ?? 30 * 24 * 3600),
  resetTokenTtl: Number(env.RESET_TOKEN_TTL ?? 60 * 60),
  inviteTokenTtl: Number(env.INVITE_TOKEN_TTL ?? 7 * 24 * 3600),
  // Pagina in de frontend waar de link uit de reset- en uitnodigingsmail naartoe gaat;
  // de token komt erachter als ?token=...
  passwordResetUrl: env.PASSWORD_RESET_URL ?? 'https://deltablueprint.nl/wachtwoord-instellen',
  // Publieke verificatiepagina in de frontend; de certificaatcode komt erachter als /CODE.
  certificateVerifyUrl: env.CERTIFICATE_VERIFY_URL ?? 'https://deltablueprint.nl/certificaat',
  mailFrom: env.MAIL_FROM ?? 'Delta Blueprint <noreply@deltablueprint.nl>',
  // Beperkt pogingen op login, registratie, reset en Google-login per IP-adres.
  rateLimitEnabled: (env.RATE_LIMIT_ENABLED ?? 'true') !== 'false',
  // Client-ID van de Google OAuth-client (niet geheim). Leeg: inloggen met Google staat uit.
  googleClientId: env.GOOGLE_CLIENT_ID?.trim() || null,
};

if (config.nodeEnv === 'production' && config.jwtSecret === 'dev-only-change-me') {
  throw new Error('JWT_SECRET moet gezet zijn in productie.');
}
