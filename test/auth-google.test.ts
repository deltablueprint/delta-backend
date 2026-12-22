import { createSign, generateKeyPairSync } from 'node:crypto';
import { OAuth2Client } from 'google-auth-library';
import { beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/db.js';
import { googleVerifier } from '../src/lib/google.js';
import { PASSWORD, bearer, createUser, expectContract, login, resetDb } from './helpers.js';

const CLIENT_ID = 'delta-test.apps.googleusercontent.com';

// Een nagemaakte Google: eigen sleutelpaar, maar de echte controle van google-auth-library.
const google = generateKeyPairSync('rsa', { modulusLength: 2048 });
const stranger = generateKeyPairSync('rsa', { modulusLength: 2048 });

function clientWithCerts(getCerts: () => Promise<Record<string, string>>) {
  const client = new OAuth2Client();
  client.getFederatedSignonCertsAsync = (async () => ({ certs: await getCerts() })) as unknown as typeof client.getFederatedSignonCertsAsync;
  return client;
}
const certs = { test: google.publicKey.export({ type: 'spki', format: 'pem' }) as string };
const app = await buildApp({ logger: false, googleVerifier: googleVerifier(CLIENT_ID, clientWithCerts(async () => certs)) });

const now = () => Math.floor(Date.now() / 1000);
function googleToken(claims: Record<string, unknown> = {}, key = google.privateKey) {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const payload = {
    iss: 'https://accounts.google.com',
    aud: CLIENT_ID,
    sub: 'google-123',
    email: 'Lotte@Gmail.com',
    email_verified: true,
    given_name: 'Lotte',
    family_name: 'Peeters',
    iat: now(),
    exp: now() + 3600,
    ...claims,
  };
  const signed = `${b64({ alg: 'RS256', kid: 'test', typ: 'JWT' })}.${b64(payload)}`;
  return `${signed}.${createSign('RSA-SHA256').update(signed).sign(key, 'base64url')}`;
}

const versions = { accepted_terms_version: 'v1', accepted_privacy_version: 'v1' };
const post = (id_token: string, extra: Record<string, unknown> = {}) =>
  app.inject({ method: 'POST', url: '/v1/auth/google', payload: { id_token, ...extra } });

beforeEach(resetDb);

describe('POST /auth/google: nieuw account', () => {
  it('vraagt eerst de voorwaarden (422) en maakt dan met hetzelfde token het account aan (201)', async () => {
    const token = googleToken();
    const refused = expectContract(await post(token), 'loginWithGoogle', 422);
    expect(refused.errors.map((e: { field: string }) => e.field)).toEqual(['accepted_terms_version', 'accepted_privacy_version']);
    expect(await prisma.user.count()).toBe(0);

    const tokens = expectContract(await post(token, { ...versions, marketing_opt_in: true }), 'loginWithGoogle', 201);
    const me = expectContract(await app.inject({ method: 'GET', url: '/v1/me', headers: bearer(tokens.access_token) }), 'getMe', 200);
    // needs_consent: de risicodisclaimer volgt apart, zoals na /auth/register.
    expect(me).toMatchObject({ email: 'lotte@gmail.com', first_name: 'Lotte', last_name: 'Peeters', roles: ['learner'], needs_consent: true, login_methods: ['google'] });

    const user = await prisma.user.findUniqueOrThrow({ where: { id: me.id }, include: { consents: true } });
    expect(user).toMatchObject({ google_sub: 'google-123', password_hash: null });
    expect(user.consents.map((c) => `${c.type} ${c.version}`).sort()).toEqual(['marketing v1', 'privacy v1', 'terms v1']);
  });

  it('weigert een verouderde versie van de voorwaarden', async () => {
    const body = expectContract(await post(googleToken(), { ...versions, accepted_terms_version: 'v0' }), 'loginWithGoogle', 422);
    expect(body.errors.map((e: { field: string }) => e.field)).toEqual(['accepted_terms_version']);
  });

  it('werkt ook zonder achternaam in het Google-profiel', async () => {
    const res = await post(googleToken({ given_name: 'Lotte', name: 'Lotte', family_name: undefined }), versions);
    const tokens = expectContract(res, 'loginWithGoogle', 201);
    const me = expectContract(await app.inject({ method: 'GET', url: '/v1/me', headers: bearer(tokens.access_token) }), 'getMe', 200);
    expect(me).toMatchObject({ first_name: 'Lotte', last_name: '' });
  });

  it('maakt bij gelijktijdige verzoeken maar één account aan', async () => {
    await prisma.role.create({ data: { name: 'learner' } });
    const res = await Promise.all([post(googleToken(), versions), post(googleToken(), versions)]);
    expect(res.every((r) => [200, 201].includes(r.statusCode)), res.map((r) => r.body).join()).toBe(true);
    expect(await prisma.user.count()).toBe(1);
  });
});

describe('POST /auth/google: bestaand account', () => {
  it('koppelt op bewezen e-mailadres zonder voorwaarden te vragen; het wachtwoord blijft werken', async () => {
    const user = await createUser({ email: 'lotte@gmail.com' });
    await prisma.user.update({ where: { id: user.id }, data: { email_verified_at: new Date() } });
    expectContract(await post(googleToken()), 'loginWithGoogle', 200);
    const linked = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(linked.google_sub).toBe('google-123');
    expect(linked.last_login_at).not.toBeNull();
    await login(app, 'lotte@gmail.com', PASSWORD);
  });

  it.each([
    ['bij het koppelen', null],
    ['ook als het account al gekoppeld was voor deze controle bestond', 'google-123'],
  ])('laat bij een nooit bewezen e-mailadres het oude wachtwoord en de sessies vervallen: %s', async (_name, google_sub) => {
    // Iemand registreerde met het adres van Lotte, zonder dat adres te bezitten.
    const user = await createUser({ email: 'lotte@gmail.com' });
    await prisma.user.update({ where: { id: user.id }, data: { google_sub } });
    const intruder = await login(app, 'lotte@gmail.com');

    const tokens = expectContract(await post(googleToken()), 'loginWithGoogle', 200);

    const pw = await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email: 'lotte@gmail.com', password: PASSWORD } });
    expect(pw.statusCode).toBe(401);
    const refresh = (refresh_token: string) => app.inject({ method: 'POST', url: '/v1/auth/refresh', payload: { refresh_token } });
    expect((await refresh(intruder.refresh_token)).statusCode).toBe(401);
    // De eigenaar zelf blijft ingelogd.
    expect((await refresh(tokens.refresh_token)).statusCode).toBe(200);
  });

  it('herkent het Google-account ook als het e-mailadres bij Google wijzigde', async () => {
    const user = await createUser({ email: 'lotte@gmail.com' });
    await post(googleToken());
    expectContract(await post(googleToken({ email: 'nieuw@gmail.com' })), 'loginWithGoogle', 200);
    expect(await prisma.user.findMany({ select: { id: true, email: true } })).toEqual([{ id: user.id, email: 'lotte@gmail.com' }]);
  });

  it('koppelt niet als Google het e-mailadres niet bevestigd heeft', async () => {
    const user = await createUser({ email: 'lotte@gmail.com' });
    expectContract(await post(googleToken({ email_verified: false })), 'loginWithGoogle', 401);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).google_sub).toBeNull();
  });

  it('overschrijft geen koppeling met een ander Google-account', async () => {
    await createUser({ email: 'lotte@gmail.com' });
    await post(googleToken());
    expectContract(await post(googleToken({ sub: 'google-999' })), 'loginWithGoogle', 401);
    expect((await prisma.user.findFirstOrThrow()).google_sub).toBe('google-123');
  });

  it('weigert een geblokkeerde gebruiker', async () => {
    await createUser({ email: 'lotte@gmail.com', status: 'blocked' });
    expectContract(await post(googleToken()), 'loginWithGoogle', 401);
    expect((await prisma.user.findFirstOrThrow()).google_sub).toBeNull();
  });
});

