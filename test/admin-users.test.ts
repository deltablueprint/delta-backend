import { beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../src/db.js';
import { bearer, createUser, expectContract, login, resetDb, setupApp } from './helpers.js';

const { app, mailer } = await setupApp();
let admin: Record<string, string>;
let adminId: string;

beforeEach(async () => {
  await resetDb();
  mailer.sent = [];
  adminId = (await createUser({ email: 'admin@example.com', roles: ['admin'] })).id;
  admin = bearer((await login(app, 'admin@example.com')).access_token);
});

describe('toegang', () => {
  it('weigert een cursist (403)', async () => {
    await createUser({ email: 'cursist@example.com' });
    const learner = bearer((await login(app, 'cursist@example.com')).access_token);
    expectContract(await app.inject({ method: 'GET', url: '/v1/admin/users', headers: learner }), 'adminListUsers', 403);
  });
});

describe('GET /admin/users', () => {
  it('pagineert, zoekt en filtert', async () => {
    for (let i = 0; i < 5; i++) await createUser({ email: `cursist${i}@example.com` });
    await createUser({ email: 'geblokkeerd@example.com', status: 'blocked' });

    const page = expectContract(
      await app.inject({ method: 'GET', url: '/v1/admin/users?page=2&page_size=2&sort=email', headers: admin }),
      'adminListUsers',
      200,
    );
    expect(page.meta).toEqual({ page: 2, page_size: 2, total: 7 });
    expect(page.data.map((u: { email: string }) => u.email)).toEqual(['cursist1@example.com', 'cursist2@example.com']);

    const q = (await app.inject({ method: 'GET', url: '/v1/admin/users?q=GEBLOK', headers: admin })).json();
    expect(q.meta.total).toBe(1);

    const blocked = (await app.inject({ method: 'GET', url: '/v1/admin/users?status=blocked', headers: admin })).json();
    expect(blocked.data[0].email).toBe('geblokkeerd@example.com');

    const admins = (await app.inject({ method: 'GET', url: '/v1/admin/users?role=admin', headers: admin })).json();
    expect(admins.data.map((u: { id: string }) => u.id)).toEqual([adminId]);
  });

  it('weigert een ongeldige sortering', async () => {
    const res = await app.inject({ method: 'GET', url: '/v1/admin/users?sort=password_hash', headers: admin });
    expect(res.statusCode).toBe(422);
  });
});

describe('POST /admin/users', () => {
  it('maakt een gebruiker aan en stuurt een uitnodiging waarmee die een wachtwoord kiest', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/admin/users',
      headers: admin,
      payload: { email: 'Nieuw@Example.com', first_name: 'Pieter', last_name: 'Jansen', roles: ['instructor'] },
    });
    const user = expectContract(res, 'adminCreateUser', 201);
    expect(user).toMatchObject({ email: 'nieuw@example.com', roles: ['instructor'], status: 'active', last_login_at: null });

    const token = new URL(mailer.last('nieuw@example.com')!.text.match(/https?:\/\/\S+/)![0]).searchParams.get('token')!;
    const confirm = await app.inject({
      method: 'POST',
      url: '/v1/auth/password-reset/confirm',
      payload: { token, password: 'mijn-eigen-wachtwoord' },
    });
    expect(confirm.statusCode).toBe(204);
    await login(app, 'nieuw@example.com', 'mijn-eigen-wachtwoord');
  });

  it('standaard rol learner, zonder uitnodiging als send_invite false is', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/admin/users',
      headers: admin,
      payload: { email: 'stil@example.com', first_name: 'A', last_name: 'B', send_invite: false },
    });
    expect(expectContract(res, 'adminCreateUser', 201).roles).toEqual(['learner']);
    expect(mailer.sent).toHaveLength(0);
  });

  it('geeft 409 voor een bestaand e-mailadres', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/admin/users',
      headers: admin,
      payload: { email: 'ADMIN@example.com', first_name: 'A', last_name: 'B' },
    });
    expectContract(res, 'adminCreateUser', 409);
  });

  it('geeft 422 voor een onbekende rol', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/admin/users',
      headers: admin,
      payload: { email: 'x@example.com', first_name: 'A', last_name: 'B', roles: ['superuser'] },
    });
    expectContract(res, 'adminCreateUser', 422);
  });
});

