import type { FastifyPluginAsync } from 'fastify';
import type { Enrollment, EnrollmentSource, EnrollmentStatus, EnrollmentTargetType, Prisma } from '@prisma/client';
import type { components } from '../generated/api.js';
import { prisma } from '../db.js';
import { authenticate, requireRole } from '../lib/auth.js';
import { enumParam, pageMeta, parsePaging, uuidParam, uuidPathParams, type PageQuery } from '../lib/listing.js';
import { problem } from '../lib/problem.js';
import { validateBody, validationProblem, type FieldError } from '../lib/validation.js';

type S = components['schemas'];

const STATUSES: EnrollmentStatus[] = ['active', 'expired', 'revoked'];
const TARGET_TYPES: EnrollmentTargetType[] = ['course', 'program', 'software'];
const SOURCES: EnrollmentSource[] = ['order', 'subscription', 'manual', 'free'];

type Row = Enrollment & { user?: { first_name: string; last_name: string } };

/**
 * Een inschrijving met een einddatum in het verleden staat in de database misschien nog op
 * active; naar buiten tonen we ze dan als expired.
 */
const effectiveStatus = (e: Enrollment, now = new Date()): EnrollmentStatus =>
  e.status === 'active' && e.expires_at && e.expires_at <= now ? 'expired' : e.status;

/** Titels van de cursussen en leertrajecten waar de inschrijvingen naar wijzen. */
async function targetTitles(rows: Enrollment[]) {
  const ids = (type: EnrollmentTargetType) => rows.filter((r) => r.target_type === type).map((r) => r.target_id);
  const [courses, programs, software] = await Promise.all([
    prisma.course.findMany({ where: { id: { in: ids('course') } }, select: { id: true, title: true } }),
    prisma.learningProgram.findMany({ where: { id: { in: ids('program') } }, select: { id: true, title: true } }),
    prisma.software.findMany({ where: { id: { in: ids('software') } }, select: { id: true, name: true } }),
  ]);
  return new Map([...courses, ...programs, ...software.map((x) => ({ id: x.id, title: x.name }))].map((t) => [t.id, t.title]));
}

export async function toEnrollments(rows: Row[]): Promise<S['Enrollment'][]> {
  const titles = await targetTitles(rows);
  return rows.map((e) => ({
    id: e.id,
    user_id: e.user_id,
    ...(e.user ? { user_name: `${e.user.first_name} ${e.user.last_name}` } : {}),
    target_type: e.target_type,
    target_id: e.target_id,
    target_title: titles.get(e.target_id) ?? '(verwijderd)',
    source: e.source,
    source_id: e.source_id,
    status: effectiveStatus(e),
    started_at: e.started_at.toISOString(),
    expires_at: e.expires_at?.toISOString() ?? null,
    created_at: e.created_at.toISOString(),
  }));
}

export const withUser = { user: { select: { first_name: true, last_name: true } } } satisfies Prisma.EnrollmentInclude;

/** De eigen inschrijvingen van de cursist. */
export const myEnrollmentRoutes: FastifyPluginAsync = async (app) => {
  app.get('/me/enrollments', { preHandler: authenticate }, async (request) => {
    const rows = await prisma.enrollment.findMany({ where: { user_id: request.currentUser.id }, orderBy: { started_at: 'desc' } });
    return { data: await toEnrollments(rows) };
  });
};

