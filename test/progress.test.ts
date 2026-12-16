import { beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../src/db.js';
import { percent } from '../src/lib/progress.js';
import { bearer, createCourse, createUser, enroll, expectContract, login, resetDb, setupApp } from './helpers.js';

const { app } = await setupApp();
let learner: Record<string, string>;
let learnerId: string;
let admin: Record<string, string>;

beforeEach(async () => {
  await resetDb();
  learnerId = (await createUser({ email: 'lotte@example.com' })).id;
  learner = bearer((await login(app, 'lotte@example.com')).access_token);
  await createUser({ email: 'admin@example.com', roles: ['admin'] });
  admin = bearer((await login(app, 'admin@example.com')).access_token);
});

const get = (url: string, headers = learner) => app.inject({ method: 'GET', url: `/v1${url}`, headers });
const put = (lessonId: string, payload: object, headers = learner) =>
  app.inject({ method: 'PUT', url: `/v1/lessons/${lessonId}/progress`, headers, payload });

describe('percent', () => {
  it('rondt naar beneden af en geeft enkel 100 als alles af is', () => {
    expect([percent(0, 3), percent(1, 3), percent(2, 3), percent(3, 3), percent(199, 200), percent(0, 0)]).toEqual([0, 33, 66, 100, 99, 0]);
  });
});

describe('PUT /lessons/{id}/progress', () => {
  it('markeert lessen als voltooid en herberekent de cursusvoortgang', async () => {
    const { course, lessons } = await createCourse();
    await enroll(learnerId, course.id);

    const first = expectContract(await put(lessons[0]!.id, { status: 'completed' }), 'updateLessonProgress', 200);
    expect(first.lesson).toMatchObject({ lesson_id: lessons[0]!.id, status: 'completed' });
    expect(first.lesson.completed_at).not.toBeNull();
    expect(first.course).toEqual({ course_id: course.id, percent_complete: 33, last_lesson_id: lessons[0]!.id, completed_at: null });

    await put(lessons[1]!.id, { status: 'completed' });
    const last = expectContract(await put(lessons[2]!.id, { status: 'completed' }), 'updateLessonProgress', 200);
    expect(last.course.percent_complete).toBe(100);
    expect(last.course.completed_at).not.toBeNull();
  });

  it('houdt de videopositie bij zonder een voltooide les terug te zetten', async () => {
    const { course, lessons } = await createCourse();
    await enroll(learnerId, course.id);
    const id = lessons[1]!.id;

    let res = expectContract(await put(id, { last_position_seconds: 120, percent_watched: 25 }), 'updateLessonProgress', 200);
    expect(res.lesson).toMatchObject({ status: 'started', percent_watched: 25, last_position_seconds: 120, completed_at: null });
    expect(res.course.percent_complete).toBe(0);

    await put(id, { status: 'completed', percent_watched: 95 });
    // Terugspoelen: positie volgt, percent_watched onthoudt het maximum, status blijft voltooid.
    res = expectContract(await put(id, { last_position_seconds: 30, percent_watched: 10 }), 'updateLessonProgress', 200);
    expect(res.lesson).toMatchObject({ status: 'completed', percent_watched: 95, last_position_seconds: 30 });
    expect(res.course.percent_complete).toBe(33);
  });

  it('zet het vinkje weer af met status started', async () => {
    const { course, lessons } = await createCourse({ modules: [[5]] });
    await enroll(learnerId, course.id);
    expect((await put(lessons[0]!.id, { status: 'completed' })).json().course.percent_complete).toBe(100);
    const res = expectContract(await put(lessons[0]!.id, { status: 'started' }), 'updateLessonProgress', 200);
    expect(res.lesson).toMatchObject({ status: 'started', completed_at: null });
    expect(res.course).toMatchObject({ percent_complete: 0, completed_at: null });
  });

  it('403 zonder toegang, maar een inkijkles mag', async () => {
    const { lessons } = await createCourse();
    expectContract(await put(lessons[1]!.id, { status: 'completed' }), 'updateLessonProgress', 403);
    expectContract(await put(lessons[0]!.id, { status: 'completed' }), 'updateLessonProgress', 200);
  });

  it('404 voor een onbekende les en 422 voor ongeldige waarden', async () => {
    expectContract(await put('00000000-0000-4000-8000-000000000000', { status: 'completed' }), 'updateLessonProgress', 404);
    const { course, lessons } = await createCourse();
    await enroll(learnerId, course.id);
    expect((await put(lessons[0]!.id, { percent_watched: 120 })).statusCode).toBe(422);
    expect((await put(lessons[0]!.id, { status: 'klaar' })).statusCode).toBe(422);
  });
});

describe('voortgang in de catalogus en lessen', () => {
  it('toont percentage, voltooide lessen en "ga verder"', async () => {
    const { course, lessons } = await createCourse({ slug: 'etf-basis' });
    await enroll(learnerId, course.id);

    // Nog niet gestart: null.
    expect((await get('/catalog/courses')).json().data[0].percent_complete).toBeNull();

    await put(lessons[0]!.id, { status: 'completed' });
    await put(lessons[1]!.id, { last_position_seconds: 60 });

    const list = expectContract(await get('/catalog/courses'), 'listCatalogCourses', 200);
    expect(list.data[0].percent_complete).toBe(33);

    const detail = expectContract(await get('/catalog/courses/etf-basis'), 'getCatalogCourse', 200);
    expect(detail.last_lesson_id).toBe(lessons[1]!.id);
    expect(detail.modules.flatMap((m: { lessons: { completed: boolean }[] }) => m.lessons.map((l) => l.completed))).toEqual([true, false, false]);

    const lesson = expectContract(await get(`/lessons/${lessons[1]!.id}`), 'getLesson', 200);
    expect(lesson.progress).toMatchObject({ status: 'started', last_position_seconds: 60 });

    // Zonder login: geen voortgang.
    expect((await get('/catalog/courses', {})).json().data[0].percent_complete).toBeNull();
  });

  it('past percentages aan als er een les bijkomt of verdwijnt', async () => {
    const { course, modules, lessons } = await createCourse({ modules: [[5, 5]] });
    await enroll(learnerId, course.id);
    await put(lessons[0]!.id, { status: 'completed' });
    await put(lessons[1]!.id, { status: 'completed' });
    expect((await prisma.courseProgress.findFirstOrThrow()).percent_complete).toBe(100);

    const added = await app.inject({
      method: 'POST',
      url: '/v1/admin/lessons',
      headers: admin,
      payload: { module_id: modules[0]!.id, title: 'Nieuw', type: 'text' },
    });
    expect(added.statusCode).toBe(201);
    let cp = await prisma.courseProgress.findFirstOrThrow();
    expect(cp).toMatchObject({ percent_complete: 66, completed_at: null });

    await app.inject({ method: 'DELETE', url: `/v1/admin/lessons/${added.json().id}`, headers: admin });
    cp = await prisma.courseProgress.findFirstOrThrow();
    expect(cp.percent_complete).toBe(100);
    expect(cp.completed_at).not.toBeNull();

    // De laatst geopende les verdwijnt: "ga verder" wijst niet meer naar een onbestaande les.
    await app.inject({ method: 'DELETE', url: `/v1/admin/lessons/${lessons[1]!.id}`, headers: admin });
    expect((await prisma.courseProgress.findFirstOrThrow()).last_lesson_id).toBeNull();
  });
});

describe('GET /me/dashboard', () => {
  it('geeft "ga verder", statistieken en aanbevelingen', async () => {
    const ip = await prisma.investorProfile.create({ data: { code: 'capital_builder', name: 'Kapitaal opbouwen', description: '...' } });
    await prisma.userProfile.create({ data: { user_id: learnerId, investor_profile_id: ip.id } });
    const { course, lessons } = await createCourse({ slug: 'etf-basis' });
    const { course: done, lessons: doneLessons } = await createCourse({ slug: 'kort', modules: [[12]] });
    const { course: tip } = await createCourse({ slug: 'aanbevolen' });
    for (const c of [course, done, tip]) {
      await prisma.courseInvestorProfile.create({ data: { course_id: c.id, investor_profile_id: ip.id } });
      await enroll(learnerId, c.id);
    }

    const empty = expectContract(await get('/me/dashboard'), 'getMyDashboard', 200);
    expect(empty).toMatchObject({ first_name: 'Lotte', profile_name: 'Kapitaal opbouwen', continue: null, active_program: null });
    expect(empty.stats).toEqual({ lessons_completed: 0, minutes_learned: 0, courses_completed: 0 });

    await put(doneLessons[0]!.id, { status: 'completed' });
    await put(lessons[0]!.id, { status: 'completed' });

    const dash = expectContract(await get('/me/dashboard'), 'getMyDashboard', 200);
    expect(dash.stats).toEqual({ lessons_completed: 2, minutes_learned: 17, courses_completed: 1 });
    // Laatst geopende les is af: ga verder met de volgende.
    expect(dash.continue.course).toMatchObject({ slug: 'etf-basis', percent_complete: 33 });
    expect(dash.continue.lesson).toMatchObject({ id: lessons[1]!.id, completed: false, locked: false });
    // De afgewerkte cursus staat niet bij de aanbevelingen.
    expect(dash.recommended.map((c: { slug: string }) => c.slug)).toEqual(['etf-basis', 'aanbevolen']);
  });
});

describe('voortgang in het beheer', () => {
  it('lijst cursus- en lesvoortgang met filters', async () => {
    const { course, lessons } = await createCourse({ slug: 'etf-basis' });
    await enroll(learnerId, course.id);
    await put(lessons[0]!.id, { status: 'completed' });
    await put(lessons[1]!.id, { last_position_seconds: 10 });

    const cp = expectContract(await get(`/admin/course-progress?course_id=${course.id}`, admin), 'adminListCourseProgress', 200);
    expect(cp.data).toHaveLength(1);
    expect(cp.data[0]).toMatchObject({ user_name: 'Lotte Peeters', course_title: 'Cursus etf-basis', percent_complete: 33 });
    expect((await get('/admin/course-progress?completed=true', admin)).json().meta.total).toBe(0);

    const lp = expectContract(await get(`/admin/lesson-progress?user_id=${learnerId}&status=completed`, admin), 'adminListLessonProgress', 200);
    expect(lp.data.map((r: { lesson_title: string }) => r.lesson_title)).toEqual(['Les 1.1']);
    expect(lp.data[0].course_id).toBe(course.id);

    expect((await get('/admin/course-progress', learner)).statusCode).toBe(403);
    expect((await get('/admin/lesson-progress?status=bezig', admin)).statusCode).toBe(422);
  });
});