describe('/admin/users/{id}', () => {
  it('toont detail met profiel en toestemmingen', async () => {
    const u = await createUser({ email: 'lotte@example.com' });
    await prisma.consent.create({ data: { user_id: u.id, type: 'terms', version: 'v1' } });
    const res = await app.inject({ method: 'GET', url: `/v1/admin/users/${u.id}`, headers: admin });
    const detail = expectContract(res, 'adminGetUser', 200);
    expect(detail.consents).toHaveLength(1);
    expect(detail.profile.experience_level).toBe('beginner');
  });

  it('geeft 404 voor een onbekende of ongeldige id', async () => {
    for (const id of ['00000000-0000-4000-8000-000000000000', 'geen-uuid']) {
      expectContract(await app.inject({ method: 'GET', url: `/v1/admin/users/${id}`, headers: admin }), 'adminGetUser', 404);
    }
  });

  it('wijzigt gegevens, rollen en profiel', async () => {
    const u = await createUser({ email: 'lotte@example.com' });
    const ip = await prisma.investorProfile.create({ data: { code: 'income', name: 'Inkomen', description: '...' } });
    const res = await app.inject({
      method: 'PATCH',
      url: `/v1/admin/users/${u.id}`,
      headers: admin,
      payload: { first_name: 'Lot', roles: ['learner', 'support'], investor_profile_id: ip.id, experience_level: 'expert' },
    });
    const detail = expectContract(res, 'adminUpdateUser', 200);
    expect(detail).toMatchObject({ first_name: 'Lot', roles: ['support', 'learner'] });
    expect(detail.profile).toMatchObject({ experience_level: 'expert', investor_profile: { code: 'income' } });
  });

  it('blokkeren trekt de sessies van de gebruiker in', async () => {
    const u = await createUser({ email: 'lotte@example.com' });
    const tokens = await login(app, 'lotte@example.com');
    const res = await app.inject({ method: 'PATCH', url: `/v1/admin/users/${u.id}`, headers: admin, payload: { status: 'blocked' } });
    expect(expectContract(res, 'adminUpdateUser', 200).status).toBe('blocked');
    const r = await app.inject({ method: 'POST', url: '/v1/auth/refresh', payload: { refresh_token: tokens.refresh_token } });
    expect(r.statusCode).toBe(401);
  });

  it('weigert een e-mailadres van iemand anders, en jezelf blokkeren of je adminrol afnemen', async () => {
    const u = await createUser({ email: 'lotte@example.com' });
    const dup = await app.inject({ method: 'PATCH', url: `/v1/admin/users/${u.id}`, headers: admin, payload: { email: 'admin@example.com' } });
    expectContract(dup, 'adminUpdateUser', 422);
    const self = await app.inject({
      method: 'PATCH',
      url: `/v1/admin/users/${adminId}`,
      headers: admin,
      payload: { status: 'blocked', roles: ['learner'] },
    });
    expect(expectContract(self, 'adminUpdateUser', 422).errors.map((e: { field: string }) => e.field)).toEqual(['status', 'roles']);
  });

  it('verwijdert een gebruiker volledig, maar niet jezelf', async () => {
    const u = await createUser({ email: 'lotte@example.com' });
    expect((await app.inject({ method: 'DELETE', url: `/v1/admin/users/${u.id}`, headers: admin })).statusCode).toBe(204);
    expect(await prisma.user.findUnique({ where: { id: u.id } })).toBeNull();
    expectContract(await app.inject({ method: 'DELETE', url: `/v1/admin/users/${u.id}`, headers: admin }), 'adminDeleteUser', 404);
    expect((await app.inject({ method: 'DELETE', url: `/v1/admin/users/${adminId}`, headers: admin })).statusCode).toBe(403);
  });
});

