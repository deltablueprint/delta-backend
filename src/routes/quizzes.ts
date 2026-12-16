import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import type { Prisma } from '@prisma/client';
import type { components } from '../generated/api.js';
import { prisma } from '../db.js';
import { authenticate, requireRole } from '../lib/auth.js';
import { enumParam, pageMeta, parsePaging, uuidParam, uuidPathParams, type PageQuery } from '../lib/listing.js';
import { problem } from '../lib/problem.js';
import { recomputeCourseProgress, toCourseProgress } from '../lib/progress.js';
import {
  answerErrors,
  attemptsLeft,
  grade,
  questionErrors,
  quizInclude,
  toAdminQuiz,
  toQuizAttempt,
  toQuizQuestion,
} from '../lib/quiz.js';
import { validateBody, validationProblem, type FieldError } from '../lib/validation.js';
import { openLesson } from './learning.js';

type S = components['schemas'];
type LessonParams = { Params: { lesson_id: string } };

/**
 * De quiz van een les die de cursist mag openen. Antwoordt zelf met 403 of 404 en geeft dan null.
 * Een les zonder quiz, zonder vragen of die geen quizles (meer) is, heeft voor de cursist geen quiz.
 */
async function openQuiz(request: FastifyRequest<LessonParams>, reply: FastifyReply) {
  const found = await openLesson(request, reply);
  if (!found) return null;
  const quiz =
    found.lesson.type === 'quiz'
      ? await prisma.quiz.findUnique({ where: { lesson_id: found.lesson.id }, include: quizInclude })
      : null;
  if (!quiz || quiz.questions.length === 0) {
    problem(reply, 404, 'Deze les heeft geen quiz.');
    return null;
  }
  return { ...found, quiz };
}

/** Quizzen invullen, voor de cursist. Zelfde toegangsregels als de les zelf. */
export const quizRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('preHandler', uuidPathParams);
  app.addHook('preHandler', authenticate);

  app.get<LessonParams>('/lessons/:lesson_id/quiz', async (request, reply) => {
    const found = await openQuiz(request, reply);
    if (!found) return reply;
    const { quiz } = found;
    const attempts = await prisma.quizAttempt.findMany({
      where: { quiz_id: quiz.id, user_id: request.currentUser.id },
      select: { score_percent: true, passed: true },
    });
    const result: S['Quiz'] = {
      id: quiz.id,
      lesson_id: quiz.lesson_id,
      pass_percent: quiz.pass_percent,
      max_attempts: quiz.max_attempts,
      questions: quiz.questions.map(toQuizQuestion),
      attempts_used: attempts.length,
      attempts_left: attemptsLeft(quiz, attempts.length),
      best_score: attempts.length ? Math.max(...attempts.map((a) => a.score_percent)) : null,
      passed: attempts.some((a) => a.passed),
    };
    return result;
  });

  app.get<LessonParams>('/lessons/:lesson_id/quiz/attempts', async (request, reply) => {
    const found = await openQuiz(request, reply);
    if (!found) return reply;
    const attempts = await prisma.quizAttempt.findMany({
      where: { quiz_id: found.quiz.id, user_id: request.currentUser.id },
      orderBy: [{ created_at: 'desc' }, { id: 'asc' }],
    });
    return { data: attempts.map((a) => toQuizAttempt(a, found.quiz, found.lesson.id)) };
  });

  /**
   * Nakijken. Een geslaagde poging voltooit de les; daarna volgen de cursusvoortgang, de volgorde
   * en eventueel een certificaat vanzelf (recomputeCourseProgress).
   */
  app.post<LessonParams & { Body: S['QuizAttemptInput'] }>(
    '/lessons/:lesson_id/quiz/attempts',
    { preHandler: validateBody('submitQuizAttempt') },
    async (request, reply) => {
      const found = await openQuiz(request, reply);
      if (!found) return reply;
      const { quiz, lesson, course } = found;
      const userId = request.currentUser.id;
      const errors = answerErrors(quiz.questions, request.body.answers);
      if (errors.length) return validationProblem(reply, errors);
      const graded = grade(quiz.questions, request.body.answers, quiz.pass_percent);

      const result = await prisma.$transaction(async (tx) => {
        // Twee gelijktijdige pogingen mogen samen niet boven max_attempts uitkomen.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`quiz:${quiz.id}:${userId}`}))`;
        const used = await tx.quizAttempt.count({ where: { quiz_id: quiz.id, user_id: userId } });
        if (attemptsLeft(quiz, used) === 0) return null;
        const attempt = await tx.quizAttempt.create({
          data: { quiz_id: quiz.id, user_id: userId, ...graded, answers: graded.answers as Prisma.InputJsonValue },
        });
        const key = { user_id_lesson_id: { user_id: userId, lesson_id: lesson.id } };
        if (graded.passed) {
          const existing = await tx.lessonProgress.findUnique({ where: key });
          const completed = { status: 'completed' as const, completed_at: existing?.completed_at ?? new Date() };
          await tx.lessonProgress.upsert({ where: key, create: { ...key.user_id_lesson_id, ...completed }, update: completed });
        } else {
          await tx.lessonProgress.upsert({ where: key, create: key.user_id_lesson_id, update: {} });
        }
        const cp = await recomputeCourseProgress(tx, userId, course.id, lesson.id);
        return { attempt, used: used + 1, cp };
      });
      if (!result) return problem(reply, 409, 'Geen pogingen meer over.', { detail: `Deze quiz heeft maximaal ${quiz.max_attempts} pogingen.` });

      const body: S['QuizAttempt'] = {
        ...toQuizAttempt(result.attempt, quiz, lesson.id),
        attempts_left: attemptsLeft(quiz, result.used),
        course: toCourseProgress(result.cp),
      };
      return reply.code(201).send(body);
    },
  );
};

