import { beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../src/db.js';
import { bearer, createCourse, createUser, enroll, expectContract, login, resetDb, setupApp } from './helpers.js';

const { app } = await setupApp();
let learner: Record<string, string>;
let learnerId: string;

beforeEach(async () => {
  await resetDb();
  learnerId = (await createUser({ email: 'lotte@example.com' })).id;
  learner = bearer((await login(app, 'lotte@example.com')).access_token);
});

const get = (url: string, headers: Record<string, string> = learner) => app.inject({ method: 'GET', url: `/v1${url}`, headers });

describe('GET /catalog/courses', () => {
  it('toont enkel gepubliceerde cursussen, ook zonder login', async () => {
    await createCourse({ slug: 'etf-basis' });
    await createCourse({ slug: 'concept', status: 'draft' });
    await createCourse({ slug: 'oud', status: 'archived' });
    const res = expectContract(await get('/catalog/courses', {}), 'listCatalogCourses', 200);
    expect(res.data).toHaveLength(1);
    expect(res.data[0]).toMatchObject({
      slug: 'etf-basis',
      lesson_count: 3,
      estimated_minutes: 30,
      access: { has_access: false, enrollment_id: null, expires_at: null },
      percent_complete: null,
    });
  });

  it('toont toegang voor een ingeschreven cursist', async () => {
    const { course } = await createCourse({ slug: 'etf-basis' });
    const e = await enroll(learnerId, course.id);
    const res = expectContract(await get('/catalog/courses'), 'listCatalogCourses', 200);
    expect(res.data[0].access).toEqual({ has_access: true, enrollment_id: e.id, expires_at: null });
  });

  it('negeert ingetrokken en verlopen inschrijvingen', async () => {
    const { course } = await createCourse();
    await prisma.enrollment.create({ data: { user_id: learnerId, target_type: 'course', target_id: course.id, source: 'manual', status: 'revoked' } });
    await enroll(learnerId, course.id, { expires_at: new Date(Date.now() - 1000) });
    expect((await get('/catalog/courses')).json().data[0].access.has_access).toBe(false);
  });

  it('toegang via een leertraject', async () => {
    const { course } = await createCourse();
    const program = await prisma.learningProgram.create({
      data: { title: 'Kapitaal opbouwen', slug: 'kapitaal', description: '...', items: { create: [{ course_id: course.id, position: 1 }] } },
    });
    await prisma.enrollment.create({ data: { user_id: learnerId, target_type: 'program', target_id: program.id, source: 'subscription' } });
    expect((await get('/catalog/courses')).json().data[0].access.has_access).toBe(true);
  });

  it('filtert op niveau, beleggersprofiel en zoekterm', async () => {
    const ip = await prisma.investorProfile.create({ data: { code: 'income', name: 'Inkomen', description: '...' } });
    const { course } = await createCourse({ slug: 'dividend' });
    await prisma.course.update({ where: { id: course.id }, data: { level: 'intermediate', investor_profiles: { create: { investor_profile_id: ip.id } } } });
    await createCourse({ slug: 'etf-basis' });
    const ids = async (q: string) => (await get(`/catalog/courses?${q}`)).json().data.map((c: { slug: string }) => c.slug);
    expect(await ids('level=intermediate')).toEqual(['dividend']);
    expect(await ids(`investor_profile_id=${ip.id}`)).toEqual(['dividend']);
    expect(await ids('q=ETF-BASIS')).toEqual(['etf-basis']);
    expect((await get('/catalog/courses?level=pro')).statusCode).toBe(422);
  });

  it('geeft 401 met een ongeldige token', async () => {
    expect((await get('/catalog/courses', bearer('kapot'))).statusCode).toBe(401);
  });
});

describe('GET /catalog/courses/{slug}', () => {
  it('toont de inhoudstafel; zonder toegang zijn lessen op slot behalve de inkijkles', async () => {
    await createCourse({ slug: 'etf-basis' });
    const res = expectContract(await get('/catalog/courses/etf-basis', {}), 'getCatalogCourse', 200);
    expect(res.modules.map((m: { title: string }) => m.title)).toEqual(['Module 1', 'Module 2']);
    const lessons = res.modules.flatMap((m: { lessons: object[] }) => m.lessons);
    expect(lessons.map((l: { locked: boolean }) => l.locked)).toEqual([false, true, true]);
    expect(lessons.map((l: { is_preview: boolean }) => l.is_preview)).toEqual([true, false, false]);
  });

  it('opent alles met toegang, behalve modules die door drip nog dicht zijn', async () => {
    const { course } = await createCourse({ slug: 'etf-basis', drip: [null, 7] });
    await enroll(learnerId, course.id, { started_at: new Date(Date.now() - 2 * 86_400_000) });
    const res = expectContract(await get('/catalog/courses/etf-basis'), 'getCatalogCourse', 200);
    expect(res.modules[0].available_at).toBeNull();
    expect(res.modules[0].lessons.map((l: { locked: boolean }) => l.locked)).toEqual([false, false]);
    expect(new Date(res.modules[1].available_at).getTime()).toBeGreaterThan(Date.now() + 4 * 86_400_000);
    expect(res.modules[1].lessons[0].locked).toBe(true);
  });

  it('404 voor een concept; een gearchiveerde cursus blijft zichtbaar voor wie toegang heeft', async () => {
    await createCourse({ slug: 'concept', status: 'draft' });
    expectContract(await get('/catalog/courses/concept'), 'getCatalogCourse', 404);
    const { course } = await createCourse({ slug: 'oud', status: 'archived' });
    expectContract(await get('/catalog/courses/oud'), 'getCatalogCourse', 404);
    await enroll(learnerId, course.id);
    expectContract(await get('/catalog/courses/oud'), 'getCatalogCourse', 200);
  });
});

describe('GET /lessons/{id}', () => {
  it('geeft een inkijkles zonder toegang, en 403 voor de rest', async () => {
    const { lessons } = await createCourse();
    const preview = expectContract(await get(`/lessons/${lessons[0]!.id}`), 'getLesson', 200);
    expect(preview).toMatchObject({ title: 'Les 1.1', body: 'Lestekst', prev_lesson_id: null, next_lesson_id: lessons[1]!.id, progress: null });
    expectContract(await get(`/lessons/${lessons[1]!.id}`), 'getLesson', 403);
    expect((await get(`/lessons/${lessons[0]!.id}`, {})).statusCode).toBe(401);
  });

  it('geeft een videoles met afspeel-URL, transcript en bijlagen', async () => {
    const { course, modules } = await createCourse();
    await enroll(learnerId, course.id);
    const video = await prisma.asset.create({
      data: { name: 'ETF video', type: 'video', provider: 'vimeo', provider_id: '912345678', duration_seconds: 480, transcript: 'Hallo' },
    });
    const pdf = await prisma.asset.create({ data: { name: 'Samenvatting.pdf', type: 'pdf', storage_url: 'https://cdn.example.com/s.pdf' } });
    const lesson = await prisma.lesson.create({
      data: {
        module_id: modules[1]!.id,
        title: 'Video',
        type: 'video',
        position: 2,
        duration_minutes: 8,
        asset_id: video.id,
        attachments: { create: { asset_id: pdf.id, position: 1 } },
      },
    });
    const res = expectContract(await get(`/lessons/${lesson.id}`), 'getLesson', 200);
    expect(res.video).toEqual({
      playback_url: 'https://player.vimeo.com/video/912345678',
      playback_type: 'embed',
      expires_at: null,
      duration_seconds: 480,
      transcript: 'Hallo',
    });
    expect(res.attachments).toEqual([{ name: 'Samenvatting.pdf', url: 'https://cdn.example.com/s.pdf', type: 'pdf' }]);
    expect(res.next_lesson_id).toBeNull();
    expect(res.course_id).toBe(course.id);
  });

  it('403 met datum als de module door drip nog dicht is', async () => {
    const { course, lessons } = await createCourse({ drip: [null, 7] });
    await enroll(learnerId, course.id);
    const res = expectContract(await get(`/lessons/${lessons[2]!.id}`), 'getLesson', 403);
    expect(res.detail).toMatch(/beschikbaar op/);
  });

  it('een instructor ziet ook concepten', async () => {
    const { lessons } = await createCourse({ status: 'draft' });
    expectContract(await get(`/lessons/${lessons[1]!.id}`), 'getLesson', 404);
    await createUser({ email: 'docent@example.com', roles: ['instructor'] });
    const instructor = bearer((await login(app, 'docent@example.com')).access_token);
    expectContract(await get(`/lessons/${lessons[1]!.id}`, instructor), 'getLesson', 200);
  });
});

describe('GET /me/enrollments', () => {
  it('geeft de eigen inschrijvingen', async () => {
    const { course } = await createCourse({ slug: 'etf-basis' });
    await enroll(learnerId, course.id, { expires_at: new Date(Date.now() - 1000) });
    const res = expectContract(await get('/me/enrollments'), 'listMyEnrollments', 200);
    expect(res.data).toHaveLength(1);
    expect(res.data[0]).toMatchObject({ target_title: 'Cursus etf-basis', status: 'expired' });
    expect(res.data[0].user_name).toBeUndefined();
  });
});
