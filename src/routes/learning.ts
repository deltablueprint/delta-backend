import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import type { Prisma, ExperienceLevel } from '@prisma/client';
import type { components } from '../generated/api.js';
import { prisma } from '../db.js';
import { authenticate } from '../lib/auth.js';
import { Access, optionalAuthenticate } from '../lib/access.js';
import { videoPlayback } from '../lib/video/playback.js';
import { enumParam, uuidParam, uuidPathParams } from '../lib/listing.js';
import { problem } from '../lib/problem.js';
import { validateBody, validationProblem, type FieldError } from '../lib/validation.js';
import { sequentialLessonLocks } from '../lib/sequence.js';
import { quizBlocksCompletion } from '../lib/quiz.js';
import { recomputeCourseProgress, toCourseProgress, toLessonProgress, UserProgress } from '../lib/progress.js';

type S = components['schemas'];

const LEVELS: ExperienceLevel[] = ['beginner', 'intermediate', 'expert'];

export const outlineInclude = {
  modules: {
    orderBy: { position: 'asc' },
    include: {
      lessons: {
        orderBy: { position: 'asc' },
        select: { id: true, title: true, type: true, position: true, duration_minutes: true, is_preview: true },
      },
    },
  },
} satisfies Prisma.CourseInclude;

export type OutlineCourse = Prisma.CourseGetPayload<{ include: typeof outlineInclude }>;

/** Mag deze gebruiker de cursus in de catalogus zien? Gepubliceerd, of gearchiveerd met toegang. */
export function visible(course: { id: string; status: string }, access: Access) {
  if (course.status === 'published') return true;
  if (course.status === 'archived') return access.hasCourse(course.id);
  return access.staff; // concept: enkel als voorbeeld voor admin en instructor
}

/**
 * Lessen die dicht zijn door de lesvolgorde van een sequentiële cursus. Leeg bij een vrije cursus,
 * voor staff, en zonder toegang (dan is alles behalve de inkijklessen sowieso dicht).
 */
export function sequenceLocks(c: OutlineCourse, access: Access, progress: UserProgress): Set<string> {
  if (!c.is_sequential || access.staff || !access.hasCourse(c.id)) return new Set();
  return sequentialLessonLocks(
    c.modules.flatMap((m) => m.lessons),
    (id) => progress.lessonCompleted(id),
    (id) => progress.lessonStarted(id),
  );
}

export function toCourseSummary(c: OutlineCourse, access: Access, progress: UserProgress): S['CourseSummary'] {
  return {
    id: c.id,
    slug: c.slug,
    title: c.title,
    subtitle: c.subtitle,
    cover_image: c.cover_image,
    level: c.level,
    estimated_minutes: c.estimated_minutes,
    lesson_count: c.modules.reduce((n, m) => n + m.lessons.length, 0),
    access: access.info(c.id),
    percent_complete: progress.percent(c.id),
  };
}

function toCourseDetail(c: OutlineCourse, access: Access, progress: UserProgress): S['CourseDetail'] {
  const sequence = sequenceLocks(c, access, progress);
  return {
    ...toCourseSummary(c, access, progress),
    description: c.description ?? '',
    is_sequential: c.is_sequential,
    last_lesson_id: progress.lastLessonId(c.id),
    modules: c.modules.map((m) => ({
      id: m.id,
      title: m.title,
      position: m.position,
      available_at: access.moduleAvailableAt(c.id, m.drip_days)?.toISOString() ?? null,
      lessons: m.lessons.map((l) => ({
        id: l.id,
        title: l.title,
        type: l.type,
        position: l.position,
        duration_minutes: l.duration_minutes,
        is_preview: l.is_preview,
        locked: access.lessonLocked(c.id, l, m.drip_days) || sequence.has(l.id),
        completed: progress.lessonCompleted(l.id),
      })),
    })),
  };
}

/**
 * Zoekt een les die de gebruiker mag openen. Antwoordt zelf met 404 of 403 en geeft
 * dan null terug.
 */