describe('rollen en beleggersprofielen', () => {
  it('lijst de rollen', async () => {
    await createUser({ roles: ['learner', 'support'] });
    const body = expectContract(await app.inject({ method: 'GET', url: '/v1/admin/roles', headers: admin }), 'adminListRoles', 200);
    expect(body.data.map((r: { name: string }) => r.name)).toEqual(['learner', 'admin', 'support']);
  });

  it('maakt en wijzigt een beleggersprofiel', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/v1/admin/investor-profiles',
      headers: admin,
      payload: { code: 'income', name: 'Inkomen', description: 'Regelmatig inkomen.' },
    });
    const p = expectContract(created, 'adminCreateInvestorProfile', 201);

    const dup = await app.inject({
      method: 'POST',
      url: '/v1/admin/investor-profiles',
      headers: admin,
      payload: { code: 'income', name: 'X' },
    });
    expect(expectContract(dup, 'adminCreateInvestorProfile', 422).errors.map((e: { field: string }) => e.field)).toEqual([
      'description',
      'code',
    ]);

    const upd = await app.inject({ method: 'PATCH', url: `/v1/admin/investor-profiles/${p.id}`, headers: admin, payload: { name: 'Inkomsten' } });
    expect(expectContract(upd, 'adminUpdateInvestorProfile', 200)).toMatchObject({ code: 'income', name: 'Inkomsten' });

    const missing = await app.inject({
      method: 'PATCH',
      url: '/v1/admin/investor-profiles/00000000-0000-4000-8000-000000000000',
      headers: admin,
      payload: { name: 'X' },
    });
    expectContract(missing, 'adminUpdateInvestorProfile', 404);
  });
});

describe('GET /admin/audit-log', () => {
  it('logt wijzigingen door beheerders, zonder persoonsgegevens', async () => {
    const created = (
      await app.inject({
        method: 'POST',
        url: '/v1/admin/users',
        headers: admin,
        payload: { email: 'nieuw@example.com', first_name: 'Pieter', last_name: 'Jansen', send_invite: false },
      })
    ).json();
    await app.inject({
      method: 'PATCH',
      url: `/v1/admin/users/${created.id}`,
      headers: admin,
      payload: { email: 'ander@example.com', status: 'blocked', roles: ['support'] },
    });
    await app.inject({ method: 'DELETE', url: `/v1/admin/users/${created.id}`, headers: admin });

    const res = await app.inject({ method: 'GET', url: `/v1/admin/audit-log?target_id=${created.id}`, headers: admin });
    const body = expectContract(res, 'adminListAuditLog', 200);
    expect(body.meta.total).toBe(3);
    expect(body.data.map((e: { action: string }) => e.action)).toEqual(['user.deleted', 'user.updated', 'user.created']);
    const updated = body.data[1];
    expect(updated.actor).toMatchObject({ id: adminId, email: 'admin@example.com' });
    expect(updated.changes).toEqual({ status: 'blocked', roles: ['support'], fields: ['email'] });
    expect(JSON.stringify(body)).not.toContain('ander@example.com');
    expect(JSON.stringify(body)).not.toContain('nieuw@example.com');
  });

  it('filtert op beheerder en type, en weigert een cursist', async () => {
    await app.inject({
      method: 'POST',
      url: '/v1/admin/investor-profiles',
      headers: admin,
      payload: { code: 'income', name: 'Inkomen', description: 'Regelmatig inkomen.' },
    });
    const res = await app.inject({
      method: 'GET',
      url: `/v1/admin/audit-log?actor_id=${adminId}&target_type=investor_profile`,
      headers: admin,
    });
    expect(expectContract(res, 'adminListAuditLog', 200).data[0].action).toBe('investor_profile.created');
    expectContract(await app.inject({ method: 'GET', url: '/v1/admin/audit-log?target_type=course', headers: admin }), 'adminListAuditLog', 422);

    await createUser({ email: 'cursist@example.com' });
    const learner = bearer((await login(app, 'cursist@example.com')).access_token);
    expectContract(await app.inject({ method: 'GET', url: '/v1/admin/audit-log', headers: learner }), 'adminListAuditLog', 403);
  });
});
