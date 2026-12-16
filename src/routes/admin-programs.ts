import type { FastifyPluginAsync } from 'fastify';
import { Prisma, type CourseStatus } from '@prisma/client';
import type { components } from '../generated/api.js';
import { prisma } from '../db.js';
import { authenticate, requireRole } from '../lib/auth.js';
import { freeProgramSlug, slugify } from '../lib/content.js';
import { enumParam, pageMeta, parsePaging, uuidParam, uuidPathParams, type PageQuery } from '../lib/listing.js';
import { problem } from '../lib/problem.js';
import { blankFields, validateBody, validationProblem, type FieldError } from '../lib/validation.js';

type S = components['schemas'];

const STATUSES: CourseStatus[] = ['draft', 'published', 'archived'];

const adminProgramInclude = {
  items: { orderBy: { position: 'asc' }, include: { course: { select: { title: true, status: true } } } },
} satisfies Prisma.LearningProgramInclude;

type AdminProgramRow = Prisma.LearningProgramGetPayload<{ include: typeof adminProgramInclude }>;

function toAdminProgram(p: AdminProgramRow): S['AdminProgram'] {
  return {
    id: p.id,
    title: p.title,
    slug: p.slug,
    description: p.description,
    cover_image: p.cover_image,
    investor_profile_id: p.investor_profile_id,
    is_sequential: p.is_sequential,
    status: p.status,
    published_at: p.published_at?.toISOString() ?? null,
    items: p.items.map((i) => ({
      id: i.id,
      course_id: i.course_id,
      course_title: i.course.title,
      course_status: i.course.status,
      position: i.position,
      is_required: i.is_required,
      unlock_after_item_id: i.unlock_after_item_id,
    })),
    created_at: p.created_at.toISOString(),
    updated_at: p.updated_at.toISOString(),
  };
}

const loadAdminProgram = (id: string) => prisma.learningProgram.findUnique({ where: { id }, include: adminProgramInclude });

const isUniqueViolation = (err: unknown) => err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';

async function unknownInvestorProfile(id: string | null | undefined): Promise<FieldError[]> {
  if (!id) return [];
  const found = await prisma.investorProfile.findUnique({ where: { id }, select: { id: true } });
  return found ? [] : [{ field: 'investor_profile_id', message: 'Onbekend beleggersprofiel.' }];
}

/**
 * Kan een traject met deze cursussen gepubliceerd zijn? Minstens één gepubliceerde cursus en geen
 * concepten: een cursist zou anders een cursus zien die hij niet kan openen.
 */
function publishErrors(courses: { title: string; status: CourseStatus }[], field: string): FieldError[] {
  const drafts = courses.filter((c) => c.status === 'draft');
  if (drafts.length)
    return [{ field, message: `Een gepubliceerd leertraject kan geen conceptcursussen bevatten: ${drafts.map((c) => c.title).join(', ')}.` }];
  if (!courses.some((c) => c.status === 'published'))
    return [{ field, message: 'Een gepubliceerd leertraject heeft minstens één gepubliceerde cursus nodig.' }];
  return [];
}

/**
 * Beheer van leertrajecten: een traject bundelt cursussen in een volgorde, eventueel voor een
 * beleggersprofiel. Voor admin en instructor, zoals de rest van het contentbeheer.
 */
