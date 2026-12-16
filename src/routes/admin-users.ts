import type { FastifyPluginAsync } from 'fastify';
import { Prisma, type RoleName, type UserStatus } from '@prisma/client';
import type { components } from '../generated/api.js';
import { config } from '../config.js';
import { prisma } from '../db.js';
import { authenticate, requireRole } from '../lib/auth.js';
import { passwordLink } from '../lib/mailer.js';
import { newOpaqueToken } from '../lib/passwords.js';
import { problem } from '../lib/problem.js';
import { normalizeEmail, roleConnections, toAdminUser, toAdminUserDetail, userInclude, loadUser } from '../lib/users.js';
import { blankFields, validateBody, validationProblem, type FieldError } from '../lib/validation.js';

type S = components['schemas'];

const ROLE_NAMES: RoleName[] = ['learner', 'instructor', 'admin', 'support'];
const STATUSES: UserStatus[] = ['active', 'blocked'];
const SORTABLE = ['created_at', 'updated_at', 'email', 'first_name', 'last_name', 'last_login_at'] as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type ListQuery = { page?: string; page_size?: string; sort?: string; q?: string; status?: string; role?: string };

function parseList(q: ListQuery): { errors: FieldError[]; page: number; pageSize: number; orderBy: Prisma.UserOrderByWithRelationInput } {
  const errors: FieldError[] = [];
  const page = q.page === undefined ? 1 : Number(q.page);
  const pageSize = q.page_size === undefined ? 25 : Number(q.page_size);
  if (!Number.isInteger(page) || page < 1) errors.push({ field: 'page', message: 'Geheel getal vanaf 1.' });
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100)
    errors.push({ field: 'page_size', message: 'Geheel getal van 1 tot 100.' });
  const sort = q.sort ?? '-created_at';
  const field = sort.replace(/^-/, '');
  if (!(SORTABLE as readonly string[]).includes(field))
    errors.push({ field: 'sort', message: `Sorteer op: ${SORTABLE.join(', ')}.` });
  if (q.status !== undefined && !STATUSES.includes(q.status as UserStatus))
    errors.push({ field: 'status', message: `Kies uit: ${STATUSES.join(', ')}.` });
  if (q.role !== undefined && !ROLE_NAMES.includes(q.role as RoleName))
    errors.push({ field: 'role', message: `Kies uit: ${ROLE_NAMES.join(', ')}.` });
  const dir = sort.startsWith('-') ? 'desc' : 'asc';
  const orderBy =
    field === 'last_login_at' ? { last_login_at: { sort: dir, nulls: 'last' } } : { [field]: dir };
  return { errors, page, pageSize, orderBy: orderBy as Prisma.UserOrderByWithRelationInput };
}

async function sendInvite(app: Parameters<FastifyPluginAsync>[0], user: { id: string; email: string; first_name: string }) {
  const { token, hash } = newOpaqueToken('pi_');
  await prisma.passwordToken.create({
    data: { user_id: user.id, token_hash: hash, purpose: 'invite', expires_at: new Date(Date.now() + config.inviteTokenTtl * 1000) },
  });
  await app.mailer.send({
    to: user.email,
    subject: 'Je account bij Delta Blueprint',
    text:
      `Hallo ${user.first_name},\n\nEr is een account voor je aangemaakt bij Delta Blueprint. ` +
      `Kies hier je wachtwoord:\n${passwordLink(token)}\n\nDe link is ${Math.round(config.inviteTokenTtl / 86400)} dagen geldig.`,
  });
}