export async function openLesson(request: FastifyRequest<{ Params: { lesson_id: string } }>, reply: FastifyReply) {
  const lesson = await prisma.lesson.findUnique({
    where: { id: request.params.lesson_id },
    include: {
      asset: true,
      attachments: { orderBy: { position: 'asc' }, include: { asset: true } },
      module: { include: { course: { include: outlineInclude } } },
      quiz: { select: { id: true, _count: { select: { questions: true } } } },
    },
  });
  const access = await Access.forRequest(request);
  const course = lesson?.module.course;
  if (!lesson || !course || !visible(course, access)) {
    problem(reply, 404, 'Les niet gevonden.');
    return null;
  }
  if (access.lessonLocked(course.id, lesson, lesson.module.drip_days)) {
    const availableAt = access.hasCourse(course.id) ? access.moduleAvailableAt(course.id, lesson.module.drip_days) : null;
    problem(reply, 403, 'Geen toegang tot deze les.', {
      detail: !access.hasCourse(course.id)
        ? 'Deze les zit niet in je abonnement of inschrijving.'
        : access.courseLockedByProgram(course.id)
          ? 'Deze cursus opent pas als je de vorige cursussen in je leertraject afgewerkt hebt.'
          : `Deze module wordt beschikbaar op ${availableAt!.toISOString()}.`,
    });
    return null;
  }
  if (course.is_sequential && !access.staff && !lesson.is_preview) {
    const progress = await UserProgress.load(request.currentUser?.id ?? null, [course.id]);
    if (sequenceLocks(course, access, progress).has(lesson.id)) {
      problem(reply, 403, 'Geen toegang tot deze les.', { detail: 'Werk eerst de vorige lessen van deze cursus af.' });
      return null;
    }
  }
  return { lesson, course, access };
}

