import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from 'jose';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/db.js';
import { googleVerifier } from '../src/lib/google.js';
import { PASSWORD, bearer, createUser, expectContract, login, resetDb } from './helpers.js';

const CLIENT_ID = 'delta-test.apps.googleusercontent.com';
let privateKey: CryptoKey;
let app: Awaited<ReturnType<typeof buildApp>>;

// Een nagemaakte Google: eigen sleutelpaar, en de echte verificatiecode met die publieke sleutel.
beforeAll(async () => {
  const pair = await generateKeyPair('RS256');
  privateKey = pair.privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'test', alg: 'RS256' };
  app = await buildApp({ logger: false, googleVerifier: googleVerifier([CLIENT_ID], createLocalJWKSet({ keys: [jwk] })) });
});

beforeEach(resetDb);

function googleToken(claims: Record<string, unknown> = {}, opts: { aud?: string; exp?: string; iss?: string } = {}) {
  return new SignJWT({ email: 'lotte@gmail.com', email_verified: true, given_name: 'Lotte', family_name: 'Peeters', ...claims })
    .setProtectedHeader({ alg: 'RS256', kid: 'test' })
    .setIssuer(opts.iss ?? 'https://accounts.google.com')
    .setAudience(opts.aud ?? CLIENT_ID)
    .setSubject((claims.sub as string) ?? 'google-123')
    .setIssuedAt()
    .setExpirationTime(opts.exp ?? '1h')
    .sign(privateKey);
}

const googleLogin = async (id_token: string) => app.inject({ method: 'POST', url: '/v1/auth/google', payload: { id_token } });

describe('POST /auth/google', () => {
  it('maakt een nieuw cursistenaccount aan dat nog toestemmingen moet geven', async () => {
    const res = await googleLogin(await googleToken());
    const tokens = expectContract(res, 'loginWithGoogle', 201);
    const me = expectContract(await app.inject({ method: 'GET', url: '/v1/me', headers: bearer(tokens.access_token) }), 'getMe', 200);
    expect(me).toMatchObject({
      email: 'lotte@gmail.com',
      first_name: 'Lotte',
      last_name: 'Peeters',
      roles: ['learner'],
      needs_consent: true,
      login_methods: ['google'],
    });

    // Tweede keer: gewoon inloggen.
    expectContract(await googleLogin(await googleToken()), 'loginWithGoogle', 200);
    expect(await prisma.user.count()).toBe(1);
  });

  it('koppelt aan een bestaand account met bevestigd e-mailadres en houdt het wachtwoord', async () => {
    const user = await createUser({ email: 'lotte@gmail.com' });
    await prisma.user.update({ where: { id: user.id }, data: { email_verified_at: new Date() } });
    expectContract(await googleLogin(await googleToken({ email: 'Lotte@Gmail.com' })), 'loginWithGoogle', 200);

    const linked = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(linked.google_sub).toBe('google-123');
    await login(app, 'lotte@gmail.com', PASSWORD);
  });

  it('bij een nooit bevestigd e-mailadres vervallen het oude wachtwoord en de sessies', async () => {
    // Iemand registreerde met het adres van Lotte, zonder dat adres te bezitten.
    await createUser({ email: 'lotte@gmail.com' });
    const intruder = await login(app, 'lotte@gmail.com');

    expectContract(await googleLogin(await googleToken()), 'loginWithGoogle', 200);

    const pw = await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email: 'lotte@gmail.com', password: PASSWORD } });
    expect(pw.statusCode).toBe(401);
    const refresh = await app.inject({ method: 'POST', url: '/v1/auth/refresh', payload: { refresh_token: intruder.refresh_token } });
    expect(refresh.statusCode).toBe(401);
  });

  it('weigert een ongeldige, verlopen of voor een andere app bedoelde token', async () => {
    const cases = [
      'geen-token',
      await googleToken({}, { aud: 'andere-app.apps.googleusercontent.com' }),
      await googleToken({}, { iss: 'https://evil.example.com' }),
      await googleToken({}, { exp: '-1m' }),
    ];
    for (const token of cases) expectContract(await googleLogin(token), 'loginWithGoogle', 401);
    expect(await prisma.user.count()).toBe(0);
  });

  it('weigert een Google-account zonder bevestigd e-mailadres', async () => {
    expectContract(await googleLogin(await googleToken({ email_verified: false })), 'loginWithGoogle', 401);
  });

  it('weigert een geblokkeerde gebruiker', async () => {
    const user = await createUser({ email: 'lotte@gmail.com', status: 'blocked' });
    await prisma.user.update({ where: { id: user.id }, data: { google_sub: 'google-123' } });
    expectContract(await googleLogin(await googleToken()), 'loginWithGoogle', 401);
  });

  it('weigert koppelen als het account al aan een ander Google-account hangt', async () => {
    const user = await createUser({ email: 'lotte@gmail.com' });
    await prisma.user.update({ where: { id: user.id }, data: { google_sub: 'google-999' } });
    expectContract(await googleLogin(await googleToken()), 'loginWithGoogle', 401);
  });

  it('geeft 503 als Google-login niet ingesteld is', async () => {
    const off = await buildApp({ logger: false, googleVerifier: null });
    const res = await off.inject({ method: 'POST', url: '/v1/auth/google', payload: { id_token: 'x' } });
    expectContract(res, 'loginWithGoogle', 503);
  });

  it('valideert de body tegen het contract', async () => {
    expectContract(await app.inject({ method: 'POST', url: '/v1/auth/google', payload: {} }), 'loginWithGoogle', 422);
  });
});
