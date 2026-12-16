import { beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../src/db.js';
import { bearer, createCourse, createUser, enroll, expectContract, login, resetDb, setupApp } from './helpers.js';

const { app } = await setupApp();
let admin: Record<string, string>;

beforeEach(async () => {
  await resetDb();
  await createUser({ email: 'admin@example.com', roles: ['admin'] });
  admin = bearer((await login(app, 'admin@example.com')).access_token);
});

const stats = async (headers = admin) => expectContract(await app.inject({ method: 'GET', url: '/v1/admin/stats', headers }), 'getAdminStats', 200);

describe('GET /admin/stats', () => {
  it('werkt op een lege database', async () => {
    const s = await stats();
    expect(s).toMatchObject({
      active_users: 1,
      active_enrollments: 0,
      average_course_progress: null,
      active_learners_30d: 0,
      certificates_issued: 0,
      quizzes: { attempts: 0, pass_rate: null, average_score: null, items: [] },
    });
  });

  it('telt inschrijvingen, voortgang, quizresultaten en actieve cursisten', async () => {
    const { course, lessons } = await createCourse({ modules: [[5, 5]] });
    await createCourse({ slug: 'concept', status: 'draft' });
    const quizLesson = lessons[1]!;
    await prisma.lesson.update({ where: { id: quizLesson.id }, data: { type: 'quiz', title: 'Quiz ETF-basis' } });
    const quiz = expectContract(
      await app.inject({
        method: 'PUT',
        url: `/v1/admin/lessons/${quizLesson.id}/quiz`,
        headers: admin,
        payload: { questions: [{ body: 'Juist?', options: ['ja', 'nee'], correct_options: [0] }] },
      }),
      'adminReplaceQuiz',
      200,
    );
    const program = await prisma.learningProgram.create({
      data: { title: 'Kapitaal opbouwen', slug: 'kapitaal', description: '', status: 'published', items: { create: [{ course_id: course.id, position: 1 }] } },
    });

    // Lotte werkt de cursus af (één mislukte en één geslaagde poging), Jan is net gestart, Piet doet niets.
    const users = [];
    for (const email of ['lotte@example.com', 'jan@example.com', 'piet@example.com']) {
      const u = await createUser({ email });
      users.push({ id: u.id, headers: bearer((await login(app, email)).access_token) });
    }
    const [lotte, jan, piet] = users;
    await enroll(lotte!.id, course.id);
    await prisma.enrollment.create({ data: { user_id: jan!.id, target_type: 'program', target_id: program.id, source: 'manual' } });
    await prisma.enrollment.create({
      data: { user_id: piet!.id, target_type: 'course', target_id: course.id, source: 'manual', started_at: new Date(Date.now() - 90 * 86_400_000), status: 'revoked' },
    });
    const progress = (u: (typeof users)[number], lessonId: string) =>
      app.inject({ method: 'PUT', url: `/v1/lessons/${lessonId}/progress`, headers: u.headers, payload: { status: 'completed' } });
    const attempt = (u: (typeof users)[number], pick: number) =>
      app.inject({
        method: 'POST',
        url: `/v1/lessons/${quizLesson.id}/quiz/attempts`,
        headers: u.headers,
        payload: { answers: [{ question_id: quiz.questions[0].id, selected: [pick] }] },
      });
    await progress(lotte!, lessons[0]!.id);
    expect((await attempt(lotte!, 1)).statusCode).toBe(201);
    expect((await attempt(lotte!, 0)).statusCode).toBe(201);
    await progress(jan!, lessons[0]!.id);

    const s = await stats();
    expect(s).toMatchObject({
      active_users: 4,
      active_enrollments: 2,
      published_courses: 1,
      completed_courses: 1,
      new_enrollments_30d: 2,
      active_learners_7d: 2,
      active_learners_30d: 2,
      average_course_progress: 75,
      certificates_issued: 1,
    });
    expect(s.recent_enrollments).toHaveLength(3);
    expect(s.draft_courses.map((c: { slug: string }) => c.slug)).toEqual(['concept']);
    expect(s.programs).toEqual([{ id: program.id, title: 'Kapitaal opbouwen', status: 'published', active_enrollments: 1 }]);
    expect(s.courses).toEqual([
      { id: course.id, title: course.title, status: 'published', learners_started: 2, learners_completed: 1, completion_rate: 50, average_progress: 75 },
    ]);
    expect(s.quizzes).toEqual({
      attempts: 2,
      pass_rate: 50,
      average_score: 50,
      items: [
        {
          lesson_id: quizLesson.id,
          lesson_title: 'Quiz ETF-basis',
          course_id: course.id,
          course_title: course.title,
          attempts: 2,
          learners: 1,
          learners_passed: 1,
          average_score: 50,
          pass_rate: 50,
        },
      ],
    });
  });

  it('is niet voor cursisten', async () => {
    await createUser({ email: 'lotte@example.com' });
    const learner = bearer((await login(app, 'lotte@example.com')).access_token);
    expectContract(await app.inject({ method: 'GET', url: '/v1/admin/stats', headers: learner }), 'getAdminStats', 403);
  });
});