/** Beheer van gebruikers, rollen en beleggersprofielen. Alleen voor de rol admin. */
export const adminUserRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('preHandler', authenticate);
  app.addHook('preHandler', requireRole('admin'));

  // Ongeldige id in het pad: gewoon niet gevonden, in plaats van een databasefout.
  app.addHook('preHandler', async (request, reply) => {
    const id = (request.params as { id?: string } | undefined)?.id;
    if (id !== undefined && !UUID.test(id)) return problem(reply, 404, 'Niet gevonden.');
  });

  app.get<{ Querystring: ListQuery }>('/admin/users', async (request, reply) => {
    const { errors, page, pageSize, orderBy } = parseList(request.query);
    if (errors.length) return validationProblem(reply, errors);
    const { q, status, role } = request.query;
    const term = q?.trim();
    const where: Prisma.UserWhereInput = {
      ...(status ? { status: status as UserStatus } : {}),
      ...(role ? { roles: { some: { role: { name: role as RoleName } } } } : {}),
      ...(term
        ? {
            OR: [
              { email: { contains: term, mode: 'insensitive' } },
              { first_name: { contains: term, mode: 'insensitive' } },
              { last_name: { contains: term, mode: 'insensitive' } },
            ],
          }
        : {}),
    };
    const [total, rows] = await prisma.$transaction([
      prisma.user.count({ where }),
      prisma.user.findMany({
        where,
        orderBy: [orderBy, { id: 'asc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
        include: { roles: { include: { role: true } } },
      }),
    ]);
    return { data: rows.map(toAdminUser), meta: { page, page_size: pageSize, total } };
  });

  app.post<{ Body: S['AdminUserCreate'] }>(
    '/admin/users',
    { preHandler: validateBody('adminCreateUser') },
    async (request, reply) => {
      const b = request.body;
      const errors = blankFields(b, ['first_name', 'last_name']);
      if (errors.length) return validationProblem(reply, errors);
      try {
        const user = await prisma.$transaction(async (tx) =>
          tx.user.create({
            data: {
              email: normalizeEmail(b.email),
              first_name: b.first_name.trim(),
              last_name: b.last_name.trim(),
              locale: b.locale ?? 'nl',
              roles: { create: await roleConnections(tx, b.roles ?? ['learner']) },
              profile: { create: {} },
            },
            include: userInclude,
          }),
        );
        if (b.send_invite ?? true) await sendInvite(app, user);
        return reply.code(201).send(toAdminUser(user));
      } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
          return problem(reply, 409, 'Dit e-mailadres is al in gebruik.', {
            errors: [{ field: 'email', message: 'Dit e-mailadres is al in gebruik.' }],
          });
        }
        throw err;
      }
    },
  );

  app.get<{ Params: { id: string } }>('/admin/users/:id', async (request, reply) => {
    const user = await loadUser(request.params.id);
    if (!user) return problem(reply, 404, 'Gebruiker niet gevonden.');
    return toAdminUserDetail(user);
  });

  app.patch<{ Params: { id: string }; Body: S['AdminUserUpdate'] }>(
    '/admin/users/:id',
    { preHandler: validateBody('adminUpdateUser') },
    async (request, reply) => {
      const b = request.body;
      const id = request.params.id;
      const existing = await prisma.user.findUnique({ where: { id }, select: { id: true } });
      if (!existing) return problem(reply, 404, 'Gebruiker niet gevonden.');

      const errors = blankFields(b, ['first_name', 'last_name']);
      const isSelf = id === request.currentUser.id;
      if (isSelf && b.status === 'blocked') errors.push({ field: 'status', message: 'Je kan jezelf niet blokkeren.' });
      if (isSelf && b.roles && !b.roles.includes('admin'))
        errors.push({ field: 'roles', message: 'Je kan je eigen adminrol niet afnemen.' });
      if (b.email) {
        const other = await prisma.user.findUnique({ where: { email: normalizeEmail(b.email) }, select: { id: true } });
        if (other && other.id !== id) errors.push({ field: 'email', message: 'Dit e-mailadres is al in gebruik.' });
      }
      if (b.investor_profile_id) {
        const p = await prisma.investorProfile.findUnique({ where: { id: b.investor_profile_id } });
        if (!p) errors.push({ field: 'investor_profile_id', message: 'Onbekend beleggersprofiel.' });
      }
      if (errors.length) return validationProblem(reply, errors);

      await prisma.$transaction(async (tx) => {
        await tx.user.update({
          where: { id },
          data: {
            email: b.email ? normalizeEmail(b.email) : undefined,
            first_name: b.first_name?.trim(),
            last_name: b.last_name?.trim(),
            locale: b.locale,
            status: b.status,
          },
        });
        if (b.roles) {
          await tx.userRole.deleteMany({ where: { user_id: id } });
          await tx.userRole.createMany({ data: (await roleConnections(tx, b.roles)).map((r) => ({ ...r, user_id: id })) });
        }
        if (b.investor_profile_id !== undefined || b.experience_level !== undefined) {
          const data = { investor_profile_id: b.investor_profile_id, experience_level: b.experience_level };
          await tx.userProfile.upsert({ where: { user_id: id }, create: { user_id: id, ...data }, update: data });
        }
        // Geblokkeerd: bestaande sessies meteen intrekken.
        if (b.status === 'blocked') {
          await tx.refreshToken.updateMany({ where: { user_id: id, revoked_at: null }, data: { revoked_at: new Date() } });
        }
      });
      return toAdminUserDetail((await loadUser(id))!);
    },
  );

  app.delete<{ Params: { id: string } }>('/admin/users/:id', async (request, reply) => {
    if (request.params.id === request.currentUser.id) {
      return problem(reply, 403, 'Je kan je eigen account niet verwijderen.');
    }
    // Hard delete (GDPR): profiel, toestemmingen, inschrijvingen en voortgang gaan mee (cascade).
    const { count } = await prisma.user.deleteMany({ where: { id: request.params.id } });
    if (count === 0) return problem(reply, 404, 'Gebruiker niet gevonden.');
    return reply.code(204).send();
  });

  app.get('/admin/roles', async (): Promise<{ data: S['Role'][] }> => {
    const rows = await prisma.role.findMany();
    rows.sort((a, b) => ROLE_NAMES.indexOf(a.name) - ROLE_NAMES.indexOf(b.name));
    return { data: rows.map((r) => ({ id: r.id, name: r.name, ...(r.description ? { description: r.description } : {}) })) };
  });

  app.post<{ Body: S['InvestorProfileInput'] }>(
    '/admin/investor-profiles',
    { preHandler: validateBody('adminCreateInvestorProfile') },
    async (request, reply) => {
      const b = request.body;
      const errors: FieldError[] = (['code', 'name', 'description'] as const)
        .filter((f) => !b[f]?.trim())
        .map((field) => ({ field, message: 'Dit veld is verplicht.' }));
      if (b.code && (await prisma.investorProfile.findUnique({ where: { code: b.code.trim() } })))
        errors.push({ field: 'code', message: 'Deze code bestaat al.' });
      if (errors.length) return validationProblem(reply, errors);
      const p = await prisma.investorProfile.create({
        data: { code: b.code!.trim(), name: b.name!.trim(), description: b.description!.trim() },
      });
      return reply.code(201).send({ id: p.id, code: p.code, name: p.name, description: p.description });
    },
  );

  app.patch<{ Params: { id: string }; Body: S['InvestorProfileInput'] }>(
    '/admin/investor-profiles/:id',
    { preHandler: validateBody('adminUpdateInvestorProfile') },
    async (request, reply) => {
      const b = request.body;
      const id = request.params.id;
      if (!(await prisma.investorProfile.findUnique({ where: { id } }))) return problem(reply, 404, 'Beleggersprofiel niet gevonden.');
      const errors = blankFields(b, ['code', 'name', 'description']);
      if (b.code) {
        const other = await prisma.investorProfile.findUnique({ where: { code: b.code.trim() } });
        if (other && other.id !== id) errors.push({ field: 'code', message: 'Deze code bestaat al.' });
      }
      if (errors.length) return validationProblem(reply, errors);
      const p = await prisma.investorProfile.update({
        where: { id },
        data: { code: b.code?.trim(), name: b.name?.trim(), description: b.description?.trim() },
      });
      return { id: p.id, code: p.code, name: p.name, description: p.description };
    },
  );
};
