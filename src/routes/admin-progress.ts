import type { FastifyPluginAsync } from 'fastify';
import type { LessonProgressStatus, Prisma } from '@prisma/client';
import type { components } from '../generated/api.js';
import { prisma } from '../db.js';
import { authenticate, requireRole } from '../lib/auth.js';
import { enumParam, pageMeta, parsePaging, uuidParam, type PageQuery } from '../lib/listing.js';
import { toCourseProgress, toLessonProgress } from '../lib/progress.js';
import { validationProblem, type FieldError } from '../lib/validation.js';

type S = components['schemas'];

const userName = (u: { first_name: string; last_name: string }) => `${u.first_name} ${u.last_name}`;

/** Voortgang van cursisten, alleen lezen. Ook voor support, die cursisten helpt. */
export const adminProgressRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('preHandler', authenticate);
  app.addHook('preHandler', requireRole('admin', 'instructor', 'support'));

  app.get<{ Querystring: PageQuery & { user_id?: string; course_id?: string; completed?: string } }>(
    '/admin/course-progress',
    async (request, reply) => {
      const q = request.query;
      const errors: FieldError[] = [];
      const p = parsePaging(q, ['updated_at', 'created_at', 'percent_complete', 'completed_at'] as const, '-updated_at', errors);
      const userId = uuidParam(q.user_id, 'user_id', errors);
      const courseId = uuidParam(q.course_id, 'course_id', errors);
      const completed = enumParam(q.completed, ['true', 'false'] as const, 'completed', errors);
      if (errors.length) return validationProblem(reply, errors);
      const where: Prisma.CourseProgressWhereInput = {
        ...(userId ? { user_id: userId } : {}),
        ...(courseId ? { course_id: courseId } : {}),
        ...(completed === 'true' ? { completed_at: { not: null } } : completed === 'false' ? { completed_at: null } : {}),
      };
      const orderBy: Prisma.CourseProgressOrderByWithRelationInput =
        p.sortField === 'completed_at' ? { completed_at: { sort: p.sortDir, nulls: 'last' } } : { [p.sortField]: p.sortDir };
      const [total, rows] = await prisma.$transaction([
        prisma.courseProgress.count({ where }),
        prisma.courseProgress.findMany({
          where,
          orderBy: [orderBy, { id: 'asc' }],
          skip: p.skip,
          take: p.pageSize,
          include: { user: { select: { first_name: true, last_name: true } }, course: { select: { title: true } } },
        }),
      ]);
      const data: S['AdminCourseProgress'][] = rows.map((r) => ({
        ...toCourseProgress(r),
        id: r.id,
        user_id: r.user_id,
        user_name: userName(r.user),
        course_title: r.course.title,
        updated_at: r.updated_at.toISOString(),
      }));
      return { data, meta: pageMeta(p.page, p.pageSize, total) };
    },
  );

  app.get<{ Querystring: PageQuery & { user_id?: string; lesson_id?: string; status?: string } }>(
    '/admin/lesson-progress',
    async (request, reply) => {
      const q = request.query;
      const errors: FieldError[] = [];
      const p = parsePaging(q, ['updated_at', 'created_at', 'completed_at', 'percent_watched'] as const, '-updated_at', errors);
      const userId = uuidParam(q.user_id, 'user_id', errors);
      const lessonId = uuidParam(q.lesson_id, 'lesson_id', errors);
      const status = enumParam(q.status, ['started', 'completed'] as LessonProgressStatus[], 'status', errors);
      if (errors.length) return validationProblem(reply, errors);
      const where: Prisma.LessonProgressWhereInput = {
        ...(userId ? { user_id: userId } : {}),
        ...(lessonId ? { lesson_id: lessonId } : {}),
        ...(status ? { status } : {}),
      };
      const orderBy: Prisma.LessonProgressOrderByWithRelationInput =
        p.sortField === 'completed_at' ? { completed_at: { sort: p.sortDir, nulls: 'last' } } : { [p.sortField]: p.sortDir };
      const [total, rows] = await prisma.$transaction([
        prisma.lessonProgress.count({ where }),
        prisma.lessonProgress.findMany({
          where,
          orderBy: [orderBy, { id: 'asc' }],
          skip: p.skip,
          take: p.pageSize,
          include: {
            user: { select: { first_name: true, last_name: true } },
            lesson: { select: { title: true, module: { select: { course_id: true } } } },
          },
        }),
      ]);
      const data: S['AdminLessonProgress'][] = rows.map((r) => ({
        ...toLessonProgress(r),
        id: r.id,
        user_id: r.user_id,
        user_name: userName(r.user),
        lesson_title: r.lesson.title,
        course_id: r.lesson.module.course_id,
        updated_at: r.updated_at.toISOString(),
      }));
      return { data, meta: pageMeta(p.page, p.pageSize, total) };
    },
  );
};