export const adminProgramRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('preHandler', authenticate);
  app.addHook('preHandler', requireRole('admin', 'instructor'));
  app.addHook('preHandler', uuidPathParams);

  app.get<{ Querystring: PageQuery & { q?: string; status?: string; investor_profile_id?: string } }>(
    '/admin/programs',
    async (request, reply) => {
      const errors: FieldError[] = [];
      const SORTABLE = ['created_at', 'updated_at', 'title', 'slug', 'status', 'published_at'] as const;
      const p = parsePaging(request.query, SORTABLE, '-updated_at', errors);
      const status = enumParam(request.query.status, STATUSES, 'status', errors);
      const profileId = uuidParam(request.query.investor_profile_id, 'investor_profile_id', errors);
      if (errors.length) return validationProblem(reply, errors);
      const term = request.query.q?.trim();
      const where: Prisma.LearningProgramWhereInput = {
        ...(status ? { status } : {}),
        ...(profileId ? { investor_profile_id: profileId } : {}),
        ...(term
          ? {
              OR: [
                { title: { contains: term, mode: 'insensitive' } },
                { slug: { contains: term, mode: 'insensitive' } },
                { description: { contains: term, mode: 'insensitive' } },
              ],
            }
          : {}),
      };
      const orderBy: Prisma.LearningProgramOrderByWithRelationInput =
        p.sortField === 'published_at' ? { published_at: { sort: p.sortDir, nulls: 'last' } } : { [p.sortField]: p.sortDir };
      const [total, rows] = await prisma.$transaction([
        prisma.learningProgram.count({ where }),
        prisma.learningProgram.findMany({ where, orderBy: [orderBy, { id: 'asc' }], skip: p.skip, take: p.pageSize, include: adminProgramInclude }),
      ]);
      return { data: rows.map(toAdminProgram), meta: pageMeta(p.page, p.pageSize, total) };
    },
  );

  app.post<{ Body: S['AdminProgramInput'] }>('/admin/programs', { preHandler: validateBody('adminCreateProgram') }, async (request, reply) => {
    const b = request.body;
    const errors = [...blankFields(b, ['title']), ...(await unknownInvestorProfile(b.investor_profile_id))];
    if (b.title === undefined) errors.push({ field: 'title', message: 'Dit veld is verplicht.' });
    if (b.status === 'published')
      errors.push({ field: 'status', message: 'Een leertraject zonder cursussen kan niet gepubliceerd worden. Maak het eerst als concept aan.' });
    if (errors.length) return validationProblem(reply, errors);
    try {
      const program = await prisma.$transaction(async (tx) => {
        const slug = b.slug ?? (await freeProgramSlug(tx, slugify(b.title!)));
        return tx.learningProgram.create({
          data: {
            title: b.title!.trim(),
            slug,
            description: b.description ?? '',
            cover_image: b.cover_image,
            investor_profile_id: b.investor_profile_id,
            is_sequential: b.is_sequential,
            status: b.status,
          },
          include: adminProgramInclude,
        });
      });
      return reply.code(201).send(toAdminProgram(program));
    } catch (err) {
      if (isUniqueViolation(err))
        return problem(reply, 409, 'Deze slug is al in gebruik.', { errors: [{ field: 'slug', message: 'Deze slug is al in gebruik.' }] });
      throw err;
    }
  });

  app.get<{ Params: { id: string } }>('/admin/programs/:id', async (request, reply) => {
    const program = await loadAdminProgram(request.params.id);
    if (!program) return problem(reply, 404, 'Leertraject niet gevonden.');
    return toAdminProgram(program);
  });

  app.patch<{ Params: { id: string }; Body: S['AdminProgramInput'] }>(
    '/admin/programs/:id',
    { preHandler: validateBody('adminUpdateProgram') },
    async (request, reply) => {
      const b = request.body;
      const existing = await loadAdminProgram(request.params.id);
      if (!existing) return problem(reply, 404, 'Leertraject niet gevonden.');
      const errors = [...blankFields(b, ['title']), ...(await unknownInvestorProfile(b.investor_profile_id))];
      if (b.slug && b.slug !== existing.slug && (await prisma.learningProgram.findUnique({ where: { slug: b.slug }, select: { id: true } })))
        errors.push({ field: 'slug', message: 'Deze slug is al in gebruik.' });
      const publishing = b.status === 'published' && existing.status !== 'published';
      if (publishing) errors.push(...publishErrors(existing.items.map((i) => i.course), 'status'));
      if (errors.length) return validationProblem(reply, errors);

      const program = await prisma.learningProgram.update({
        where: { id: existing.id },
        data: {
          title: b.title?.trim(),
          slug: b.slug,
          description: b.description,
          cover_image: b.cover_image,
          investor_profile_id: b.investor_profile_id,
          is_sequential: b.is_sequential,
          status: b.status,
          ...(publishing ? { published_at: new Date() } : {}),
        },
        include: adminProgramInclude,
      });
      return toAdminProgram(program);
    },
  );

  app.delete<{ Params: { id: string } }>('/admin/programs/:id', async (request, reply) => {
    const id = request.params.id;
    const program = await prisma.learningProgram.findUnique({ where: { id }, select: { id: true } });
    if (!program) return problem(reply, 404, 'Leertraject niet gevonden.');
    const [enrollments, grants] = await Promise.all([
      prisma.enrollment.count({ where: { target_type: 'program', target_id: id } }),
      prisma.productGrant.count({ where: { grant_type: 'program', grant_id: id } }),
    ]);
    if (enrollments)
      return problem(reply, 409, 'Er hangen inschrijvingen aan dit leertraject.', {
        detail: 'Archiveer het leertraject in plaats van het te verwijderen (status archived).',
      });
    if (grants)
      return problem(reply, 409, 'Een product geeft toegang tot dit leertraject.', { detail: 'Haal het eerst uit het product.' });
    await prisma.learningProgram.delete({ where: { id } });
    return reply.code(204).send();
  });

  /**
   * Zet de cursussen van een traject in één keer, in de volgorde van de array. Items van cursussen
   * die blijven, houden hun id (unlock_after_item_id blijft dan stabiel voor de frontend).
   */
  app.put<{ Params: { id: string }; Body: { items: S['ProgramItemInput'][] } }>(
    '/admin/programs/:id/items',
    { preHandler: validateBody('adminReplaceProgramItems') },
    async (request, reply) => {
      const existing = await loadAdminProgram(request.params.id);
      if (!existing) return problem(reply, 404, 'Leertraject niet gevonden.');
      const items = request.body.items;
      const errors: FieldError[] = [];

      const courseIds = items.map((i) => i.course_id);
      const courses = new Map(
        (await prisma.course.findMany({ where: { id: { in: courseIds } }, select: { id: true, title: true, status: true } })).map((c) => [c.id, c]),
      );
      const seen = new Set<string>();
      items.forEach((item, i) => {
        if (!courses.has(item.course_id)) errors.push({ field: `items.${i}.course_id`, message: 'Onbekende cursus.' });
        else if (seen.has(item.course_id)) errors.push({ field: `items.${i}.course_id`, message: 'Elke cursus maar één keer in een leertraject.' });
        const after = item.unlock_after_course_id;
        // Enkel naar een eerdere cursus wijzen: zo kan er geen kring ontstaan waarin niets ooit opengaat.
        if (after && !seen.has(after))
          errors.push({
            field: `items.${i}.unlock_after_course_id`,
            message: after === item.course_id ? 'Een cursus kan niet na zichzelf openen.' : 'Moet een cursus zijn die eerder in dit leertraject staat.',
          });
        seen.add(item.course_id);
      });
      if (!errors.length && existing.status === 'published')
        errors.push(...publishErrors(courseIds.map((id) => courses.get(id)!), 'items'));
      if (errors.length) return validationProblem(reply, errors);

      const program = await prisma.$transaction(async (tx) => {
        const current = new Map(existing.items.map((i) => [i.course_id, i.id]));
        const keep = new Set(courseIds);
        await tx.programItem.updateMany({ where: { program_id: existing.id }, data: { unlock_after_item_id: null } });
        await tx.programItem.deleteMany({ where: { program_id: existing.id, course_id: { notIn: [...keep] } } });
        const itemIds = new Map<string, string>();
        for (const [index, item] of items.entries()) {
          const data = { position: index + 1, is_required: item.is_required ?? true };
          const id = current.get(item.course_id);
          const row = id
            ? await tx.programItem.update({ where: { id }, data })
            : await tx.programItem.create({ data: { program_id: existing.id, course_id: item.course_id, ...data } });
          itemIds.set(item.course_id, row.id);
        }
        for (const item of items) {
          if (item.unlock_after_course_id)
            await tx.programItem.update({
              where: { id: itemIds.get(item.course_id)! },
              data: { unlock_after_item_id: itemIds.get(item.unlock_after_course_id)! },
            });
        }
        return tx.learningProgram.update({ where: { id: existing.id }, data: { updated_at: new Date() }, include: adminProgramInclude });
      });
      return toAdminProgram(program);
    },
  );
};