/** Manueel toegang geven, verlengen en intrekken. Alleen voor admin. */
export const adminEnrollmentRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('preHandler', authenticate);
  app.addHook('preHandler', requireRole('admin'));
  app.addHook('preHandler', uuidPathParams);

  app.get<{ Querystring: PageQuery & { user_id?: string; target_type?: string; target_id?: string; status?: string; source?: string } }>(
    '/admin/enrollments',
    async (request, reply) => {
      const q = request.query;
      const errors: FieldError[] = [];
      const p = parsePaging(q, ['created_at', 'started_at', 'expires_at', 'status'] as const, '-created_at', errors);
      const userId = uuidParam(q.user_id, 'user_id', errors);
      const targetId = uuidParam(q.target_id, 'target_id', errors);
      const targetType = enumParam(q.target_type, TARGET_TYPES, 'target_type', errors);
      const status = enumParam(q.status, STATUSES, 'status', errors);
      const source = enumParam(q.source, SOURCES, 'source', errors);
      if (errors.length) return validationProblem(reply, errors);
      const now = new Date();
      const statusWhere: Prisma.EnrollmentWhereInput =
        status === 'active'
          ? { status: 'active', OR: [{ expires_at: null }, { expires_at: { gt: now } }] }
          : status === 'expired'
            ? { OR: [{ status: 'expired' }, { status: 'active', expires_at: { lte: now } }] }
            : status
              ? { status }
              : {};
      const where: Prisma.EnrollmentWhereInput = {
        ...(userId ? { user_id: userId } : {}),
        ...(targetId ? { target_id: targetId } : {}),
        ...(targetType ? { target_type: targetType } : {}),
        ...(source ? { source } : {}),
        ...statusWhere,
      };
      const orderBy: Prisma.EnrollmentOrderByWithRelationInput =
        p.sortField === 'expires_at' ? { expires_at: { sort: p.sortDir, nulls: 'last' } } : { [p.sortField]: p.sortDir };
      const [total, rows] = await prisma.$transaction([
        prisma.enrollment.count({ where }),
        prisma.enrollment.findMany({ where, orderBy: [orderBy, { id: 'asc' }], skip: p.skip, take: p.pageSize, include: withUser }),
      ]);
      return { data: await toEnrollments(rows), meta: pageMeta(p.page, p.pageSize, total) };
    },
  );

  app.post<{ Body: S['EnrollmentInput'] }>(
    '/admin/enrollments',
    { preHandler: validateBody('adminCreateEnrollment') },
    async (request, reply) => {
      const b = request.body;
      const errors: FieldError[] = [];
      if (!(await prisma.user.findUnique({ where: { id: b.user_id }, select: { id: true } })))
        errors.push({ field: 'user_id', message: 'Onbekende gebruiker.' });
      const target =
        b.target_type === 'course'
          ? await prisma.course.findUnique({ where: { id: b.target_id }, select: { id: true } })
          : b.target_type === 'software'
            ? await prisma.software.findUnique({ where: { id: b.target_id }, select: { id: true } })
            : await prisma.learningProgram.findUnique({ where: { id: b.target_id }, select: { id: true } });
      if (!target)
        errors.push({
          field: 'target_id',
          message: b.target_type === 'course' ? 'Onbekende cursus.' : b.target_type === 'software' ? 'Onbekende software.' : 'Onbekend leertraject.',
        });
      if (b.expires_at && new Date(b.expires_at) <= new Date())
        errors.push({ field: 'expires_at', message: 'Moet in de toekomst liggen.' });
      if (errors.length) return validationProblem(reply, errors);
      // `note` uit het contract heeft nog geen kolom in het datamodel; we loggen hem.
      if (b.note) request.log.info({ note: b.note, user_id: b.user_id, target_id: b.target_id }, 'Manuele inschrijving');
      const row = await prisma.enrollment.create({
        data: {
          user_id: b.user_id,
          target_type: b.target_type,
          target_id: b.target_id,
          source: 'manual',
          expires_at: b.expires_at ? new Date(b.expires_at) : null,
        },
        include: withUser,
      });
      return reply.code(201).send((await toEnrollments([row]))[0]);
    },
  );

  app.get<{ Params: { id: string } }>('/admin/enrollments/:id', async (request, reply) => {
    const row = await prisma.enrollment.findUnique({ where: { id: request.params.id }, include: withUser });
    if (!row) return problem(reply, 404, 'Inschrijving niet gevonden.');
    return (await toEnrollments([row]))[0];
  });

  app.patch<{ Params: { id: string }; Body: { status?: EnrollmentStatus; expires_at?: string | null } }>(
    '/admin/enrollments/:id',
    { preHandler: validateBody('adminUpdateEnrollment') },
    async (request, reply) => {
      const existing = await prisma.enrollment.findUnique({ where: { id: request.params.id }, select: { id: true } });
      if (!existing) return problem(reply, 404, 'Inschrijving niet gevonden.');
      const { status, expires_at } = request.body;
      const row = await prisma.enrollment.update({
        where: { id: existing.id },
        data: { status, expires_at: expires_at === undefined ? undefined : expires_at ? new Date(expires_at) : null },
        include: withUser,
      });
      return (await toEnrollments([row]))[0];
    },
  );
};
