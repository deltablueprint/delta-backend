import { beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../src/db.js';
import { bearer, createCourse, createUser, expectContract, login, resetDb, setupApp } from './helpers.js';

const { app } = await setupApp();
let admin: Record<string, string>;
let learner: Record<string, string>;
let learnerId: string;

beforeEach(async () => {
  await resetDb();
  await createUser({ email: 'admin@example.com', roles: ['admin'] });
  admin = bearer((await login(app, 'admin@example.com')).access_token);
  learnerId = (await createUser({ email: 'lotte@example.com' })).id;
  learner = bearer((await login(app, 'lotte@example.com')).access_token);
});

const req = (method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE') => (url: string, payload?: object, headers = admin) =>
  app.inject({ method, url: `/v1${url}`, headers, ...(payload ? { payload } : {}) });
const get = (url: string, headers = admin) => req('GET')(url, undefined, headers);
const post = req('POST');
const patch = req('PATCH');
const put = req('PUT');
const del = (url: string, headers = admin) => req('DELETE')(url, undefined, headers);

type Item = { course_id: string; is_required?: boolean; unlock_after_course_id?: string | null };

/** Een gepubliceerd traject via de API, met cursussen in deze volgorde. */
async function createProgram(courseIds: string[], opts: { title?: string; is_sequential?: boolean; investor_profile_id?: string; items?: Item[] } = {}) {
  const created = expectContract(
    await post('/admin/programs', {
      title: opts.title ?? 'Kapitaal opbouwen',
      description: 'Van je eerste ETF tot een volledige portefeuille.',
      is_sequential: opts.is_sequential ?? true,
      ...(opts.investor_profile_id ? { investor_profile_id: opts.investor_profile_id } : {}),
    }),
    'adminCreateProgram',
    201,
  );
  expectContract(await put(`/admin/programs/${created.id}/items`, { items: opts.items ?? courseIds.map((course_id) => ({ course_id })) }), 'adminReplaceProgramItems', 200);
  return expectContract(await patch(`/admin/programs/${created.id}`, { status: 'published' }), 'adminUpdateProgram', 200);
}

async function enrollInProgram(programId: string, userId = learnerId) {
  return prisma.enrollment.create({ data: { user_id: userId, target_type: 'program', target_id: programId, source: 'manual' } });
}

async function complete(lessonIds: string[], headers = learner) {
  for (const id of lessonIds) expect((await put(`/lessons/${id}/progress`, { status: 'completed' }, headers)).statusCode).toBe(200);
}

describe('beheer: leertrajecten', () => {
  it('maakt een traject aan als concept, met een slug uit de titel', async () => {
    const ip = await prisma.investorProfile.create({ data: { code: 'growth', name: 'Kapitaal opbouwen', description: '...' } });
    const res = expectContract(
      await post('/admin/programs', { title: 'Leertraject kapitaal opbouwen', investor_profile_id: ip.id }),
      'adminCreateProgram',
      201,
    );
    expect(res).toMatchObject({
      slug: 'leertraject-kapitaal-opbouwen',
      description: '',
      status: 'draft',
      published_at: null,
      is_sequential: true,
      investor_profile_id: ip.id,
      items: [],
    });
    const again = expectContract(await post('/admin/programs', { title: 'Leertraject kapitaal opbouwen' }), 'adminCreateProgram', 201);
    expect(again.slug).toBe('leertraject-kapitaal-opbouwen-2');
  });

  it('valideert de invoer', async () => {
    expectContract(await post('/admin/programs', {}), 'adminCreateProgram', 422);
    expectContract(await post('/admin/programs', { title: '  ' }), 'adminCreateProgram', 422);
    const res = expectContract(
      await post('/admin/programs', { title: 'X', investor_profile_id: '00000000-0000-4000-8000-000000000000', status: 'published' }),
      'adminCreateProgram',
      422,
    );
    expect(res.errors.map((e: { field: string }) => e.field).sort()).toEqual(['investor_profile_id', 'status']);
    await post('/admin/programs', { title: 'A', slug: 'bezet' });
    expect((await post('/admin/programs', { title: 'B', slug: 'bezet' })).statusCode).toBe(409);
  });

  it('zet cursussen in volgorde en houdt item-ids stabiel', async () => {
    const [a, b, c] = await Promise.all([createCourse(), createCourse(), createCourse()]);
    const program = expectContract(await post('/admin/programs', { title: 'Traject' }), 'adminCreateProgram', 201);
    const first = expectContract(
      await put(`/admin/programs/${program.id}/items`, {
        items: [{ course_id: a.course.id }, { course_id: b.course.id, is_required: false }],
      }),
      'adminReplaceProgramItems',
      200,
    );
    expect(first.items.map((i: { course_title: string; position: number; is_required: boolean }) => [i.position, i.course_title, i.is_required])).toEqual([
      [1, a.course.title, true],
      [2, b.course.title, false],
    ]);
    const idOfA = first.items[0].id;

    const second = expectContract(
      await put(`/admin/programs/${program.id}/items`, {
        items: [{ course_id: c.course.id }, { course_id: a.course.id, unlock_after_course_id: c.course.id }],
      }),
      'adminReplaceProgramItems',
      200,
    );
    expect(second.items.map((i: { course_id: string }) => i.course_id)).toEqual([c.course.id, a.course.id]);
    expect(second.items[1].id).toBe(idOfA);
    expect(second.items[1].unlock_after_item_id).toBe(second.items[0].id);
    expect(second.items[0]).toMatchObject({ course_status: 'published', unlock_after_item_id: null });
  });

  it('weigert onbekende of dubbele cursussen en unlock_after naar een latere cursus', async () => {
    const [a, b] = await Promise.all([createCourse(), createCourse()]);
    const program = expectContract(await post('/admin/programs', { title: 'Traject' }), 'adminCreateProgram', 201);
    const res = expectContract(
      await put(`/admin/programs/${program.id}/items`, {
        items: [
          { course_id: a.course.id, unlock_after_course_id: b.course.id },
          { course_id: b.course.id, unlock_after_course_id: b.course.id },
          { course_id: a.course.id },
          { course_id: '00000000-0000-4000-8000-000000000000' },
        ],
      }),
      'adminReplaceProgramItems',
      422,
    );
    expect(res.errors.map((e: { field: string }) => e.field)).toEqual([
      'items.0.unlock_after_course_id',
      'items.1.unlock_after_course_id',
      'items.2.course_id',
      'items.3.course_id',
    ]);
    expectContract(await put(`/admin/programs/${program.id}/items`, { items: 'nee' }), 'adminReplaceProgramItems', 422);
    expectContract(await put('/admin/programs/00000000-0000-4000-8000-000000000000/items', { items: [] }), 'adminReplaceProgramItems', 404);
  });

  it('publiceert pas met minstens één gepubliceerde cursus en zonder concepten', async () => {
    const draft = await createCourse({ status: 'draft' });
    const live = await createCourse();
    const program = expectContract(await post('/admin/programs', { title: 'Traject' }), 'adminCreateProgram', 201);
    expectContract(await patch(`/admin/programs/${program.id}`, { status: 'published' }), 'adminUpdateProgram', 422);
    await put(`/admin/programs/${program.id}/items`, { items: [{ course_id: live.course.id }, { course_id: draft.course.id }] });
    const res = expectContract(await patch(`/admin/programs/${program.id}`, { status: 'published' }), 'adminUpdateProgram', 422);
    expect(res.errors[0].message).toContain(draft.course.title);

    await put(`/admin/programs/${program.id}/items`, { items: [{ course_id: live.course.id }] });
    const published = expectContract(await patch(`/admin/programs/${program.id}`, { status: 'published' }), 'adminUpdateProgram', 200);
    expect(published.published_at).not.toBeNull();
    // Eens gepubliceerd: geen concepten erbij, en niet leeg.
    expectContract(await put(`/admin/programs/${program.id}/items`, { items: [{ course_id: draft.course.id }] }), 'adminReplaceProgramItems', 422);
    expectContract(await put(`/admin/programs/${program.id}/items`, { items: [] }), 'adminReplaceProgramItems', 422);
  });

  it('lijst met zoeken, filters en paginering', async () => {
    const ip = await prisma.investorProfile.create({ data: { code: 'income', name: 'Inkomen', description: '...' } });
    const { course } = await createCourse();
    await createProgram([course.id], { title: 'Inkomen uit dividend', investor_profile_id: ip.id });
    await post('/admin/programs', { title: 'Vermogen beschermen' });
    const list = async (q: string) =>
      expectContract(await get(`/admin/programs?${q}`), 'adminListPrograms', 200).data.map((p: { title: string }) => p.title);
    expect(await list('sort=title')).toEqual(['Inkomen uit dividend', 'Vermogen beschermen']);
    expect(await list('status=draft')).toEqual(['Vermogen beschermen']);
    expect(await list(`investor_profile_id=${ip.id}`)).toEqual(['Inkomen uit dividend']);
    expect(await list('q=DIVIDEND')).toEqual(['Inkomen uit dividend']);
    const page = expectContract(await get('/admin/programs?page_size=1&sort=-title'), 'adminListPrograms', 200);
    expect(page.meta).toEqual({ page: 1, page_size: 1, total: 2 });
    expect((await get('/admin/programs?sort=prijs')).statusCode).toBe(422);
  });

  it('verwijdert een traject, behalve als er inschrijvingen aan hangen', async () => {
    const { course } = await createCourse();
    const program = await createProgram([course.id]);
    await enrollInProgram(program.id);
    expectContract(await del(`/admin/programs/${program.id}`), 'adminDeleteProgram', 409);
    // Een cursus in een traject kan niet weg.
    expect((await del(`/admin/courses/${course.id}`)).statusCode).toBe(409);

    const other = expectContract(await post('/admin/programs', { title: 'Leeg' }), 'adminCreateProgram', 201);
    expectContract(await del(`/admin/programs/${other.id}`), 'adminDeleteProgram', 204);
    expectContract(await get(`/admin/programs/${other.id}`), 'adminGetProgram', 404);
  });

  it('enkel voor admin en instructor', async () => {
    expect((await get('/admin/programs', learner)).statusCode).toBe(403);
    await createUser({ email: 'docent@example.com', roles: ['instructor'] });
    const instructor = bearer((await login(app, 'docent@example.com')).access_token);
    expectContract(await get('/admin/programs', instructor), 'adminListPrograms', 200);
  });
});

describe('catalogus: leertrajecten', () => {
  it('toont enkel gepubliceerde trajecten, ook zonder login, en filtert op profiel', async () => {
    const ip = await prisma.investorProfile.create({ data: { code: 'growth', name: 'Groei', description: '...' } });
    const { course } = await createCourse();
    await createProgram([course.id], { title: 'Groei', investor_profile_id: ip.id });
    await createProgram([course.id], { title: 'Ander' });
    await post('/admin/programs', { title: 'Concept' });

    const all = expectContract(await get('/catalog/programs', {}), 'listCatalogPrograms', 200);
    expect(all.data.map((p: { title: string }) => p.title)).toEqual(['Groei', 'Ander']);
    expect(all.data[0]).toMatchObject({ course_count: 1, access: { has_access: false }, percent_complete: null });
    const filtered = expectContract(await get(`/catalog/programs?investor_profile_id=${ip.id}`, {}), 'listCatalogPrograms', 200);
    expect(filtered.data.map((p: { title: string }) => p.title)).toEqual(['Groei']);
    expect((await get('/catalog/programs?investor_profile_id=x', {})).statusCode).toBe(422);
  });

  it('opent cursussen in volgorde bij een sequentieel traject en berekent de voortgang', async () => {
    const one = await createCourse({ modules: [[5, 5]] });
    const two = await createCourse({ modules: [[5]] });
    const extra = await createCourse({ modules: [[5]] });
    const three = await createCourse({ modules: [[5]] });
    const program = await createProgram([], {
      items: [{ course_id: one.course.id }, { course_id: two.course.id }, { course_id: extra.course.id, is_required: false }, { course_id: three.course.id }],
    });
    const e = await enrollInProgram(program.id);
    const detail = async () => expectContract(await get(`/catalog/programs/${program.slug}`, learner), 'getCatalogProgram', 200);

    let res = await detail();
    expect(res.access).toEqual({ has_access: true, enrollment_id: e.id, expires_at: null });
    expect(res.items.map((i: { unlocked: boolean }) => i.unlocked)).toEqual([true, false, false, false]);
    expect(res.items[0].course.access.has_access).toBe(true);
    expect(res.percent_complete).toBeNull();

    await complete([one.lessons[0]!.id]);
    res = await detail();
    expect(res.items[0].course.percent_complete).toBe(50);
    expect(res.percent_complete).toBe(16); // (50 + 0 + 0) / 3 verplichte cursussen

    await complete([one.lessons[1]!.id]);
    res = await detail();
    expect(res.items.map((i: { unlocked: boolean }) => i.unlocked)).toEqual([true, true, false, false]);

    // De optionele cursus houdt de rest niet tegen.
    await complete([two.lessons[0]!.id]);
    res = await detail();
    expect(res.items.map((i: { unlocked: boolean }) => i.unlocked)).toEqual([true, true, true, true]);
    expect(res.percent_complete).toBe(66);

    await complete([three.lessons[0]!.id]);
    expect((await detail()).percent_complete).toBe(100);
  });

  it('unlock_after en niet-sequentiële trajecten', async () => {
    const a = await createCourse({ modules: [[5]] });
    const b = await createCourse({ modules: [[5]] });
    const c = await createCourse({ modules: [[5]] });
    const program = await createProgram([], {
      is_sequential: false,
      items: [{ course_id: a.course.id }, { course_id: b.course.id }, { course_id: c.course.id, unlock_after_course_id: a.course.id }],
    });
    const res = expectContract(await get(`/catalog/programs/${program.slug}`, {}), 'getCatalogProgram', 200);
    expect(res.items.map((i: { unlocked: boolean }) => i.unlocked)).toEqual([true, true, false]);
    expect(res.items.map((i: { position: number }) => i.position)).toEqual([1, 2, 3]);
  });

  it('een cursus die al gestart is blijft open, ook als de vorige niet af is', async () => {
    const a = await createCourse({ modules: [[5]] });
    const b = await createCourse({ modules: [[5, 5]] });
    const program = await createProgram([a.course.id, b.course.id]);
    await enrollInProgram(program.id);
    await complete([b.lessons[0]!.id]);
    const res = expectContract(await get(`/catalog/programs/${program.slug}`, learner), 'getCatalogProgram', 200);
    expect(res.items.map((i: { unlocked: boolean }) => i.unlocked)).toEqual([true, true]);
  });

  it('verbergt conceptcursussen, concepttrajecten en gearchiveerde trajecten zonder toegang', async () => {
    const a = await createCourse();
    const b = await createCourse();
    const program = await createProgram([a.course.id, b.course.id]);
    await prisma.course.update({ where: { id: b.course.id }, data: { status: 'draft' } });
    const res = expectContract(await get(`/catalog/programs/${program.slug}`, {}), 'getCatalogProgram', 200);
    expect(res.course_count).toBe(1);
    expect(res.items).toHaveLength(1);

    const draft = expectContract(await post('/admin/programs', { title: 'Nog niet klaar' }), 'adminCreateProgram', 201);
    expectContract(await get(`/catalog/programs/${draft.slug}`, learner), 'getCatalogProgram', 404);
    expectContract(await get(`/catalog/programs/${draft.slug}`, admin), 'getCatalogProgram', 200);

    await patch(`/admin/programs/${program.id}`, { status: 'archived' });
    expectContract(await get(`/catalog/programs/${program.slug}`, learner), 'getCatalogProgram', 404);
    await enrollInProgram(program.id);
    expectContract(await get(`/catalog/programs/${program.slug}`, learner), 'getCatalogProgram', 200);
    expectContract(await get('/catalog/programs/bestaat-niet', {}), 'getCatalogProgram', 404);
  });
});

describe('dashboard: actief leertraject', () => {
  it('is null zonder inschrijving en toont anders het traject met voortgang', async () => {
    const a = await createCourse({ modules: [[5]] });
    const b = await createCourse({ modules: [[5]] });
    const program = await createProgram([a.course.id, b.course.id], { title: 'Kapitaal opbouwen' });
    expect(expectContract(await get('/me/dashboard', learner), 'getMyDashboard', 200).active_program).toBeNull();

    await enrollInProgram(program.id);
    await complete([a.lessons[0]!.id]);
    const dash = expectContract(await get('/me/dashboard', learner), 'getMyDashboard', 200);
    expect(dash.active_program).toMatchObject({ title: 'Kapitaal opbouwen', percent_complete: 50, course_count: 2 });
    expect(dash.active_program.items.map((i: { unlocked: boolean }) => i.unlocked)).toEqual([true, true]);
  });

  it('kiest het traject dat niet af is en waarin het laatst iets gebeurde', async () => {
    const a = await createCourse({ modules: [[5]] });
    const b = await createCourse({ modules: [[5, 5]] });
    const c = await createCourse({ modules: [[5, 5]] });
    const done = await createProgram([a.course.id], { title: 'Af' });
    const first = await createProgram([b.course.id], { title: 'Eerste' });
    const second = await createProgram([c.course.id], { title: 'Tweede' });
    for (const p of [done, first, second]) await enrollInProgram(p.id);

    await complete([a.lessons[0]!.id, c.lessons[0]!.id, b.lessons[0]!.id]);
    expect(expectContract(await get('/me/dashboard', learner), 'getMyDashboard', 200).active_program.title).toBe('Eerste');
    await complete([c.lessons[1]!.id]); // Tweede is nu af
    expect(expectContract(await get('/me/dashboard', learner), 'getMyDashboard', 200).active_program.title).toBe('Eerste');
  });

  it('negeert ingetrokken inschrijvingen', async () => {
    const a = await createCourse();
    const program = await createProgram([a.course.id]);
    const e = await enrollInProgram(program.id);
    await prisma.enrollment.update({ where: { id: e.id }, data: { status: 'revoked' } });
    expect(expectContract(await get('/me/dashboard', learner), 'getMyDashboard', 200).active_program).toBeNull();
  });
});

describe('volgorde afdwingen: leertraject', () => {
  it('blokkeert lessen van een cursus die in een sequentieel traject nog niet aan de beurt is', async () => {
    const a = await createCourse({ modules: [[5]] });
    const b = await createCourse({ modules: [[5, 5]] });
    const program = await createProgram([a.course.id, b.course.id]);
    await enrollInProgram(program.id);

    const res = expectContract(await get(`/lessons/${b.lessons[1]!.id}`, learner), 'getLesson', 403);
    expect(res.detail).toMatch(/leertraject/);
    expectContract(await put(`/lessons/${b.lessons[1]!.id}/progress`, { status: 'completed' }, learner), 'updateLessonProgress', 403);
    // Inkijkles blijft open, en de inhoudstafel toont het slot.
    expectContract(await get(`/lessons/${b.lessons[0]!.id}`, learner), 'getLesson', 200);
    const outline = expectContract(await get(`/catalog/courses/${b.course.slug}`, learner), 'getCatalogCourse', 200);
    expect(outline.modules[0].lessons.map((l: { locked: boolean }) => l.locked)).toEqual([false, true]);

    await complete([a.lessons[0]!.id]);
    expectContract(await get(`/lessons/${b.lessons[1]!.id}`, learner), 'getLesson', 200);
  });

  it('laat alles open bij een vrij traject, en bij een eigen inschrijving op de cursus', async () => {
    const a = await createCourse({ modules: [[5]] });
    const b = await createCourse({ modules: [[5, 5]] });
    const free = await createProgram([a.course.id, b.course.id], { title: 'Vrij', is_sequential: false });
    await enrollInProgram(free.id);
    expectContract(await get(`/lessons/${b.lessons[1]!.id}`, learner), 'getLesson', 200);

    const other = (await createUser({ email: 'jan@example.com' })).id;
    const jan = bearer((await login(app, 'jan@example.com')).access_token);
    const strict = await createProgram([a.course.id, b.course.id], { title: 'Streng' });
    await enrollInProgram(strict.id, other);
    expectContract(await get(`/lessons/${b.lessons[1]!.id}`, jan), 'getLesson', 403);
    await prisma.enrollment.create({ data: { user_id: other, target_type: 'course', target_id: b.course.id, source: 'manual' } });
    expectContract(await get(`/lessons/${b.lessons[1]!.id}`, jan), 'getLesson', 200);
  });

  it('staff ziet alles', async () => {
    const a = await createCourse({ modules: [[5]] });
    const b = await createCourse({ modules: [[5, 5]] });
    await createProgram([a.course.id, b.course.id]);
    expectContract(await get(`/lessons/${b.lessons[1]!.id}`, admin), 'getLesson', 200);
  });
});

describe('volgorde afdwingen: lessen in een cursus', () => {
  it('beheer zet is_sequential, standaard vrij', async () => {
    const created = expectContract(await post('/admin/courses', { title: 'Opties' }), 'adminCreateCourse', 201);
    expect(created.is_sequential).toBe(false);
    const updated = expectContract(await patch(`/admin/courses/${created.id}`, { is_sequential: true }), 'adminUpdateCourse', 200);
    expect(updated.is_sequential).toBe(true);
    const copy = expectContract(await post(`/admin/courses/${created.id}/duplicate`, {}), 'adminDuplicateCourse', 201);
    expect(copy.is_sequential).toBe(true);
  });

  it('opent een les pas als de vorige voltooid is; inkijklessen en gestarte lessen blijven open', async () => {
    const { course, lessons } = await createCourse({ modules: [[5, 5], [5]] });
    await prisma.course.update({ where: { id: course.id }, data: { is_sequential: true } });
    await prisma.enrollment.create({ data: { user_id: learnerId, target_type: 'course', target_id: course.id, source: 'manual' } });
    const locks = async () =>
      expectContract(await get(`/catalog/courses/${course.slug}`, learner), 'getCatalogCourse', 200)
        .modules.flatMap((m: { lessons: { locked: boolean }[] }) => m.lessons.map((l) => l.locked));

    // Les 1 is een inkijkles en dus open; les 2 wacht tot les 1 voltooid is.
    expect(await locks()).toEqual([false, true, true]);
    const res = expectContract(await get(`/lessons/${lessons[1]!.id}`, learner), 'getLesson', 403);
    expect(res.detail).toMatch(/vorige lessen/);

    await complete([lessons[0]!.id]);
    expect(await locks()).toEqual([false, false, true]);
    await put(`/lessons/${lessons[1]!.id}/progress`, { percent_watched: 30 }, learner); // gestart, niet af
    expect(await locks()).toEqual([false, false, true]);
    await complete([lessons[1]!.id]);
    expect(await locks()).toEqual([false, false, false]);

    // Een vrije cursus heeft geen slot.
    await prisma.course.update({ where: { id: course.id }, data: { is_sequential: false } });
    const free = await createCourse({ modules: [[5, 5]] });
    await prisma.enrollment.create({ data: { user_id: learnerId, target_type: 'course', target_id: free.course.id, source: 'manual' } });
    expectContract(await get(`/lessons/${free.lessons[1]!.id}`, learner), 'getLesson', 200);
  });
});
