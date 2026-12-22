import type { FastifyPluginAsync } from 'fastify';
import { Prisma, type AssetType, type CourseStatus, type ExperienceLevel, type LessonType } from '@prisma/client';
import type { components } from '../generated/api.js';
import { prisma } from '../db.js';
import { authenticate, requireRole } from '../lib/auth.js';
import {
  adminCourseInclude,
  adminLessonInclude,
  adminModuleInclude,
  assetInclude,
  freeCourseSlug,
  loadAdminCourse,
  placeInOrder,
  refreshCourseMinutes,
  renumberLessons,
  renumberModules,
  siblingLessonIds,
  siblingModuleIds,
  slugify,
  toAdminCourse,
  toAdminLesson,
  toAdminModule,
  toAsset,
} from '../lib/content.js';
import { enumParam, pageMeta, parsePaging, uuidParam, uuidPathParams, type PageQuery } from '../lib/listing.js';
import { problem } from '../lib/problem.js';
import { recomputeCourseProgressForAll } from '../lib/progress.js';
import { blankFields, validateBody, validationProblem, type FieldError } from '../lib/validation.js';

type S = components['schemas'];

const COURSE_STATUSES: CourseStatus[] = ['draft', 'published', 'archived'];
const LEVELS: ExperienceLevel[] = ['beginner', 'intermediate', 'expert'];
const LESSON_TYPES: LessonType[] = ['video', 'text', 'quiz', 'exercise', 'tool', 'live'];
const ASSET_TYPES: AssetType[] = ['video', 'pdf', 'image', 'spreadsheet'];

/** Na elke wijziging aan de lessen van een cursus: duur en voortgang van de cursisten bijwerken. */
async function lessonsChanged(tx: Prisma.TransactionClient, courseId: string) {
  await refreshCourseMinutes(tx, courseId);
  await recomputeCourseProgressForAll(tx, courseId);
}

const isUniqueViolation = (err: unknown) => err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';

function required(body: Record<string, unknown>, fields: string[]): FieldError[] {
  return fields.filter((f) => body[f] === undefined || body[f] === null).map((field) => ({ field, message: 'Dit veld is verplicht.' }));
}

async function unknownInvestorProfiles(ids: string[] | undefined): Promise<FieldError[]> {
  if (!ids?.length) return [];
  const found = await prisma.investorProfile.count({ where: { id: { in: [...new Set(ids)] } } });
  return found === new Set(ids).size ? [] : [{ field: 'investor_profile_ids', message: 'Onbekend beleggersprofiel.' }];
}

async function lessonCount(courseId: string) {
  return prisma.lesson.count({ where: { module: { course_id: courseId } } });
}

/** Controleert de assets van een les: bestaan ze, en is de hoofdasset van een videoles een video. */
async function lessonAssetErrors(type: LessonType, assetId: string | null | undefined, attachmentIds: string[] | undefined) {
  const errors: FieldError[] = [];
  if (assetId) {
    const asset = await prisma.asset.findUnique({ where: { id: assetId }, select: { type: true } });
    if (!asset) errors.push({ field: 'asset_id', message: 'Onbekende asset.' });
    else if (type === 'video' && asset.type !== 'video')
      errors.push({ field: 'asset_id', message: 'Een videoles heeft een asset van het type video nodig.' });
  }
  if (attachmentIds?.length) {
    const unique = new Set(attachmentIds);
    if (unique.size !== attachmentIds.length) errors.push({ field: 'attachment_asset_ids', message: 'Elke bijlage maar één keer.' });
    else if ((await prisma.asset.count({ where: { id: { in: attachmentIds } } })) !== unique.size)
      errors.push({ field: 'attachment_asset_ids', message: 'Onbekende asset.' });
  }
  return errors;
}

/**
 * Beheer van cursussen, modules, lessen en assets. Voor de rollen admin en instructor,
 * zoals de beschrijving van bearerAuth in het contract zegt.
 */