describe('POST /auth/google: controle van het token', () => {
  it.each([
    ['onzin', () => 'geen-token'],
    ['bedoeld voor een andere app', () => googleToken({ aud: 'andere-app.apps.googleusercontent.com' })],
    ['van een andere uitgever', () => googleToken({ iss: 'https://evil.example.com' })],
    ['verlopen', () => googleToken({ iat: now() - 7200, exp: now() - 3600 })],
    ['ondertekend met een andere sleutel', () => googleToken({}, stranger.privateKey)],
  ])('weigert een token: %s', async (_name, token) => {
    expectContract(await post(token(), versions), 'loginWithGoogle', 401);
    expect(await prisma.user.count()).toBe(0);
  });

  it('geeft 422 zonder id_token', async () => {
    expectContract(await app.inject({ method: 'POST', url: '/v1/auth/google', payload: {} }), 'loginWithGoogle', 422);
  });

  it('geeft 500, geen 401, als de sleutels van Google niet op te halen zijn', async () => {
    const offline = clientWithCerts(async () => Promise.reject(new Error('offline')));
    const broken = await buildApp({ logger: false, googleVerifier: googleVerifier(CLIENT_ID, offline) });
    const res = await broken.inject({ method: 'POST', url: '/v1/auth/google', payload: { id_token: googleToken() } });
    expect(res.statusCode).toBe(500);
  });

  it('geeft 501 zolang GOOGLE_CLIENT_ID niet gezet is', async () => {
    const off = await buildApp({ logger: false });
    const res = await off.inject({ method: 'POST', url: '/v1/auth/google', payload: { id_token: 'x' } });
    expect(res.statusCode).toBe(501);
  });
});
