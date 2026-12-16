import { beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../src/db.js';
import { bearer, createUser, expectContract, login, resetDb, setupApp } from './helpers.js';

const { app } = await setupApp();
let auth: Record<string, string>;

beforeEach(async () => {
  await resetDb();
  await createUser({ email: 'lotte@example.com' });
  auth = bearer((await login(app, 'lotte@example.com')).access_token);
});

describe('/me', () => {
  it('geeft de gebruiker met standaardprofiel', async () => {
    const me = expectContract(await app.inject({ method: 'GET', url: '/v1/me', headers: auth }), 'getMe', 200);
    expect(me.profile).toEqual({
      investor_profile: null,
      experience_level: 'beginner',
      risk_tolerance: null,
      onboarding_answers: null,
      onboarding_completed_at: null,
    });
    // Nog geen voorwaarden aanvaard.
    expect(me.needs_consent).toBe(true);
  });

  it('wijzigt naam en taal', async () => {
    const res = await app.inject({ method: 'PATCH', url: '/v1/me', headers: auth, payload: { first_name: 'Lot', locale: 'en' } });
    expect(expectContract(res, 'updateMe', 200)).toMatchObject({ first_name: 'Lot', last_name: 'Peeters', locale: 'en' });
  });

  it('weigert een onbekende taal en een lege naam', async () => {
    const res = await app.inject({ method: 'PATCH', url: '/v1/me', headers: auth, payload: { locale: 'fr' } });
    expectContract(res, 'updateMe', 422);
    const res2 = await app.inject({ method: 'PATCH', url: '/v1/me', headers: auth, payload: { first_name: '  ' } });
    expectContract(res2, 'updateMe', 422);
  });
});

describe('/me/profile', () => {
  it('kiest een beleggersprofiel en rondt onboarding af', async () => {
    const ip = await prisma.investorProfile.create({ data: { code: 'income', name: 'Inkomen', description: 'Regelmatig inkomen.' } });
    const res = await app.inject({
      method: 'PUT',
      url: '/v1/me/profile',
      headers: auth,
      payload: { investor_profile_id: ip.id, risk_tolerance: 'medium', onboarding_answers: { horizon: '10y' }, complete_onboarding: true },
    });
    const profile = expectContract(res, 'updateMyProfile', 200);
    expect(profile.investor_profile.code).toBe('income');
    expect(profile.onboarding_completed_at).not.toBeNull();

    const again = expectContract(await app.inject({ method: 'GET', url: '/v1/me/profile', headers: auth }), 'getMyProfile', 200);
    expect(again).toEqual(profile);
  });

  it('weigert een onbekend beleggersprofiel', async () => {
    const res = await app.inject({
      method: 'PUT',
      url: '/v1/me/profile',
      headers: auth,
      payload: { investor_profile_id: '00000000-0000-4000-8000-000000000000' },
    });
    expectContract(res, 'updateMyProfile', 422);
  });
});

describe('/me/consents', () => {
  it('toont de status per document en legt aanvaarding vast', async () => {
    const before = expectContract(await app.inject({ method: 'GET', url: '/v1/me/consents', headers: auth }), 'listMyConsents', 200);
    expect(before.data.map((c: { type: string }) => c.type)).toEqual(['terms', 'privacy', 'risk_disclaimer', 'marketing']);
    expect(before.data[0]).toMatchObject({ accepted_version: null, required: true });

    for (const type of ['terms', 'privacy']) {
      const res = await app.inject({ method: 'POST', url: '/v1/me/consents', headers: auth, payload: { type, version: 'v1' } });
      expectContract(res, 'acceptConsent', 201);
    }
    // Zonder risicodisclaimer nog niet in orde.
    expect((await app.inject({ method: 'GET', url: '/v1/me', headers: auth })).json().needs_consent).toBe(true);

    const res = await app.inject({ method: 'POST', url: '/v1/me/consents', headers: auth, payload: { type: 'risk_disclaimer', version: 'v1' } });
    expect(expectContract(res, 'acceptConsent', 201)).toMatchObject({ type: 'risk_disclaimer', version: 'v1' });
    expect((await app.inject({ method: 'GET', url: '/v1/me', headers: auth })).json().needs_consent).toBe(false);

    const after = (await app.inject({ method: 'GET', url: '/v1/me/consents', headers: auth })).json();
    expect(after.data.find((c: { type: string }) => c.type === 'risk_disclaimer')).toMatchObject({ required: true, accepted_version: 'v1' });
  });

  it('weigert een andere versie dan de huidige', async () => {
    const res = await app.inject({ method: 'POST', url: '/v1/me/consents', headers: auth, payload: { type: 'terms', version: 'v9' } });
    expectContract(res, 'acceptConsent', 422);
  });
});