export const adminContentRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('preHandler', authenticate);
  app.addHook('preHandler', requireRole('admin', 'instructor'));
  app.addHook('preHandler', uuidPathParams);

  // ================================================================ cursussen

  app.get<{ Querystring: PageQuery & { q?: string; status?: string; level?: string } }>('/admin/courses', async (request, reply) => {
    const errors: FieldError[] = [];
    const SORTABLE = ['created_at', 'updated_at', 'title', 'slug', 'status', 'level', 'published_at'] as const;
    const p = parsePaging(request.query, SORTABLE, '-updated_at', errors);
    const status = enumParam(request.query.status, COURSE_STATUSES, 'status', errors);
    const level = enumParam(request.query.level, LEVELS, 'level', errors);
    if (errors.length) return validationProblem(reply, errors);
    const term = request.query.q?.trim();
    const where: Prisma.CourseWhereInput = {
      ...(status ? { status } : {}),
      ...(level ? { level } : {}),
      ...(term
        ? {
            OR: [
              { title: { contains: term, mode: 'insensitive' } },
              { slug: { contains: term, mode: 'insensitive' } },
              { subtitle: { contains: term, mode: 'insensitive' } },
            ],
          }
        : {}),
    };
    const orderBy: Prisma.CourseOrderByWithRelationInput =
      p.sortField === 'published_at' ? { published_at: { sort: p.sortDir, nulls: 'last' } } : { [p.sortField]: p.sortDir };
    const [total, rows] = await prisma.$transaction([
      prisma.course.count({ where }),
      prisma.course.findMany({ where, orderBy: [orderBy, { id: 'asc' }], skip: p.skip, take: p.pageSize, include: adminCourseInclude }),
    ]);
    return { data: rows.map(toAdminCourse), meta: pageMeta(p.page, p.pageSize, total) };
  });

  app.post<{ Body: S['AdminCourseInput'] }>('/admin/courses', { preHandler: validateBody('adminCreateCourse') }, async (request, reply) => {
    const b = request.body;
    const errors = [...required(b, ['title']), ...blankFields(b, ['title']), ...(await unknownInvestorProfiles(b.investor_profile_ids))];
    if (b.status === 'published')
      errors.push({ field: 'status', message: 'Een cursus zonder lessen kan niet gepubliceerd worden. Maak hem eerst als concept aan.' });
    if (errors.length) return validationProblem(reply, errors);
    try {
      const course = await prisma.$transaction(async (tx) => {
        const slug = b.slug ?? (await freeCourseSlug(tx, slugify(b.title!)));
        return tx.course.create({
          data: {
            title: b.title!.trim(),
            slug,
            subtitle: b.subtitle,
            description: b.description,
            cover_image: b.cover_image,
            level: b.level,
            status: b.status,
            is_sequential: b.is_sequential,
            investor_profiles: { create: [...new Set(b.investor_profile_ids ?? [])].map((id) => ({ investor_profile_id: id })) },
          },
          include: adminCourseInclude,
        });
      });
      return reply.code(201).send(toAdminCourse(course));
    } catch (err) {
      if (isUniqueViolation(err))
        return problem(reply, 409, 'Deze slug is al in gebruik.', { errors: [{ field: 'slug', message: 'Deze slug is al in gebruik.' }] });
      throw err;
    }
  });

  app.get<{ Params: { id: string } }>('/admin/courses/:id', async (request, reply) => {
    const course = await loadAdminCourse(request.params.id);
    if (!course) return problem(reply, 404, 'Cursus niet gevonden.');
    return toAdminCourse(course);
  });

  app.patch<{ Params: { id: string }; Body: S['AdminCourseInput'] }>(
    '/admin/courses/:id',
    { preHandler: validateBody('adminUpdateCourse') },
    async (request, reply) => {
      const b = request.body;
      const id = request.params.id;
      const existing = await prisma.course.findUnique({ where: { id } });
      if (!existing) return problem(reply, 404, 'Cursus niet gevonden.');

      const errors = [...blankFields(b, ['title']), ...(await unknownInvestorProfiles(b.investor_profile_ids))];
      if (b.title === null) errors.push({ field: 'title', message: 'Mag niet leeg zijn.' });
      if (b.slug && b.slug !== existing.slug && (await prisma.course.findUnique({ where: { slug: b.slug }, select: { id: true } })))
        errors.push({ field: 'slug', message: 'Deze slug is al in gebruik.' });
      const publishing = b.status === 'published' && existing.status !== 'published';
      if (publishing && (await lessonCount(id)) === 0)
        errors.push({ field: 'status', message: 'Een cursus zonder lessen kan niet gepubliceerd worden.' });
      if (errors.length) return validationProblem(reply, errors);

      const course = await prisma.$transaction(async (tx) => {
        if (b.investor_profile_ids) {
          await tx.courseInvestorProfile.deleteMany({ where: { course_id: id } });
          await tx.courseInvestorProfile.createMany({
            data: [...new Set(b.investor_profile_ids)].map((pid) => ({ course_id: id, investor_profile_id: pid })),
          });
        }
        return tx.course.update({
          where: { id },
          data: {
            title: b.title?.trim(),
            slug: b.slug,
            subtitle: b.subtitle,
            description: b.description,
            cover_image: b.cover_image,
            level: b.level,
            status: b.status,
            is_sequential: b.is_sequential,
            // Bij (her)publiceren wordt published_at gezet; terug naar concept laat de datum staan.
            ...(publishing ? { published_at: new Date() } : {}),
          },
          include: adminCourseInclude,
        });
      });
      return toAdminCourse(course);
    },
  );

  app.delete<{ Params: { id: string } }>('/admin/courses/:id', async (request, reply) => {
    const id = request.params.id;
    const course = await prisma.course.findUnique({ where: { id }, select: { id: true } });
    if (!course) return problem(reply, 404, 'Cursus niet gevonden.');
    const [enrollments, courseProgress, lessonProgress, programItems] = await Promise.all([
      prisma.enrollment.count({ where: { target_type: 'course', target_id: id } }),
      prisma.courseProgress.count({ where: { course_id: id } }),
      prisma.lessonProgress.count({ where: { lesson: { module: { course_id: id } } } }),
      prisma.programItem.count({ where: { course_id: id } }),
    ]);
    if (enrollments || courseProgress || lessonProgress)
      return problem(reply, 409, 'Er hangen inschrijvingen of voortgang aan deze cursus.', {
        detail: 'Archiveer de cursus in plaats van hem te verwijderen (status archived).',
      });
    if (programItems)
      return problem(reply, 409, 'Deze cursus zit in een leertraject.', { detail: 'Haal hem eerst uit het leertraject.' });
    await prisma.course.delete({ where: { id } });
    return reply.code(204).send();
  });

  app.post<{ Params: { id: string } }>('/admin/courses/:id/duplicate', async (request, reply) => {
    const source = await prisma.course.findUnique({
      where: { id: request.params.id },
      include: {
        investor_profiles: true,
        modules: { orderBy: { position: 'asc' }, include: { lessons: { orderBy: { position: 'asc' }, include: { attachments: true } } } },
      },
    });
    if (!source) return problem(reply, 404, 'Cursus niet gevonden.');
    const copy = await prisma.$transaction(async (tx) => {
      const course = await tx.course.create({
        data: {
          title: `${source.title} (kopie)`,
          slug: await freeCourseSlug(tx, `${source.slug}-kopie`.slice(0, 90)),
          subtitle: source.subtitle,
          description: source.description,
          cover_image: source.cover_image,
          level: source.level,
          estimated_minutes: source.estimated_minutes,
          is_sequential: source.is_sequential,
          status: 'draft',
          investor_profiles: { create: source.investor_profiles.map((p) => ({ investor_profile_id: p.investor_profile_id })) },
        },
      });
      for (const m of source.modules) {
        await tx.module.create({
          data: {
            course_id: course.id,
            title: m.title,
            position: m.position,
            drip_days: m.drip_days,
            lessons: {
              create: m.lessons.map((l) => ({
                title: l.title,
                type: l.type,
                position: l.position,
                duration_minutes: l.duration_minutes,
                is_preview: l.is_preview,
                body: l.body,
                asset_id: l.asset_id,
                tool_code: l.tool_code,
                attachments: { create: l.attachments.map((a) => ({ asset_id: a.asset_id, position: a.position })) },
              })),
            },
          },
        });
      }
      return tx.course.findUniqueOrThrow({ where: { id: course.id }, include: adminCourseInclude });
    });
    return reply.code(201).send(toAdminCourse(copy));
  });

  // ================================================================ modules

  app.get<{ Querystring: PageQuery & { course_id?: string } }>('/admin/modules', async (request, reply) => {
    const errors: FieldError[] = [];
    const p = parsePaging(request.query, ['position', 'title', 'created_at', 'updated_at'] as const, 'position', errors);
    const courseId = uuidParam(request.query.course_id, 'course_id', errors);
    if (errors.length) return validationProblem(reply, errors);
    const where: Prisma.ModuleWhereInput = courseId ? { course_id: courseId } : {};
    const [total, rows] = await prisma.$transaction([
      prisma.module.count({ where }),
      prisma.module.findMany({
        where,
        orderBy: [...(p.sortField === 'position' ? [{ course_id: 'asc' as const }] : []), { [p.sortField]: p.sortDir }, { id: 'asc' }],
        skip: p.skip,
        take: p.pageSize,
        include: adminModuleInclude,
      }),
    ]);
    return { data: rows.map(toAdminModule), meta: pageMeta(p.page, p.pageSize, total) };
  });

  app.post<{ Body: S['AdminModuleInput'] }>('/admin/modules', { preHandler: validateBody('adminCreateModule') }, async (request, reply) => {
    const b = request.body;
    const errors = [...required(b, ['course_id', 'title']), ...blankFields(b, ['title'])];
    if (b.course_id && !(await prisma.course.findUnique({ where: { id: b.course_id }, select: { id: true } })))
      errors.push({ field: 'course_id', message: 'Onbekende cursus.' });
    if (errors.length) return validationProblem(reply, errors);
    const module = await prisma.$transaction(async (tx) => {
      const siblings = await siblingModuleIds(tx, b.course_id!);
      const created = await tx.module.create({
        data: { course_id: b.course_id!, title: b.title!.trim(), position: siblings.length + 1, drip_days: b.drip_days ?? null },
      });
      await renumberModules(tx, b.course_id!, placeInOrder(siblings, created.id, b.position));
      return tx.module.findUniqueOrThrow({ where: { id: created.id }, include: adminModuleInclude });
    });
    return reply.code(201).send(toAdminModule(module));
  });

  app.get<{ Params: { id: string } }>('/admin/modules/:id', async (request, reply) => {
    const module = await prisma.module.findUnique({ where: { id: request.params.id }, include: adminModuleInclude });
    if (!module) return problem(reply, 404, 'Module niet gevonden.');
    return toAdminModule(module);
  });

  app.patch<{ Params: { id: string }; Body: S['AdminModuleInput'] }>(
    '/admin/modules/:id',
    { preHandler: validateBody('adminUpdateModule') },
    async (request, reply) => {
      const b = request.body;
      const existing = await prisma.module.findUnique({ where: { id: request.params.id } });
      if (!existing) return problem(reply, 404, 'Module niet gevonden.');
      const errors = blankFields(b, ['title']);
      if (b.course_id && b.course_id !== existing.course_id && !(await prisma.course.findUnique({ where: { id: b.course_id }, select: { id: true } })))
        errors.push({ field: 'course_id', message: 'Onbekende cursus.' });
      if (errors.length) return validationProblem(reply, errors);

      const module = await prisma.$transaction(async (tx) => {
        const courseId = b.course_id ?? existing.course_id;
        const moved = courseId !== existing.course_id;
        await tx.module.update({
          where: { id: existing.id },
          data: { title: b.title?.trim(), drip_days: b.drip_days, course_id: courseId },
        });
        if (moved || b.position !== undefined) {
          const siblings = await siblingModuleIds(tx, courseId, existing.id);
          // Verplaatst naar een andere cursus zonder positie: achteraan.
          await renumberModules(tx, courseId, placeInOrder(siblings, existing.id, b.position));
        }
        if (moved) {
          await renumberModules(tx, existing.course_id);
          await lessonsChanged(tx, existing.course_id);
          await lessonsChanged(tx, courseId);
        }
        return tx.module.findUniqueOrThrow({ where: { id: existing.id }, include: adminModuleInclude });
      });
      return toAdminModule(module);
    },
  );

  app.delete<{ Params: { id: string } }>('/admin/modules/:id', async (request, reply) => {
    const existing = await prisma.module.findUnique({ where: { id: request.params.id } });
    if (!existing) return problem(reply, 404, 'Module niet gevonden.');
    await prisma.$transaction(async (tx) => {
      await tx.module.delete({ where: { id: existing.id } });
      await renumberModules(tx, existing.course_id);
      await lessonsChanged(tx, existing.course_id);
    });
    return reply.code(204).send();
  });

  // ================================================================ lessen

  app.get<{ Querystring: PageQuery & { q?: string; module_id?: string; course_id?: string; type?: string } }>(
    '/admin/lessons',
    async (request, reply) => {
      const errors: FieldError[] = [];
      const p = parsePaging(request.query, ['position', 'title', 'type', 'duration_minutes', 'created_at', 'updated_at'] as const, 'position', errors);
      const moduleId = uuidParam(request.query.module_id, 'module_id', errors);
      const courseId = uuidParam(request.query.course_id, 'course_id', errors);
      const type = enumParam(request.query.type, LESSON_TYPES, 'type', errors);
      if (errors.length) return validationProblem(reply, errors);
      const term = request.query.q?.trim();
      const where: Prisma.LessonWhereInput = {
        ...(moduleId ? { module_id: moduleId } : {}),
        ...(courseId ? { module: { course_id: courseId } } : {}),
        ...(type ? { type } : {}),
        ...(term ? { title: { contains: term, mode: 'insensitive' } } : {}),
      };
      // Op positie: in de volgorde van de cursus (module na module).
      const orderBy: Prisma.LessonOrderByWithRelationInput[] =
        p.sortField === 'position'
          ? [{ module: { course_id: 'asc' } }, { module: { position: p.sortDir } }, { position: p.sortDir }]
          : [{ [p.sortField]: p.sortDir }];
      const [total, rows] = await prisma.$transaction([
        prisma.lesson.count({ where }),
        prisma.lesson.findMany({ where, orderBy: [...orderBy, { id: 'asc' }], skip: p.skip, take: p.pageSize, include: adminLessonInclude }),
      ]);
      return { data: rows.map(toAdminLesson), meta: pageMeta(p.page, p.pageSize, total) };
    },
  );

  app.post<{ Body: S['AdminLessonInput'] }>('/admin/lessons', { preHandler: validateBody('adminCreateLesson') }, async (request, reply) => {
    const b = request.body;
    const errors = [...required(b, ['module_id', 'title', 'type']), ...blankFields(b, ['title'])];
    const parent = b.module_id ? await prisma.module.findUnique({ where: { id: b.module_id }, select: { id: true, course_id: true } }) : null;
    if (b.module_id && !parent) errors.push({ field: 'module_id', message: 'Onbekende module.' });
    if (b.type) errors.push(...(await lessonAssetErrors(b.type, b.asset_id, b.attachment_asset_ids)));
    if (errors.length) return validationProblem(reply, errors);

    const lesson = await prisma.$transaction(async (tx) => {
      const siblings = await siblingLessonIds(tx, parent!.id);
      const created = await tx.lesson.create({
        data: {
          module_id: parent!.id,
          title: b.title!.trim(),
          type: b.type!,
          position: siblings.length + 1,
          duration_minutes: b.duration_minutes,
          is_preview: b.is_preview,
          body: b.body,
          asset_id: b.asset_id,
          tool_code: b.tool_code,
          attachments: { create: (b.attachment_asset_ids ?? []).map((asset_id, i) => ({ asset_id, position: i + 1 })) },
        },
      });
      await renumberLessons(tx, parent!.id, placeInOrder(siblings, created.id, b.position));
      await lessonsChanged(tx, parent!.course_id);
      return tx.lesson.findUniqueOrThrow({ where: { id: created.id }, include: adminLessonInclude });
    });
    return reply.code(201).send(toAdminLesson(lesson));
  });

  app.get<{ Params: { id: string } }>('/admin/lessons/:id', async (request, reply) => {
    const lesson = await prisma.lesson.findUnique({ where: { id: request.params.id }, include: adminLessonInclude });
    if (!lesson) return problem(reply, 404, 'Les niet gevonden.');
    return toAdminLesson(lesson);
  });

  app.patch<{ Params: { id: string }; Body: S['AdminLessonInput'] }>(
    '/admin/lessons/:id',
    { preHandler: validateBody('adminUpdateLesson') },
    async (request, reply) => {
      const b = request.body;
      const existing = await prisma.lesson.findUnique({ where: { id: request.params.id }, include: { module: true } });
      if (!existing) return problem(reply, 404, 'Les niet gevonden.');
      const errors = blankFields(b, ['title']);
      const target =
        b.module_id && b.module_id !== existing.module_id
          ? await prisma.module.findUnique({ where: { id: b.module_id } })
          : existing.module;
      if (!target) errors.push({ field: 'module_id', message: 'Onbekende module.' });
      errors.push(
        ...(await lessonAssetErrors(
          b.type ?? existing.type,
          b.asset_id === undefined ? existing.asset_id : b.asset_id,
          b.attachment_asset_ids,
        )),
      );
      if (errors.length) return validationProblem(reply, errors);

      const lesson = await prisma.$transaction(async (tx) => {
        const moved = target!.id !== existing.module_id;
        if (b.attachment_asset_ids) {
          await tx.lessonAttachment.deleteMany({ where: { lesson_id: existing.id } });
          await tx.lessonAttachment.createMany({
            data: b.attachment_asset_ids.map((asset_id, i) => ({ lesson_id: existing.id, asset_id, position: i + 1 })),
          });
        }
        await tx.lesson.update({
          where: { id: existing.id },
          data: {
            module_id: target!.id,
            title: b.title?.trim(),
            type: b.type,
            duration_minutes: b.duration_minutes,
            is_preview: b.is_preview,
            body: b.body,
            asset_id: b.asset_id,
            tool_code: b.tool_code,
          },
        });
        if (moved || b.position !== undefined) {
          const siblings = await siblingLessonIds(tx, target!.id, existing.id);
          await renumberLessons(tx, target!.id, placeInOrder(siblings, existing.id, b.position));
        }
        if (moved) await renumberLessons(tx, existing.module_id);
        if (moved || b.duration_minutes !== undefined) {
          await lessonsChanged(tx, target!.course_id);
          if (target!.course_id !== existing.module.course_id) await lessonsChanged(tx, existing.module.course_id);
        }
        return tx.lesson.findUniqueOrThrow({ where: { id: existing.id }, include: adminLessonInclude });
      });
      return toAdminLesson(lesson);
    },
  );

  app.delete<{ Params: { id: string } }>('/admin/lessons/:id', async (request, reply) => {
    const existing = await prisma.lesson.findUnique({ where: { id: request.params.id }, include: { module: true } });
    if (!existing) return problem(reply, 404, 'Les niet gevonden.');
    await prisma.$transaction(async (tx) => {
      await tx.lesson.delete({ where: { id: existing.id } });
      await renumberLessons(tx, existing.module_id);
      await lessonsChanged(tx, existing.module.course_id);
    });
    return reply.code(204).send();
  });

  // ================================================================ assets

  app.get<{ Querystring: PageQuery & { q?: string; type?: string } }>('/admin/assets', async (request, reply) => {
    const errors: FieldError[] = [];
    const p = parsePaging(request.query, ['created_at', 'updated_at', 'name', 'type'] as const, '-created_at', errors);
    const type = enumParam(request.query.type, ASSET_TYPES, 'type', errors);
    if (errors.length) return validationProblem(reply, errors);
    const term = request.query.q?.trim();
    const where: Prisma.AssetWhereInput = {
      ...(type ? { type } : {}),
      ...(term ? { name: { contains: term, mode: 'insensitive' } } : {}),
    };
    const [total, rows] = await prisma.$transaction([
      prisma.asset.count({ where }),
      prisma.asset.findMany({ where, orderBy: [{ [p.sortField]: p.sortDir }, { id: 'asc' }], skip: p.skip, take: p.pageSize, include: assetInclude }),
    ]);
    return { data: rows.map(toAsset), meta: pageMeta(p.page, p.pageSize, total) };
  });

  app.post<{ Body: S['AssetInput'] }>('/admin/assets', { preHandler: validateBody('adminCreateAsset') }, async (request, reply) => {
    const b = request.body;
    const errors = [...required(b, ['name', 'type']), ...blankFields(b, ['name'])];
    if (errors.length) return validationProblem(reply, errors);
    const asset = await prisma.asset.create({
      data: {
        name: b.name!.trim(),
        type: b.type!,
        storage_url: b.storage_url,
        provider: b.provider,
        provider_id: b.provider_id,
        duration_seconds: b.duration_seconds,
        transcript: b.transcript,
      },
      include: assetInclude,
    });
    return reply.code(201).send(toAsset(asset));
  });

  app.get<{ Params: { id: string } }>('/admin/assets/:id', async (request, reply) => {
    const asset = await prisma.asset.findUnique({ where: { id: request.params.id }, include: assetInclude });
    if (!asset) return problem(reply, 404, 'Asset niet gevonden.');
    return toAsset(asset);
  });

  app.patch<{ Params: { id: string }; Body: S['AssetInput'] }>(
    '/admin/assets/:id',
    { preHandler: validateBody('adminUpdateAsset') },
    async (request, reply) => {
      const b = request.body;
      const existing = await prisma.asset.findUnique({ where: { id: request.params.id }, select: { id: true } });
      if (!existing) return problem(reply, 404, 'Asset niet gevonden.');
      const errors = blankFields(b, ['name']);
      if (errors.length) return validationProblem(reply, errors);
      const asset = await prisma.asset.update({
        where: { id: existing.id },
        data: {
          name: b.name?.trim(),
          type: b.type,
          storage_url: b.storage_url,
          provider: b.provider,
          provider_id: b.provider_id,
          duration_seconds: b.duration_seconds,
          transcript: b.transcript,
        },
        include: assetInclude,
      });
      return toAsset(asset);
    },
  );

  app.delete<{ Params: { id: string } }>('/admin/assets/:id', async (request, reply) => {
    const asset = await prisma.asset.findUnique({ where: { id: request.params.id }, include: assetInclude });
    if (!asset) return problem(reply, 404, 'Asset niet gevonden.');
    if (asset._count.lessons || asset._count.attachments)
      return problem(reply, 409, 'Deze asset wordt nog gebruikt in een les.', { detail: 'Haal hem eerst uit de lessen.' });
    await prisma.asset.delete({ where: { id: asset.id } });
    // Een video die via de backend geüpload is, ook bij de provider opruimen (best effort).
    if (asset.processing_status && app.video && asset.provider === app.video.name && asset.provider_id) {
      await app.video.deleteVideo(asset.provider_id).catch((err) => request.log.warn({ err }, 'video niet verwijderd bij de provider'));
    }
    return reply.code(204).send();
  });
};