/** Catalogus (met en zonder login) en het openen van lessen. */
export const learningRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('preHandler', uuidPathParams);

  app.get<{ Querystring: { q?: string; level?: string; investor_profile_id?: string } }>(
    '/catalog/courses',
    { preHandler: optionalAuthenticate },
    async (request, reply) => {
      const errors: FieldError[] = [];
      const level = enumParam(request.query.level, LEVELS, 'level', errors);
      const profileId = uuidParam(request.query.investor_profile_id, 'investor_profile_id', errors);
      if (errors.length) return validationProblem(reply, errors);
      const term = request.query.q?.trim();
      const courses = await prisma.course.findMany({
        where: {
          status: 'published',
          ...(level ? { level } : {}),
          ...(profileId ? { investor_profiles: { some: { investor_profile_id: profileId } } } : {}),
          ...(term
            ? {
                OR: [
                  { title: { contains: term, mode: 'insensitive' } },
                  { subtitle: { contains: term, mode: 'insensitive' } },
                  { description: { contains: term, mode: 'insensitive' } },
                ],
              }
            : {}),
        },
        orderBy: [{ published_at: 'asc' }, { title: 'asc' }],
        include: outlineInclude,
      });
      const [access, progress] = await Promise.all([
        Access.forRequest(request),
        UserProgress.load(request.currentUser?.id ?? null, courses.map((c) => c.id)),
      ]);
      return { data: courses.map((c) => toCourseSummary(c, access, progress)) };
    },
  );

  app.get<{ Params: { slug: string } }>('/catalog/courses/:slug', { preHandler: optionalAuthenticate }, async (request, reply) => {
    const course = await prisma.course.findUnique({ where: { slug: request.params.slug }, include: outlineInclude });
    const access = await Access.forRequest(request);
    if (!course || !visible(course, access)) return problem(reply, 404, 'Cursus niet gevonden.');
    const progress = await UserProgress.load(request.currentUser?.id ?? null, [course.id]);
    return toCourseDetail(course, access, progress);
  });

  app.get<{ Params: { lesson_id: string } }>('/lessons/:lesson_id', { preHandler: authenticate }, async (request, reply) => {
    const found = await openLesson(request, reply);
    if (!found) return reply;
    const { lesson, course } = found;

    const order = course.modules.flatMap((m) => m.lessons.map((l) => l.id));
    const i = order.indexOf(lesson.id);
    // Pas hier, na de toegangscontrole van openLesson, wordt een ondertekende afspeel-URL gemaakt.
    const playback = lesson.type === 'video' && lesson.asset ? videoPlayback(lesson.asset, app.video) : null;
    const video = playback
      ? {
          playback_url: playback.url,
          playback_type: playback.type,
          expires_at: playback.expires_at?.toISOString() ?? null,
          duration_seconds: lesson.asset!.duration_seconds ?? lesson.duration_minutes * 60,
          transcript: lesson.asset!.transcript,
        }
      : null;
    const progress = await prisma.lessonProgress.findUnique({
      where: { user_id_lesson_id: { user_id: request.currentUser.id, lesson_id: lesson.id } },
    });

    const result: S['Lesson'] = {
      id: lesson.id,
      course_id: course.id,
      course_slug: course.slug,
      module_id: lesson.module_id,
      title: lesson.title,
      type: lesson.type,
      duration_minutes: lesson.duration_minutes,
      is_preview: lesson.is_preview,
      body: lesson.body,
      video,
      attachments: lesson.attachments
        .filter((a) => a.asset.storage_url)
        .map((a) => ({ name: a.asset.name, url: a.asset.storage_url!, type: a.asset.type })),
      tool_code: (lesson.tool_code as S['ToolCode'] | null) ?? null,
      quiz_id: lesson.type === 'quiz' ? (lesson.quiz?.id ?? null) : null,
      prev_lesson_id: i > 0 ? order[i - 1]! : null,
      next_lesson_id: i >= 0 && i < order.length - 1 ? order[i + 1]! : null,
      progress: progress ? toLessonProgress(progress) : null,
    };
    return result;
  });

  /**
   * Voortgang van een les. Zonder `status` (periodiek tijdens een video) wordt enkel de positie
   * bijgewerkt en blijft een voltooide les voltooid. `status: completed` markeert als voltooid;
   * `status: started` op een voltooide les zet het vinkje weer af. percent_watched onthoudt het
   * hoogste percentage. Daarna wordt de cursusvoortgang meteen herberekend.
   */
  app.put<{ Params: { lesson_id: string }; Body: S['LessonProgressUpdate'] }>(
    '/lessons/:lesson_id/progress',
    { preHandler: [authenticate, validateBody('updateLessonProgress')] },
    async (request, reply) => {
      const found = await openLesson(request, reply);
      if (!found) return reply;
      const { lesson, course, access } = found;
      const userId = request.currentUser.id;
      const b = request.body;
      if (b.status === 'completed' && !access.staff && (await quizBlocksCompletion(lesson, userId)))
        return problem(reply, 409, 'Slaag eerst voor de quiz.', {
          detail: 'Een quizles wordt voltooid door de quiz te halen (POST /lessons/{id}/quiz/attempts).',
        });

      const result = await prisma.$transaction(async (tx) => {
        const key = { user_id_lesson_id: { user_id: userId, lesson_id: lesson.id } };
        const existing = await tx.lessonProgress.findUnique({ where: key });
        const status = b.status ?? existing?.status ?? 'started';
        const data = {
          status,
          completed_at: status === 'completed' ? (existing?.completed_at ?? new Date()) : null,
          percent_watched: Math.max(existing?.percent_watched ?? 0, b.percent_watched ?? 0),
          last_position_seconds: b.last_position_seconds ?? existing?.last_position_seconds ?? 0,
        };
        const lp = await tx.lessonProgress.upsert({
          where: key,
          create: { user_id: userId, lesson_id: lesson.id, ...data },
          update: data,
        });
        const cp = await recomputeCourseProgress(tx, userId, course.id, lesson.id);
        return { lesson: toLessonProgress(lp), course: toCourseProgress(cp) };
      });
      return result;
    },
  );
};
