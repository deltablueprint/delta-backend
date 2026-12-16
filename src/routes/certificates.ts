import type { FastifyPluginAsync } from 'fastify';
import type { EnrollmentTargetType, Prisma } from '@prisma/client';
import type { components } from '../generated/api.js';
import { prisma } from '../db.js';
import { authenticate, requireRole } from '../lib/auth.js';
import { catchUpCertificates, certificatePdf, normalizeCode, toCertificate } from '../lib/certificates.js';
import { enumParam, pageMeta, parsePaging, uuidParam, uuidPathParams, type PageQuery } from '../lib/listing.js';
import { problem } from '../lib/problem.js';
import { validateBody, validationProblem, type FieldError } from '../lib/validation.js';

type S = components['schemas'];

/** Eigen certificaten, en de publieke verificatie en pdf met de code. */
export const certificateRoutes: FastifyPluginAsync = async (app) => {
  app.get('/me/certificates', { preHandler: authenticate }, async (request) => {
    await catchUpCertificates(request.currentUser.id);
    const rows = await prisma.certificate.findMany({
      where: { user_id: request.currentUser.id },
      orderBy: [{ issued_at: 'desc' }, { id: 'asc' }],
    });
    return { data: rows.map(toCertificate) };
  });

  const byCode = (code: string) => prisma.certificate.findUnique({ where: { code: normalizeCode(code) } });

  app.get<{ Params: { code: string } }>('/certificates/:code', async (request, reply) => {
    const c = await byCode(request.params.code);
    if (!c) return problem(reply, 404, 'Geen certificaat met deze code.');
    const result: S['CertificateVerification'] = {
      code: c.code,
      status: c.revoked_at ? 'revoked' : 'valid',
      recipient_name: c.recipient_name,
      title: c.title,
      target_type: c.target_type,
      issued_at: c.issued_at.toISOString(),
      revoked_at: c.revoked_at?.toISOString() ?? null,
    };
    return result;
  });

  app.get<{ Params: { code: string } }>('/certificates/:code/pdf', async (request, reply) => {
    const c = await byCode(request.params.code);
    if (!c || c.revoked_at) return problem(reply, 404, 'Geen certificaat met deze code.');
    const pdf = await certificatePdf(c);
    return reply
      .type('application/pdf')
      .header('content-disposition', `inline; filename="certificaat-${c.code}.pdf"`)
      .header('cache-control', 'private, max-age=300')
      .send(Buffer.from(pdf));
  });
};

/** Uitgereikte certificaten bekijken (ook instructor en support) en intrekken (admin). */
export const adminCertificateRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('preHandler', uuidPathParams);
  app.addHook('preHandler', authenticate);

  app.get<{ Querystring: PageQuery & { q?: string; user_id?: string; target_type?: string; target_id?: string; revoked?: string } }>(
    '/admin/certificates',
    { preHandler: requireRole('admin', 'instructor', 'support') },
    async (request, reply) => {
      const q = request.query;
      const errors: FieldError[] = [];
      const p = parsePaging(q, ['issued_at', 'created_at', 'recipient_name', 'title'] as const, '-issued_at', errors);
      const userId = uuidParam(q.user_id, 'user_id', errors);
      const targetType = enumParam(q.target_type, ['course', 'program'] as EnrollmentTargetType[], 'target_type', errors);
      const targetId = uuidParam(q.target_id, 'target_id', errors);
      const revoked = enumParam(q.revoked, ['true', 'false'] as const, 'revoked', errors);
      if (errors.length) return validationProblem(reply, errors);
      const term = q.q?.trim();
      const where: Prisma.CertificateWhereInput = {
        ...(userId ? { user_id: userId } : {}),
        ...(targetType ? { target_type: targetType } : {}),
        ...(targetId ? { target_id: targetId } : {}),
        ...(revoked === 'true' ? { revoked_at: { not: null } } : revoked === 'false' ? { revoked_at: null } : {}),
        ...(term
          ? {
              OR: [
                { recipient_name: { contains: term, mode: 'insensitive' } },
                { title: { contains: term, mode: 'insensitive' } },
                { code: { contains: term, mode: 'insensitive' } },
                { user: { email: { contains: term, mode: 'insensitive' } } },
              ],
            }
          : {}),
      };
      const [total, rows] = await prisma.$transaction([
        prisma.certificate.count({ where }),
        prisma.certificate.findMany({ where, orderBy: [{ [p.sortField]: p.sortDir }, { id: 'asc' }], skip: p.skip, take: p.pageSize }),
      ]);
      const data: S['AdminCertificate'][] = rows.map((c) => ({ ...toCertificate(c), user_id: c.user_id }));
      return { data, meta: pageMeta(p.page, p.pageSize, total) };
    },
  );

  app.patch<{ Params: { id: string }; Body: { revoked: boolean } }>(
    '/admin/certificates/:id',
    { preHandler: [requireRole('admin'), validateBody('adminUpdateCertificate')] },
    async (request, reply) => {
      const existing = await prisma.certificate.findUnique({ where: { id: request.params.id } });
      if (!existing) return problem(reply, 404, 'Certificaat niet gevonden.');
      const revokedAt = request.body.revoked ? (existing.revoked_at ?? new Date()) : null;
      const c = await prisma.certificate.update({ where: { id: existing.id }, data: { revoked_at: revokedAt } });
      return { ...toCertificate(c), user_id: c.user_id } satisfies S['AdminCertificate'];
    },
  );
};
