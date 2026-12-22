import { beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../src/db.js';
import { PASSWORD, bearer, createUser, expectContract, login, resetDb, setupApp } from './helpers.js';

const { app, mailer } = await setupApp();

const registration = {
  email: 'Lotte.Peeters@Example.com',
  password: 'een-lang-wachtwoord',
  first_name: 'Lotte',
  last_name: 'Peeters',
  accepted_terms_version: 'v1',
  accepted_privacy_version: 'v1',
  marketing_opt_in: true,
};

beforeEach(async () => {
  await resetDb();
  mailer.sent = [];
});

describe('POST /auth/register', () => {
  it('maakt een cursist aan, legt toestemmingen vast en logt in', async () => {
    const res = await app.inject({ method: 'POST', url: '/v1/auth/register', payload: registration });
    const tokens = expectContract(res, 'register', 201);
    expect(tokens.token_type).toBe('Bearer');
    expect(tokens.expires_in).toBe(900);

    const me = expectContract(await app.inject({ method: 'GET', url: '/v1/me', headers: bearer(tokens.access_token) }), 'getMe', 200);
    // De risicodisclaimer is verplicht en wordt na registratie apart aanvaard.
    expect(me).toMatchObject({ email: 'lotte.peeters@example.com', roles: ['learner'], needs_consent: true, locale: 'nl' });

    const consents = await prisma.consent.findMany({ where: { user_id: me.id } });
    expect(consents.map((c) => c.type).sort()).toEqual(['marketing', 'privacy', 'terms']);
  });

  it('weigert een e-mailadres dat al bestaat (409)', async () => {
    await createUser({ email: 'lotte.peeters@example.com' });
    const res = await app.inject({ method: 'POST', url: '/v1/auth/register', payload: registration });
    expectContract(res, 'register', 409);
  });

  it('valideert tegen het contract (422 met fouten per veld)', async () => {
    const res = await app.inject({ method: 'POST', url: '/v1/auth/register', payload: { email: 'geen-adres', password: 'kort' } });
    const body = expectContract(res, 'register', 422);
    const fields = body.errors.map((e: { field: string }) => e.field);
    expect(fields).toEqual(expect.arrayContaining(['email', 'password', 'first_name', 'accepted_terms_version']));
  });

  it('weigert een verouderde versie van de voorwaarden', async () => {
    const res = await app.inject({ method: 'POST', url: '/v1/auth/register', payload: { ...registration, accepted_terms_version: 'v0' } });
    const body = expectContract(res, 'register', 422);
    expect(body.errors[0].field).toBe('accepted_terms_version');
  });
});

describe('GET /consent-documents', () => {
  it('geeft zonder login de versies waarmee registreren lukt', async () => {
    const { data } = expectContract(await app.inject({ method: 'GET', url: '/v1/consent-documents' }), 'listConsentDocuments', 200);
    expect(data.map((d: { type: string; required: boolean }) => [d.type, d.required])).toEqual([
      ['terms', true],
      ['privacy', true],
      ['risk_disclaimer', true],
      ['marketing', false],
    ]);

    const version = (type: string) => data.find((d: { type: string }) => d.type === type).current_version;
    const payload = { ...registration, accepted_terms_version: version('terms'), accepted_privacy_version: version('privacy') };
    expectContract(await app.inject({ method: 'POST', url: '/v1/auth/register', payload }), 'register', 201);
  });
});

describe('POST /auth/login', () => {
  it('logt in, ongeacht hoofdletters in het e-mailadres', async () => {
    const user = await createUser({ email: 'jan@example.com' });
    const res = await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email: 'JAN@example.com', password: PASSWORD } });
    expectContract(res, 'login', 200);
    const updated = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(updated.last_login_at).not.toBeNull();
  });

  it('geeft 401 bij een fout wachtwoord of onbekend adres', async () => {
    await createUser({ email: 'jan@example.com' });
    for (const payload of [
      { email: 'jan@example.com', password: 'fout-wachtwoord' },
      { email: 'niemand@example.com', password: PASSWORD },
    ]) {
      expectContract(await app.inject({ method: 'POST', url: '/v1/auth/login', payload }), 'login', 401);
    }
  });

  it('weigert een geblokkeerde gebruiker', async () => {
    await createUser({ email: 'jan@example.com', status: 'blocked' });
    const res = await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email: 'jan@example.com', password: PASSWORD } });
    expectContract(res, 'login', 401);
  });
});

