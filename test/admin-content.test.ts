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

const post = (url: string, payload: object, headers = admin) => app.inject({ method: 'POST', url: `/v1${url}`, headers, payload });
const patch = (url: string, payload: object, headers = admin) => app.inject({ method: 'PATCH', url: `/v1${url}`, headers, payload });
const get = (url: string, headers = admin) => app.inject({ method: 'GET', url: `/v1${url}`, headers });
const del = (url: string, headers = admin) => app.inject({ method: 'DELETE', url: `/v1${url}`, headers });

async function lessonOrder(moduleId: string) {
  const res = expectContract(await get(`/admin/lessons?module_id=${moduleId}`), 'adminListLessons', 200);
  return res.data.map((l: { title: string; position: number }) => `${l.position}:${l.title}`);
}

describe('toegang tot het contentbeheer', () => {
  it('weigert een cursist, laat een instructor toe', async () => {
    await createUser({ email: 'cursist@example.com' });
    const learner = bearer((await login(app, 'cursist@example.com')).access_token);
    expect((await get('/admin/courses', learner)).statusCode).toBe(403);

    await createUser({ email: 'docent@example.com', roles: ['instructor'] });
    const instructor = bearer((await login(app, 'docent@example.com')).access_token);
    expectContract(await get('/admin/courses', instructor), 'adminListCourses', 200);
  });
});

describe('cursussen', () => {
  it('maakt een cursus aan met een slug uit de titel en beleggersprofielen', async () => {
    const ip = await prisma.investorProfile.create({ data: { code: 'income', name: 'Inkomen', description: '...' } });
    const res = await post('/admin/courses', { title: "ETF's van nul tot portefeuille", level: 'beginner', investor_profile_ids: [ip.id] });
    const course = expectContract(res, 'adminCreateCourse', 201);
    expect(course).toMatchObject({
      slug: 'etfs-van-nul-tot-portefeuille',
      status: 'draft',
      module_count: 0,
      lesson_count: 0,
      estimated_minutes: 0,
      published_at: null,
      investor_profile_ids: [ip.id],
    });

    // Dezelfde titel nog eens: volgende vrije slug.
    const again = expectContract(await post('/admin/courses', { title: "ETF's van nul tot portefeuille" }), 'adminCreateCourse', 201);
    expect(again.slug).toBe('etfs-van-nul-tot-portefeuille-2');
  });

  it('geeft 409 voor een bestaande slug en 422 zonder titel of met een ongeldige slug', async () => {
    await post('/admin/courses', { title: 'A', slug: 'bezet' });
    expectContract(await post('/admin/courses', { title: 'B', slug: 'bezet' }), 'adminCreateCourse', 409);
    const missing = expectContract(await post('/admin/courses', { slug: 'zonder-titel' }), 'adminCreateCourse', 422);
    expect(missing.errors).toContainEqual({ field: 'title', message: 'Dit veld is verplicht.' });
    expectContract(await post('/admin/courses', { title: 'C', slug: 'Met Spaties' }), 'adminCreateCourse', 422);
  });

  it('publiceert pas als er lessen zijn, en zet dan published_at', async () => {
    const course = expectContract(await post('/admin/courses', { title: 'Opties' }), 'adminCreateCourse', 201);
    const empty = expectContract(await patch(`/admin/courses/${course.id}`, { status: 'published' }), 'adminUpdateCourse', 422);
    expect(empty.errors[0].field).toBe('status');

    const m = expectContract(await post('/admin/modules', { course_id: course.id, title: 'Basis' }), 'adminCreateModule', 201);
    expectContract(await post('/admin/lessons', { module_id: m.id, title: 'Wat is een optie?', type: 'text', body: '# Opties', duration_minutes: 7 }), 'adminCreateLesson', 201);

    const published = expectContract(await patch(`/admin/courses/${course.id}`, { status: 'published', subtitle: 'Calls en puts' }), 'adminUpdateCourse', 200);
    expect(published).toMatchObject({ status: 'published', subtitle: 'Calls en puts', module_count: 1, lesson_count: 1, estimated_minutes: 7 });
    expect(published.published_at).not.toBeNull();
  });

  it('lijst met paginering, zoeken en filters', async () => {
    await createCourse({ slug: 'etf-basis' });
    await createCourse({ slug: 'obligaties', status: 'draft' });
    await createCourse({ slug: 'aandelen', status: 'archived' });
    const all = expectContract(await get('/admin/courses?sort=slug&page_size=2'), 'adminListCourses', 200);
    expect(all.meta).toEqual({ page: 1, page_size: 2, total: 3 });
    expect(all.data.map((c: { slug: string }) => c.slug)).toEqual(['aandelen', 'etf-basis']);
    expect(all.data[1]).toMatchObject({ module_count: 2, lesson_count: 3, estimated_minutes: 30 });

    const drafts = expectContract(await get('/admin/courses?status=draft'), 'adminListCourses', 200);
    expect(drafts.data.map((c: { slug: string }) => c.slug)).toEqual(['obligaties']);
    expect((await get('/admin/courses?q=ETF')).json().meta.total).toBe(1);
    expect((await get('/admin/courses?status=onbekend')).statusCode).toBe(422);
  });

  it('weigert verwijderen met voortgang of inschrijvingen (409), anders 204', async () => {
    const { course } = await createCourse();
    const learner = await createUser();
    await enroll(learner.id, course.id);
    expectContract(await del(`/admin/courses/${course.id}`), 'adminDeleteCourse', 409);

    const { course: other } = await createCourse();
    expect((await del(`/admin/courses/${other.id}`)).statusCode).toBe(204);
    expectContract(await get(`/admin/courses/${other.id}`), 'adminGetCourse', 404);
    expectContract(await get('/admin/courses/geen-uuid'), 'adminGetCourse', 404);
  });

  it('dupliceert een cursus met modules, lessen en bijlagen, in concept', async () => {
    const { course, lessons } = await createCourse({ slug: 'etf-basis' });
    const pdf = await prisma.asset.create({ data: { name: 'Samenvatting.pdf', type: 'pdf', storage_url: 'https://cdn.example.com/s.pdf' } });
    await prisma.lessonAttachment.create({ data: { lesson_id: lessons[0]!.id, asset_id: pdf.id, position: 1 } });

    const copy = expectContract(await post(`/admin/courses/${course.id}/duplicate`, {}), 'adminDuplicateCourse', 201);
    expect(copy).toMatchObject({ slug: 'etf-basis-kopie', status: 'draft', published_at: null, module_count: 2, lesson_count: 3 });
    const copiedLessons = expectContract(await get(`/admin/lessons?course_id=${copy.id}`), 'adminListLessons', 200);
    expect(copiedLessons.data.map((l: { title: string }) => l.title)).toEqual(['Les 1.1', 'Les 1.2', 'Les 2.1']);
    expect(copiedLessons.data[0].attachment_asset_ids).toEqual([pdf.id]);
    expect(copiedLessons.data[0].id).not.toBe(lessons[0]!.id);
  });
});

