import { expect } from 'vitest';
import type { LightMyRequestResponse } from 'fastify';
import type { RoleName } from '@prisma/client';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/db.js';
import { MemoryMailer } from '../src/lib/mailer.js';
import { hashPassword } from '../src/lib/passwords.js';
import { responseValidator, toFieldErrors } from '../src/lib/validation.js';

export const PASSWORD = 'correct-horse-battery';

export async function setupApp() {
  const mailer = new MemoryMailer();
  const app = await buildApp({ logger: false, mailer });
  return { app, mailer };
}

export async function resetDb() {
  await prisma.$executeRawUnsafe(
    'TRUNCATE users, roles, investor_profiles, refresh_tokens, password_tokens, consents, user_profiles, user_roles CASCADE',
  );
}

let counter = 0;
const passwordHash = hashPassword(PASSWORD);

export async function createUser(opts: { roles?: RoleName[]; email?: string; status?: 'active' | 'blocked' } = {}) {
  const email = opts.email ?? `gebruiker${++counter}@example.com`;
  const roles = await Promise.all(
    (opts.roles ?? ['learner']).map((name) => prisma.role.upsert({ where: { name }, update: {}, create: { name } })),
  );
  return prisma.user.create({
    data: {
      email,
      password_hash: await passwordHash,
      first_name: 'Lotte',
      last_name: 'Peeters',
      status: opts.status ?? 'active',
      roles: { create: roles.map((r) => ({ role_id: r.id })) },
    },
  });
}

type App = Awaited<ReturnType<typeof setupApp>>['app'];

export async function login(app: App, email: string, password = PASSWORD) {
  const res = await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email, password } });
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as { access_token: string; refresh_token: string };
}

export const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

/** Controleert statuscode én dat de body exact het schema uit openapi.yaml volgt. */
export function expectContract(res: LightMyRequestResponse, operationId: string, status: number) {
  expect(res.statusCode, res.body).toBe(status);
  if (!res.body) return;
  const validate = responseValidator(operationId, status);
  const body = res.json();
  const ok = validate(body);
  expect(ok ? [] : toFieldErrors(validate.errors), `${operationId} ${status} volgt het contract niet`).toEqual([]);
  if (status >= 400) expect(res.headers['content-type']).toContain('application/problem+json');
  return body;
}
