import type { FastifyPluginAsync } from 'fastify';
import type { components } from '../generated/api.js';
import { prisma } from '../db.js';
import { authenticate } from '../lib/auth.js';
import { Access } from '../lib/access.js';
import { UserProgress } from '../lib/progress.js';
import { problem } from '../lib/problem.js';
import { outlineInclude, sequenceLocks, toCourseSummary, type OutlineCourse } from './learning.js';
import { programInclude, programPercent, programVisible, toProgramDetail } from './programs.js';

type S = components['schemas'];

/**
 * "Verder waar je bleef": de laatst geopende les als die nog niet af is, anders de eerste
 * niet-voltooide les erna (of ervoor). null als alles af is.
 */
function continueLesson(course: OutlineCourse, progress: UserProgress, access: Access): S['LessonOutline'] | null {
  const lessons = course.modules.flatMap((m) => m.lessons.map((l) => ({ l, m })));
  if (!lessons.length) return null;
  const last = progress.lastLessonId(course.id);
  const start = Math.max(0, lessons.findIndex((x) => x.l.id === last));
  const rotated = [...lessons.slice(start), ...lessons.slice(0, start)];
  const next = rotated.find((x) => !progress.lessonCompleted(x.l.id));
  if (!next) return null;
  return {
    id: next.l.id,
    title: next.l.title,
    type: next.l.type,
    position: next.l.position,
    duration_minutes: next.l.duration_minutes,
    is_preview: next.l.is_preview,
    locked: access.lessonLocked(course.id, next.l, next.m.drip_days) || sequenceLocks(course, access, progress).has(next.l.id),
    completed: false,
  };
}

/**
 * Het leertraject voor het dashboard: van de trajecten waarin de cursist ingeschreven is, het
 * traject dat nog niet af is en waarin het laatst iets gebeurde (of, zonder activiteit, het laatst
 * gestarte). Zijn ze allemaal af, dan het laatst gestarte. null zonder inschrijving op een traject.
 */
async function activeProgram(access: Access, progress: UserProgress): Promise<S['Dashboard']['active_program']> {
  const enrolled = access.enrolledPrograms();
  if (!enrolled.length) return null;
  const programs = (
    await prisma.learningProgram.findMany({ where: { id: { in: enrolled.map((e) => e.program_id) } }, include: programInclude })
  ).filter((p) => programVisible(p, access));
  if (!programs.length) return null;

  const lastActivity = new Map(progress.all().map((p) => [p.course_id, p.updated_at.getTime()]));
  const startedAt = new Map(enrolled.map((e) => [e.program_id, e.started_at.getTime()]));
  const ranked = programs
    .map((p) => ({
      p,
      done: programPercent(p.items, progress) === 100,
      activity: Math.max(0, ...p.items.map((i) => lastActivity.get(i.course_id) ?? 0)),
      started: startedAt.get(p.id) ?? 0,
    }))
    .sort((a, b) => Number(a.done) - Number(b.done) || b.activity - a.activity || b.started - a.started);
  return toProgramDetail(ranked[0]!.p, access, progress);
}

export const dashboardRoutes: FastifyPluginAsync = async (app) => {
  app.get('/me/dashboard', { preHandler: authenticate }, async (request, reply) => {
    const userId = request.currentUser.id;
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { first_name: true, profile: { select: { investor_profile: true } } },
    });
    if (!user) return problem(reply, 401, 'Niet ingelogd of token verlopen.');

    const [access, progress, completedLessons, coursesCompleted] = await Promise.all([
      Access.forRequest(request),
      UserProgress.load(userId),
      prisma.lessonProgress.findMany({
        where: { user_id: userId, status: 'completed' },
        select: { lesson: { select: { duration_minutes: true } } },
      }),
      prisma.courseProgress.count({ where: { user_id: userId, completed_at: { not: null } } }),
    ]);

    // Verder waar je bleef: de meest recent bijgewerkte cursus die nog niet af is.
    let cont: S['Dashboard']['continue'] = null;
    const open = progress
      .all()
      .filter((p) => !p.completed_at)
      .sort((a, b) => b.updated_at.getTime() - a.updated_at.getTime());
    if (open.length) {
      const courses = await prisma.course.findMany({
        where: { id: { in: open.map((p) => p.course_id) }, status: { in: ['published', 'archived'] } },
        include: outlineInclude,
      });
      for (const p of open) {
        const course = courses.find((c) => c.id === p.course_id);
        if (!course || (course.status === 'archived' && !access.hasCourse(course.id))) continue;
        const lesson = continueLesson(course, progress, access);
        if (lesson) {
          cont = { course: toCourseSummary(course, access, progress), lesson };
          break;
        }
      }
    }

    // Aanbevolen: gepubliceerde cursussen voor het beleggersprofiel die nog niet af zijn.
    const profile = user.profile?.investor_profile ?? null;
    const recommendedRows = profile
      ? await prisma.course.findMany({
          where: { status: 'published', investor_profiles: { some: { investor_profile_id: profile.id } } },
          orderBy: [{ published_at: 'asc' }, { title: 'asc' }],
          include: outlineInclude,
        })
      : [];

    const result: S['Dashboard'] = {
      first_name: user.first_name,
      profile_name: profile?.name ?? null,
      continue: cont,
      stats: {
        lessons_completed: completedLessons.length,
        minutes_learned: completedLessons.reduce((n, l) => n + l.lesson.duration_minutes, 0),
        courses_completed: coursesCompleted,
      },
      active_program: await activeProgram(access, progress),
      recommended: recommendedRows
        .filter((c) => progress.percent(c.id) !== 100)
        .slice(0, 6)
        .map((c) => toCourseSummary(c, access, progress)),
    };
    return result;
  });
};
