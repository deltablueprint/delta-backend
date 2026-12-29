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
  video: {
    // bunny (Bunny Stream), fake (in het geheugen, voor lokaal) of leeg (geen uploads mogelijk).
    // Zonder waarde: fake buiten productie, niets in productie.
    provider: (env.VIDEO_PROVIDER ?? (env.NODE_ENV === 'production' ? '' : 'fake')).trim().toLowerCase(),
    // Hoe lang een afspeel-URL geldig is, en een upload-ticket.
    playbackTtl: Number(env.VIDEO_PLAYBACK_TTL ?? 2 * 3600),
    uploadTtl: Number(env.VIDEO_UPLOAD_TTL ?? 24 * 3600),
    bunny: {
      libraryId: env.BUNNY_STREAM_LIBRARY_ID ?? '',
      apiKey: env.BUNNY_STREAM_API_KEY ?? '',
      tokenKey: env.BUNNY_STREAM_TOKEN_KEY ?? '',
      readOnlyApiKey: env.BUNNY_STREAM_READONLY_API_KEY ?? '',
      playerBaseUrl: env.BUNNY_STREAM_PLAYER_URL || undefined,
    },
  },
  // Beperkt pogingen op login, registratie, reset en Google-login per IP-adres.
  rateLimitEnabled: (env.RATE_LIMIT_ENABLED ?? 'true') !== 'false',
  // Client-ID van de Google OAuth-client (niet geheim). Leeg: inloggen met Google staat uit.
  googleClientId: env.GOOGLE_CLIENT_ID?.trim() || null,
  // Stripe. Leeg: betalen staat uit (checkout geeft 503).
  stripe: {
    secretKey: env.STRIPE_SECRET_KEY?.trim() ?? '',
    webhookSecret: env.STRIPE_WEBHOOK_SECRET?.trim() ?? '',
  },
  // Jortt (boekhouding). Leeg: facturen krijgen jortt_status skipped.
  jortt: {
    clientId: env.JORTT_CLIENT_ID?.trim() ?? '',
    clientSecret: env.JORTT_CLIENT_SECRET?.trim() ?? '',
    organizationId: env.JORTT_ORGANIZATION_ID?.trim() || undefined,
    tradenameId: env.JORTT_TRADENAME_ID?.trim() || undefined,
    sendMethod: (env.JORTT_SEND_METHOD?.trim() === 'self' ? 'self' : 'email') as 'email' | 'self',
  },
};

if (config.nodeEnv === 'production' && config.jwtSecret === 'dev-only-change-me') {
  throw new Error('JWT_SECRET moet gezet zijn in productie.');
}

if (!['', 'bunny', 'fake'].includes(config.video.provider)) {
  throw new Error(`VIDEO_PROVIDER moet bunny, fake of leeg zijn, niet "${config.video.provider}".`);
}
if (config.video.provider === 'bunny') {
  const missing = Object.entries({
    BUNNY_STREAM_LIBRARY_ID: config.video.bunny.libraryId,
    BUNNY_STREAM_API_KEY: config.video.bunny.apiKey,
    BUNNY_STREAM_TOKEN_KEY: config.video.bunny.tokenKey,
    BUNNY_STREAM_READONLY_API_KEY: config.video.bunny.readOnlyApiKey,
  })
    .filter(([, v]) => !v)
    .map(([k]) => k);
  if (missing.length) throw new Error(`VIDEO_PROVIDER=bunny, maar dit ontbreekt: ${missing.join(', ')}.`);
}
if (config.nodeEnv === 'production' && config.video.provider === 'fake') {
  throw new Error('VIDEO_PROVIDER=fake mag niet in productie.');
}
