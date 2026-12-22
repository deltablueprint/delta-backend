import type { CourseProgress, LessonProgress, Prisma } from '@prisma/client';
import type { components } from '../generated/api.js';
import { prisma } from '../db.js';
import { issueCertificatesForCompletedCourse } from './certificates.js';

type S = components['schemas'];
type Tx = Prisma.TransactionClient;

/**
 * Percentage voltooide lessen, naar beneden afgerond: 100 enkel als alles af is.
 * Een cursus zonder lessen telt als 0.
 */
export function percent(completed: number, total: number): number {
  if (total === 0) return 0;
  return completed >= total ? 100 : Math.floor((completed / total) * 100);
}

/**
 * Herberekent course_progress van één cursist voor één cursus uit lesson_progress.
 * completed_at blijft het eerste moment waarop alles af was, en wordt leeg als dat niet meer zo is
 * (een les terug op "niet voltooid", of een nieuwe les bijgekomen). Wordt de cursus net afgewerkt,
 * dan volgen de certificaten (zie certificates.ts).
 */
export async function recomputeCourseProgress(tx: Tx, userId: string, courseId: string, lastLessonId?: string) {
  const [total, completed, existing] = await Promise.all([
    tx.lesson.count({ where: { module: { course_id: courseId } } }),
    tx.lessonProgress.count({ where: { user_id: userId, status: 'completed', lesson: { module: { course_id: courseId } } } }),
    tx.courseProgress.findUnique({ where: { user_id_course_id: { user_id: userId, course_id: courseId } } }),
  ]);
  const pct = percent(completed, total);
  const completedAt = pct === 100 ? (existing?.completed_at ?? new Date()) : null;
  const row = await tx.courseProgress.upsert({
    where: { user_id_course_id: { user_id: userId, course_id: courseId } },
    create: { user_id: userId, course_id: courseId, percent_complete: pct, completed_at: completedAt, last_lesson_id: lastLessonId ?? null },
    update: { percent_complete: pct, completed_at: completedAt, ...(lastLessonId ? { last_lesson_id: lastLessonId } : {}) },
  });
  // Net af: certificaat voor de cursus, en voor een leertraject dat daardoor af is.
  if (pct === 100 && !existing?.completed_at) await issueCertificatesForCompletedCourse(tx, userId, courseId);
  return row;
}

/**
 * Na een wijziging aan de lessen van een cursus (les erbij, weg of verplaatst): de voortgang
 * van iedereen die al bezig is opnieuw berekenen, zodat percentages kloppen.
 */
export async function recomputeCourseProgressForAll(tx: Tx, courseId: string) {
  const rows = await tx.courseProgress.findMany({ where: { course_id: courseId }, select: { user_id: true, last_lesson_id: true } });
  const lessonIds = new Set(
    (await tx.lesson.findMany({ where: { module: { course_id: courseId } }, select: { id: true } })).map((l) => l.id),
  );
  for (const row of rows) {
    await recomputeCourseProgress(tx, row.user_id, courseId);
    // "Ga verder" mag niet wijzen naar een les die niet meer in deze cursus zit.
    if (row.last_lesson_id && !lessonIds.has(row.last_lesson_id))
      await tx.courseProgress.update({
        where: { user_id_course_id: { user_id: row.user_id, course_id: courseId } },
        data: { last_lesson_id: null },
      });
  }
}

export function toLessonProgress(p: LessonProgress): S['LessonProgress'] {
  return {
    lesson_id: p.lesson_id,
    status: p.status,
    percent_watched: p.percent_watched,
    last_position_seconds: p.last_position_seconds,
    completed_at: p.completed_at?.toISOString() ?? null,
  };
}

export function toCourseProgress(p: CourseProgress): S['CourseProgress'] {
  return {
    course_id: p.course_id,
    percent_complete: p.percent_complete,
    last_lesson_id: p.last_lesson_id,
    completed_at: p.completed_at?.toISOString() ?? null,
  };
}

/** Voortgang van één cursist over een reeks cursussen, voor de catalogus en het dashboard. */
export class UserProgress {
  private constructor(
    private courses: Map<string, CourseProgress>,
    private completedLessons: Set<string>,
    private startedLessons: Set<string> = new Set(),
  ) {}

  static empty() {
    return new UserProgress(new Map(), new Set());
  }

  static async load(userId: string | null, courseIds?: string[]): Promise<UserProgress> {
    if (!userId) return UserProgress.empty();
    const [courses, lessons] = await Promise.all([
      prisma.courseProgress.findMany({ where: { user_id: userId, ...(courseIds ? { course_id: { in: courseIds } } : {}) } }),
      prisma.lessonProgress.findMany({
        where: {
          user_id: userId,
          ...(courseIds ? { lesson: { module: { course_id: { in: courseIds } } } } : {}),
        },
        select: { lesson_id: true, status: true },
      }),
    ]);
    return new UserProgress(
      new Map(courses.map((c) => [c.course_id, c])),
      new Set(lessons.filter((l) => l.status === 'completed').map((l) => l.lesson_id)),
      new Set(lessons.map((l) => l.lesson_id)),
    );
  }

  /** null als de cursus nog niet gestart is (zoals het contract vraagt). */
  percent(courseId: string): number | null {
    return this.courses.get(courseId)?.percent_complete ?? null;
  }

  lastLessonId(courseId: string): string | null {
    return this.courses.get(courseId)?.last_lesson_id ?? null;
  }

  lessonCompleted(lessonId: string): boolean {
    return this.completedLessons.has(lessonId);
  }

  /** Heeft de cursist deze les al geopend (gestart of voltooid)? */
  lessonStarted(lessonId: string): boolean {
    return this.startedLessons.has(lessonId);
  }

  all(): CourseProgress[] {
    return [...this.courses.values()];
  }
}
