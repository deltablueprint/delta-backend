import type { FastifyPluginAsync } from 'fastify';
import type { components } from '../generated/api.js';
import { prisma } from '../db.js';
import { authenticate, requireRole } from '../lib/auth.js';
import { adminCourseInclude, toAdminCourse } from '../lib/content.js';
import { toEnrollments, withUser } from './enrollments.js';

type S = components['schemas'];

const DAY = 86_400_000;
const pct = (part: number, whole: number) => (whole ? Math.round((part / whole) * 100) : null);
const round = (n: number | null | undefined) => (n === null || n === undefined ? null : Math.round(n));

type QuizRow = {
  lesson_id: string;
  lesson_title: string;
  course_id: string;
  course_title: string;
  attempts: number;
  learners: number;
  learners_passed: number;
  passed_attempts: number;
  average_score: number;
};

/** Cijfers voor het beheeroverzicht: inschrijvingen, voortgang, quizresultaten en actieve cursisten. */
export const adminStatsRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('preHandler', authenticate);
  app.addHook('preHandler', requireRole('admin', 'instructor', 'support'));

  app.get('/admin/stats', async () => {
    const now = new Date();
    const since7 = new Date(now.getTime() - 7 * DAY);
    const since30 = new Date(now.getTime() - 30 * DAY);
    const activeEnrollment = { status: 'active' as const, OR: [{ expires_at: null }, { expires_at: { gt: now } }] };

    const [
      activeUsers,
      activeEnrollments,
      publishedCourses,
      completedCourses,
      recent,
      drafts,
      newEnrollments,
      progressAvg,
      certificatesIssued,
      programs,
      programEnrollments,
      courses,
      courseStarted,
      courseCompleted,
      [learners],
      quizRows,
    ] = await Promise.all([
      prisma.user.count({ where: { status: 'active' } }),
      prisma.enrollment.count({ where: activeEnrollment }),
      prisma.course.count({ where: { status: 'published' } }),
      prisma.courseProgress.count({ where: { completed_at: { not: null } } }),
      prisma.enrollment.findMany({ orderBy: [{ started_at: 'desc' }, { id: 'asc' }], take: 10, include: withUser }),
      prisma.course.findMany({ where: { status: 'draft' }, orderBy: [{ updated_at: 'desc' }, { id: 'asc' }], include: adminCourseInclude }),
      prisma.enrollment.count({ where: { started_at: { gte: since30 } } }),
      prisma.courseProgress.aggregate({ _avg: { percent_complete: true } }),
      prisma.certificate.count({ where: { revoked_at: null } }),
      prisma.learningProgram.findMany({ where: { status: { not: 'draft' } }, select: { id: true, title: true, status: true } }),
      prisma.enrollment.groupBy({ by: ['target_id'], where: { target_type: 'program', ...activeEnrollment }, _count: { _all: true } }),
      prisma.course.findMany({ where: { status: { not: 'draft' } }, select: { id: true, title: true, status: true }, orderBy: { title: 'asc' } }),
      prisma.courseProgress.groupBy({ by: ['course_id'], _count: { _all: true }, _avg: { percent_complete: true } }),
      prisma.courseProgress.groupBy({ by: ['course_id'], where: { completed_at: { not: null } }, _count: { _all: true } }),
      // Actief = een les bijgewerkt of een quiz ingediend.
      prisma.$queryRaw<{ d7: number; d30: number }[]>`
        SELECT count(DISTINCT user_id) FILTER (WHERE at >= ${since7})::int AS d7,
               count(DISTINCT user_id)::int AS d30
        FROM (
          SELECT user_id, updated_at AS at FROM lesson_progress WHERE updated_at >= ${since30}
          UNION ALL
          SELECT user_id, created_at AS at FROM quiz_attempts WHERE created_at >= ${since30}
        ) activity`,
      prisma.$queryRaw<QuizRow[]>`
        SELECT l.id AS lesson_id, l.title AS lesson_title, c.id AS course_id, c.title AS course_title,
               count(*)::int AS attempts,
               count(DISTINCT a.user_id)::int AS learners,
               count(DISTINCT a.user_id) FILTER (WHERE a.passed)::int AS learners_passed,
               count(*) FILTER (WHERE a.passed)::int AS passed_attempts,
               avg(a.score_percent)::float AS average_score
        FROM quiz_attempts a
        JOIN quizzes q ON q.id = a.quiz_id
        JOIN lessons l ON l.id = q.lesson_id
        JOIN modules m ON m.id = l.module_id
        JOIN courses c ON c.id = m.course_id
        GROUP BY l.id, c.id
        ORDER BY attempts DESC, l.title ASC`,
    ]);

    const perProgram = new Map(programEnrollments.map((e) => [e.target_id, e._count._all]));
    const started = new Map(courseStarted.map((c) => [c.course_id, c]));
    const completed = new Map(courseCompleted.map((c) => [c.course_id, c._count._all]));
    const attempts = quizRows.reduce((n, r) => n + r.attempts, 0);
    const passedAttempts = quizRows.reduce((n, r) => n + r.passed_attempts, 0);
    const scoreSum = quizRows.reduce((n, r) => n + r.average_score * r.attempts, 0);

    const result: S['AdminStats'] = {
      active_users: activeUsers,
      active_enrollments: activeEnrollments,
      published_courses: publishedCourses,
      completed_courses: completedCourses,
      recent_enrollments: await toEnrollments(recent),
      draft_courses: drafts.map(toAdminCourse),
      new_enrollments_30d: newEnrollments,
      active_learners_7d: learners?.d7 ?? 0,
      active_learners_30d: learners?.d30 ?? 0,
      average_course_progress: round(progressAvg._avg.percent_complete),
      certificates_issued: certificatesIssued,
      programs: programs
        .map((p) => ({ id: p.id, title: p.title, status: p.status, active_enrollments: perProgram.get(p.id) ?? 0 }))
        .sort((a, b) => b.active_enrollments - a.active_enrollments || a.title.localeCompare(b.title)),
      courses: courses.map((c) => {
        const s = started.get(c.id);
        const startedCount = s?._count._all ?? 0;
        const completedCount = completed.get(c.id) ?? 0;
        return {
          id: c.id,
          title: c.title,
          status: c.status,
          learners_started: startedCount,
          learners_completed: completedCount,
          completion_rate: pct(completedCount, startedCount),
          average_progress: round(s?._avg.percent_complete),
        };
      }),
      quizzes: {
        attempts,
        pass_rate: pct(passedAttempts, attempts),
        average_score: attempts ? Math.round(scoreSum / attempts) : null,
        items: quizRows.map((r) => ({
          lesson_id: r.lesson_id,
          lesson_title: r.lesson_title,
          course_id: r.course_id,
          course_title: r.course_title,
          attempts: r.attempts,
          learners: r.learners,
          learners_passed: r.learners_passed,
          average_score: Math.round(r.average_score),
          pass_rate: pct(r.passed_attempts, r.attempts)!,
        })),
      },
    };
    return result;
  });
};