describe('modules en lessen', () => {
  it('voegt in op een positie en nummert opnieuw bij verplaatsen en verwijderen', async () => {
    const course = expectContract(await post('/admin/courses', { title: 'Volgorde' }), 'adminCreateCourse', 201);
    const m1 = expectContract(await post('/admin/modules', { course_id: course.id, title: 'Eén' }), 'adminCreateModule', 201);
    const m3 = expectContract(await post('/admin/modules', { course_id: course.id, title: 'Drie' }), 'adminCreateModule', 201);
    const m2 = expectContract(await post('/admin/modules', { course_id: course.id, title: 'Twee', position: 2, drip_days: 7 }), 'adminCreateModule', 201);
    expect([m1.position, m3.position, m2.position]).toEqual([1, 2, 2]);
    const mods = expectContract(await get(`/admin/modules?course_id=${course.id}`), 'adminListModules', 200);
    expect(mods.data.map((m: { title: string; position: number }) => `${m.position}:${m.title}`)).toEqual(['1:Eén', '2:Twee', '3:Drie']);
    expect(mods.data[1].drip_days).toBe(7);

    const a = expectContract(await post('/admin/lessons', { module_id: m1.id, title: 'A', type: 'text' }), 'adminCreateLesson', 201);
    await post('/admin/lessons', { module_id: m1.id, title: 'B', type: 'text' });
    await post('/admin/lessons', { module_id: m1.id, title: 'C', type: 'text', position: 1 });
    expect(await lessonOrder(m1.id)).toEqual(['1:C', '2:A', '3:B']);

    expectContract(await patch(`/admin/lessons/${a.id}`, { position: 3 }), 'adminUpdateLesson', 200);
    expect(await lessonOrder(m1.id)).toEqual(['1:C', '2:B', '3:A']);

    // Naar een andere module verplaatsen: achteraan, en de oude module sluit de rij.
    const moved = expectContract(await patch(`/admin/lessons/${a.id}`, { module_id: m2.id }), 'adminUpdateLesson', 200);
    expect(moved).toMatchObject({ module_id: m2.id, position: 1, course_id: course.id });
    expect(await lessonOrder(m1.id)).toEqual(['1:C', '2:B']);

    expect((await del(`/admin/modules/${m1.id}`)).statusCode).toBe(204);
    const after = expectContract(await get(`/admin/modules?course_id=${course.id}`), 'adminListModules', 200);
    expect(after.data.map((m: { title: string; position: number }) => `${m.position}:${m.title}`)).toEqual(['1:Twee', '2:Drie']);
    expect((await get(`/admin/lessons?course_id=${course.id}`)).json().meta.total).toBe(1);
  });

  it('houdt de cursusduur bij als som van de lesduren', async () => {
    const course = expectContract(await post('/admin/courses', { title: 'Duur' }), 'adminCreateCourse', 201);
    const m = expectContract(await post('/admin/modules', { course_id: course.id, title: 'M' }), 'adminCreateModule', 201);
    const l = expectContract(await post('/admin/lessons', { module_id: m.id, title: 'L', type: 'text', duration_minutes: 8 }), 'adminCreateLesson', 201);
    await post('/admin/lessons', { module_id: m.id, title: 'L2', type: 'text', duration_minutes: 4 });
    expect((await get(`/admin/courses/${course.id}`)).json().estimated_minutes).toBe(12);
    await patch(`/admin/lessons/${l.id}`, { duration_minutes: 10 });
    expect((await get(`/admin/courses/${course.id}`)).json().estimated_minutes).toBe(14);
    await del(`/admin/lessons/${l.id}`);
    expect((await get(`/admin/courses/${course.id}`)).json().estimated_minutes).toBe(4);
  });

  it('videoles met video-asset en bijlagen', async () => {
    const { modules } = await createCourse();
    const video = expectContract(
      await post('/admin/assets', { name: 'Wat is een ETF? (video)', type: 'video', provider: 'vimeo', provider_id: '912345678', duration_seconds: 480 }),
      'adminCreateAsset',
      201,
    );
    const pdf = expectContract(await post('/admin/assets', { name: 'ETF-basis.pdf', type: 'pdf', storage_url: 'https://cdn.example.com/etf.pdf' }), 'adminCreateAsset', 201);

    const wrong = expectContract(
      await post('/admin/lessons', { module_id: modules[0]!.id, title: 'Video', type: 'video', asset_id: pdf.id }),
      'adminCreateLesson',
      422,
    );
    expect(wrong.errors[0].field).toBe('asset_id');

    const lesson = expectContract(
      await post('/admin/lessons', {
        module_id: modules[0]!.id,
        title: 'Wat is een ETF?',
        type: 'video',
        asset_id: video.id,
        attachment_asset_ids: [pdf.id],
        duration_minutes: 8,
      }),
      'adminCreateLesson',
      201,
    );
    expect(lesson).toMatchObject({ asset_id: video.id, attachment_asset_ids: [pdf.id], type: 'video' });

    const used = expectContract(await get(`/admin/assets/${pdf.id}`), 'adminGetAsset', 200);
    expect(used.used_in_lessons).toBe(1);
    expectContract(await del(`/admin/assets/${pdf.id}`), 'adminDeleteAsset', 409);
    expectContract(await patch(`/admin/lessons/${lesson.id}`, { attachment_asset_ids: [] }), 'adminUpdateLesson', 200);
    expect((await del(`/admin/assets/${pdf.id}`)).statusCode).toBe(204);

    const list = expectContract(await get('/admin/assets?type=video'), 'adminListAssets', 200);
    expect(list.data.map((a: { id: string }) => a.id)).toEqual([video.id]);
  });

  it('422 voor een onbekende module of cursus', async () => {
    const missing = '00000000-0000-4000-8000-000000000000';
    expectContract(await post('/admin/modules', { course_id: missing, title: 'X' }), 'adminCreateModule', 422);
    expectContract(await post('/admin/lessons', { module_id: missing, title: 'X', type: 'text' }), 'adminCreateLesson', 422);
    expectContract(await get(`/admin/modules/${missing}`), 'adminGetModule', 404);
    expectContract(await get(`/admin/lessons/${missing}`), 'adminGetLesson', 404);
  });
});

describe('inschrijvingen (beheer)', () => {
  it('geeft manueel toegang, verlengt en trekt in', async () => {
    const { course } = await createCourse({ slug: 'etf-basis' });
    const learner = await createUser({ email: 'lotte@example.com' });
    const created = expectContract(
      await post('/admin/enrollments', { user_id: learner.id, target_type: 'course', target_id: course.id, note: 'Gratis voor de beta' }),
      'adminCreateEnrollment',
      201,
    );
    expect(created).toMatchObject({ source: 'manual', status: 'active', target_title: 'Cursus etf-basis', user_name: 'Lotte Peeters', expires_at: null });

    const list = expectContract(await get(`/admin/enrollments?user_id=${learner.id}`), 'adminListEnrollments', 200);
    expect(list.meta.total).toBe(1);

    const revoked = expectContract(await patch(`/admin/enrollments/${created.id}`, { status: 'revoked' }), 'adminUpdateEnrollment', 200);
    expect(revoked.status).toBe('revoked');
    expect((await get('/admin/enrollments?status=active')).json().meta.total).toBe(0);

    expectContract(
      await post('/admin/enrollments', { user_id: learner.id, target_type: 'program', target_id: course.id }),
      'adminCreateEnrollment',
      422,
    );
  });
});