const userName = (u: { first_name: string; last_name: string }) => `${u.first_name} ${u.last_name}`;

/** Quizzen opstellen (admin en instructor) en pogingen bekijken (ook support). */
export const adminQuizRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('preHandler', uuidPathParams);
  app.addHook('preHandler', authenticate);
  const content = { preHandler: requireRole('admin', 'instructor') };

  async function adminQuiz(lessonId: string) {
    const quiz = await prisma.quiz.findUnique({ where: { lesson_id: lessonId }, include: quizInclude });
    if (!quiz) return null;
    return toAdminQuiz(quiz, await prisma.quizAttempt.count({ where: { quiz_id: quiz.id } }));
  }

  app.get<{ Params: { id: string } }>('/admin/lessons/:id/quiz', content, async (request, reply) => {
    const quiz = await adminQuiz(request.params.id);
    return quiz ?? problem(reply, 404, 'Deze les heeft geen quiz.');
  });

  app.put<{ Params: { id: string }; Body: S['AdminQuizInput'] }>(
    '/admin/lessons/:id/quiz',
    { preHandler: [requireRole('admin', 'instructor'), validateBody('adminReplaceQuiz')] },
    async (request, reply) => {
      const lesson = await prisma.lesson.findUnique({ where: { id: request.params.id }, include: { quiz: { include: quizInclude } } });
      if (!lesson) return problem(reply, 404, 'Les niet gevonden.');
      const b = request.body;
      const errors: FieldError[] = [];
      if (lesson.type !== 'quiz') errors.push({ field: 'lesson', message: 'Enkel een les van het type quiz kan een quiz hebben.' });
      errors.push(...questionErrors(b.questions));
      const existingIds = new Set(lesson.quiz?.questions.map((q) => q.id) ?? []);
      b.questions.forEach((q, i) => {
        if (q.id && !existingIds.has(q.id)) errors.push({ field: `questions.${i}.id`, message: 'Deze vraag hoort niet bij deze quiz.' });
      });
      if (errors.length) return validationProblem(reply, errors);

      await prisma.$transaction(async (tx) => {
        const settings = {
          ...(b.pass_percent !== undefined ? { pass_percent: b.pass_percent } : {}),
          ...(b.max_attempts !== undefined ? { max_attempts: b.max_attempts } : {}),
          ...(b.show_answers !== undefined ? { show_answers: b.show_answers } : {}),
        };
        const quiz = await tx.quiz.upsert({
          where: { lesson_id: lesson.id },
          create: { lesson_id: lesson.id, ...settings },
          update: { ...settings, updated_at: new Date() },
        });
        const keep = b.questions.map((q) => q.id).filter((id): id is string => !!id);
        await tx.question.deleteMany({ where: { quiz_id: quiz.id, id: { notIn: keep } } });
        for (const [i, q] of b.questions.entries()) {
          const data = {
            position: i + 1,
            type: q.type ?? 'single_choice',
            body: q.body.trim(),
            options: q.options.map((o) => o.trim()),
            correct_options: [...q.correct_options].sort((x, y) => x - y),
            explanation: q.explanation?.trim() || null,
          };
          if (q.id) await tx.question.update({ where: { id: q.id }, data });
          else await tx.question.create({ data: { quiz_id: quiz.id, ...data } });
        }
      });
      return adminQuiz(lesson.id);
    },
  );

  app.delete<{ Params: { id: string } }>('/admin/lessons/:id/quiz', content, async (request, reply) => {
    const { count } = await prisma.quiz.deleteMany({ where: { lesson_id: request.params.id } });
    if (!count) return problem(reply, 404, 'Deze les heeft geen quiz.');
    return reply.code(204).send();
  });

  app.get<{ Querystring: PageQuery & { user_id?: string; lesson_id?: string; course_id?: string; passed?: string } }>(
    '/admin/quiz-attempts',
    { preHandler: requireRole('admin', 'instructor', 'support') },
    async (request, reply) => {
      const q = request.query;
      const errors: FieldError[] = [];
      const p = parsePaging(q, ['created_at', 'score_percent'] as const, '-created_at', errors);
      const userId = uuidParam(q.user_id, 'user_id', errors);
      const lessonId = uuidParam(q.lesson_id, 'lesson_id', errors);
      const courseId = uuidParam(q.course_id, 'course_id', errors);
      const passed = enumParam(q.passed, ['true', 'false'] as const, 'passed', errors);
      if (errors.length) return validationProblem(reply, errors);
      const where: Prisma.QuizAttemptWhereInput = {
        ...(userId ? { user_id: userId } : {}),
        ...(lessonId || courseId
          ? { quiz: { lesson: { ...(lessonId ? { id: lessonId } : {}), ...(courseId ? { module: { course_id: courseId } } : {}) } } }
          : {}),
        ...(passed ? { passed: passed === 'true' } : {}),
      };
      const [total, rows] = await prisma.$transaction([
        prisma.quizAttempt.count({ where }),
        prisma.quizAttempt.findMany({
          where,
          orderBy: [{ [p.sortField]: p.sortDir }, { id: 'asc' }],
          skip: p.skip,
          take: p.pageSize,
          include: {
            user: { select: { first_name: true, last_name: true } },
            quiz: {
              select: {
                lesson: { select: { id: true, title: true, module: { select: { course: { select: { id: true, title: true } } } } } },
              },
            },
          },
        }),
      ]);
      const data: S['AdminQuizAttempt'][] = rows.map((r) => ({
        id: r.id,
        user_id: r.user_id,
        user_name: userName(r.user),
        lesson_id: r.quiz.lesson.id,
        lesson_title: r.quiz.lesson.title,
        course_id: r.quiz.lesson.module.course.id,
        course_title: r.quiz.lesson.module.course.title,
        score_percent: r.score_percent,
        passed: r.passed,
        correct_count: r.correct_count,
        question_count: r.question_count,
        submitted_at: r.created_at.toISOString(),
      }));
      return { data, meta: pageMeta(p.page, p.pageSize, total) };
    },
  );

  app.delete<{ Params: { id: string } }>(
    '/admin/quiz-attempts/:id',
    { preHandler: requireRole('admin', 'support') },
    async (request, reply) => {
      const { count } = await prisma.quizAttempt.deleteMany({ where: { id: request.params.id } });
      if (!count) return problem(reply, 404, 'Poging niet gevonden.');
      return reply.code(204).send();
    },
  );
};
