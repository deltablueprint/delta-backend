import { expect } from 'vitest';
import type { LightMyRequestResponse } from 'fastify';
import type { RoleName } from '@prisma/client';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/db.js';
import { MemoryMailer } from '../src/lib/mailer.js';
import { hashPassword } from '../src/lib/passwords.js';
import { responseValidator, toFieldErrors } from '../src/lib/validation.js';
import { fakeVideoProvider } from '../src/lib/video/index.js';
import { FakeStripeGateway } from '../src/lib/billing/stripe.js';
import { FakeJorttClient } from '../src/lib/billing/jortt.js';

export const PASSWORD = 'correct-horse-battery';

export async function setupApp() {
  const mailer = new MemoryMailer();
  // Bunny Stream in het geheugen: `bunny.videos` is wat Bunny zou bewaren.
  const { provider: video, api: bunny } = fakeVideoProvider();
  const stripe = new FakeStripeGateway();
  const jortt = new FakeJorttClient();
  const app = await buildApp({ logger: false, mailer, video, stripe, jortt });
  return { app, mailer, video, bunny, stripe, jortt };
}

export async function resetDb() {
  await prisma.$executeRawUnsafe(
    'TRUNCATE users, roles, investor_profiles, refresh_tokens, password_tokens, consents, user_profiles, user_roles, ' +
      'courses, modules, lessons, assets, lesson_attachments, course_investor_profiles, learning_programs, program_items, ' +
      'enrollments, lesson_progress, course_progress, quizzes, questions, quiz_attempts, certificates, audit_log, products, product_grants, orders CASCADE',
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

/**
 * Een cursus met modules en lessen rechtstreeks in de database, voor tests.
 * `modules` is per module een lijst lesduren; de eerste les is een inkijkles.
 */
export async function createCourse(
  opts: { slug?: string; status?: 'draft' | 'published' | 'archived'; modules?: number[][]; drip?: (number | null)[] } = {},
) {
  const slug = opts.slug ?? `cursus-${++counter}`;
  const course = await prisma.course.create({
    data: {
      title: `Cursus ${slug}`,
      slug,
      description: 'Beschrijving',
      status: opts.status ?? 'published',
      published_at: (opts.status ?? 'published') === 'published' ? new Date() : null,
    },
  });
  const lessons: { id: string; module_id: string; duration_minutes: number }[] = [];
  const modules = [];
  for (const [mi, durations] of (opts.modules ?? [[5, 10], [15]]).entries()) {
    const m = await prisma.module.create({
      data: { course_id: course.id, title: `Module ${mi + 1}`, position: mi + 1, drip_days: opts.drip?.[mi] ?? null },
    });
    modules.push(m);
    for (const [li, duration] of durations.entries()) {
      lessons.push(
        await prisma.lesson.create({
          data: {
            module_id: m.id,
            title: `Les ${mi + 1}.${li + 1}`,
            type: 'text',
            body: 'Lestekst',
            position: li + 1,
            duration_minutes: duration,
            is_preview: mi === 0 && li === 0,
          },
        }),
      );
    }
  }
  const minutes = lessons.reduce((n, l) => n + l.duration_minutes, 0);
  await prisma.course.update({ where: { id: course.id }, data: { estimated_minutes: minutes } });
  return { course, modules, lessons };
}

export async function enroll(userId: string, courseId: string, opts: { started_at?: Date; expires_at?: Date | null } = {}) {
  return prisma.enrollment.create({
    data: {
      user_id: userId,
      target_type: 'course',
      target_id: courseId,
      source: 'manual',
      started_at: opts.started_at ?? new Date(),
      expires_at: opts.expires_at ?? null,
    },
  });
}