describe('tokens', () => {
  it('weigert een ontbrekende of ongeldige access token', async () => {
    expect((await app.inject({ method: 'GET', url: '/v1/me' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/v1/me', headers: bearer('onzin') })).statusCode).toBe(401);
  });

  it('roteert de refresh token: de oude werkt maar één keer', async () => {
    await createUser({ email: 'jan@example.com' });
    const first = await login(app, 'jan@example.com');
    const res = await app.inject({ method: 'POST', url: '/v1/auth/refresh', payload: { refresh_token: first.refresh_token } });
    const second = expectContract(res, 'refreshToken', 200);
    expect(second.refresh_token).not.toBe(first.refresh_token);

    const again = await app.inject({ method: 'POST', url: '/v1/auth/refresh', payload: { refresh_token: first.refresh_token } });
    expectContract(again, 'refreshToken', 401);
  });

  it('logout trekt alleen de eigen sessie in', async () => {
    await createUser({ email: 'jan@example.com' });
    const laptop = await login(app, 'jan@example.com');
    const phone = await login(app, 'jan@example.com');

    const res = await app.inject({ method: 'POST', url: '/v1/auth/logout', headers: bearer(laptop.access_token) });
    expect(res.statusCode).toBe(204);

    const r1 = await app.inject({ method: 'POST', url: '/v1/auth/refresh', payload: { refresh_token: laptop.refresh_token } });
    expect(r1.statusCode).toBe(401);
    const r2 = await app.inject({ method: 'POST', url: '/v1/auth/refresh', payload: { refresh_token: phone.refresh_token } });
    expect(r2.statusCode).toBe(200);
  });

  it('een geblokkeerde gebruiker verliest meteen toegang', async () => {
    const user = await createUser({ email: 'jan@example.com' });
    const tokens = await login(app, 'jan@example.com');
    await prisma.user.update({ where: { id: user.id }, data: { status: 'blocked' } });
    expect((await app.inject({ method: 'GET', url: '/v1/me', headers: bearer(tokens.access_token) })).statusCode).toBe(401);
    expect(
      (await app.inject({ method: 'POST', url: '/v1/auth/refresh', payload: { refresh_token: tokens.refresh_token } })).statusCode,
    ).toBe(401);
  });
});

describe('wachtwoord resetten', () => {
  const tokenFromMail = () => new URL(mailer.last()!.text.match(/https?:\/\/\S+/)![0]).searchParams.get('token')!;

  it('stuurt een mail en zet met de token een nieuw wachtwoord', async () => {
    await createUser({ email: 'jan@example.com' });
    const old = await login(app, 'jan@example.com');

    const req = await app.inject({ method: 'POST', url: '/v1/auth/password-reset', payload: { email: 'jan@example.com' } });
    expect(req.statusCode).toBe(202);
    expect(mailer.last()!.to).toBe('jan@example.com');

    const token = tokenFromMail();
    const confirm = await app.inject({
      method: 'POST',
      url: '/v1/auth/password-reset/confirm',
      payload: { token, password: 'nieuw-wachtwoord-123' },
    });
    expect(confirm.statusCode).toBe(204);

    await login(app, 'jan@example.com', 'nieuw-wachtwoord-123');
    // Oude sessies zijn ingetrokken.
    const r = await app.inject({ method: 'POST', url: '/v1/auth/refresh', payload: { refresh_token: old.refresh_token } });
    expect(r.statusCode).toBe(401);

    // De link werkt maar één keer.
    const twice = await app.inject({
      method: 'POST',
      url: '/v1/auth/password-reset/confirm',
      payload: { token, password: 'nog-een-wachtwoord' },
    });
    expectContract(twice, 'confirmPasswordReset', 400);
  });

  it('geeft 202 en stuurt niets voor een onbekend adres', async () => {
    const res = await app.inject({ method: 'POST', url: '/v1/auth/password-reset', payload: { email: 'niemand@example.com' } });
    expect(res.statusCode).toBe(202);
    expect(mailer.sent).toHaveLength(0);
  });

  it('weigert een ongeldige token', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/auth/password-reset/confirm',
      payload: { token: 'pr_bestaatniet', password: 'nieuw-wachtwoord-123' },
    });
    expectContract(res, 'confirmPasswordReset', 400);
  });
});
