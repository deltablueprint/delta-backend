import { beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../src/db.js';
import { newCertificateCode, normalizeCode } from '../src/lib/certificates.js';
import { bearer, createCourse, createUser, enroll, expectContract, login, resetDb, setupApp } from './helpers.js';

const { app } = await setupApp();
let admin: Record<string, string>;
let learner: Record<string, string>;
let learnerId: string;

beforeEach(async () => {
  await resetDb();
  await createUser({ email: 'admin@example.com', roles: ['admin'] });
  admin = bearer((await login(app, 'admin@example.com')).access_token);
  learnerId = (await createUser({ email: 'lotte@example.com' })).id;
  await prisma.user.update({ where: { id: learnerId }, data: { first_name: 'Zoë', last_name: 'Dziędzic' } });
  learner = bearer((await login(app, 'lotte@example.com')).access_token);
});

const get = (url: string, headers: Record<string, string> = learner) => app.inject({ method: 'GET', url: `/v1${url}`, headers });
const complete = async (lessonIds: string[], headers = learner) => {
  for (const id of lessonIds)
    expect((await app.inject({ method: 'PUT', url: `/v1/lessons/${id}/progress`, headers, payload: { status: 'completed' } })).statusCode).toBe(200);
};
const myCertificates = async () => expectContract(await get('/me/certificates'), 'listMyCertificates', 200).data;

async function program(courseIds: string[], opts: { required?: boolean[] } = {}) {
  return prisma.learningProgram.create({
    data: {
      title: 'Leertraject kapitaal opbouwen',
      slug: `traject-${Math.random().toString(36).slice(2)}`,
      description: '',
      status: 'published',
      is_sequential: false,
      items: { create: courseIds.map((course_id, i) => ({ course_id, position: i + 1, is_required: opts.required?.[i] ?? true })) },
    },
  });
}

describe('verificatiecode', () => {
  it('heeft 12 tekens zonder verwarrende letters, en leest ook slordig ingetypte codes', () => {
    const code = newCertificateCode();
    expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
    expect(normalizeCode(code.toLowerCase().replace(/-/g, ' '))).toBe(code);
    expect(normalizeCode('7k3m-9qx2-hd4p')).toBe('7K3M-9QX2-HD4P');
    expect(normalizeCode('7K3M9QX2HDOP')).toBe('7K3M-9QX2-HD0P');
  });
});

describe('certificaten', () => {
  it('reikt een certificaat uit zodra een cursus af is, en houdt het als de cursus groeit', async () => {
    const { course, lessons, modules } = await createCourse({ modules: [[5, 5]] });
    await enroll(learnerId, course.id);
    await complete([lessons[0]!.id]);
    expect(await myCertificates()).toEqual([]);
    await complete([lessons[1]!.id]);

    const [cert] = await myCertificates();
    expect(cert).toMatchObject({ target_type: 'course', target_id: course.id, title: course.title, recipient_name: 'Zoë Dziędzic', revoked_at: null });
    expect(cert.verify_url).toBe(`https://deltablueprint.nl/certificaat/${cert.code}`);

    // Nieuwe les: de cursus zakt onder 100%, het certificaat blijft. Opnieuw afwerken geeft geen tweede.
    const extra = await prisma.lesson.create({ data: { module_id: modules[0]!.id, title: 'Nieuw', type: 'text', position: 3 } });
    expectContract(await app.inject({ method: 'PATCH', url: `/v1/admin/lessons/${extra.id}`, headers: admin, payload: { title: 'Nieuw!' } }), 'adminUpdateLesson', 200);
    await complete([extra.id]);
    expect(await myCertificates()).toHaveLength(1);
  });

  it('reikt een certificaat uit voor een afgewerkt leertraject (verplichte cursussen)', async () => {
    const a = await createCourse({ modules: [[5]] });
    const b = await createCourse({ modules: [[5]] });
    const optional = await createCourse({ modules: [[5]] });
    const p = await program([a.course.id, b.course.id, optional.course.id], { required: [true, true, false] });
    await prisma.enrollment.create({ data: { user_id: learnerId, target_type: 'program', target_id: p.id, source: 'manual' } });

    await complete([a.lessons[0]!.id]);
    expect((await myCertificates()).map((c: { target_type: string }) => c.target_type)).toEqual(['course']);
    await complete([b.lessons[0]!.id]);
    const certs = await myCertificates();
    expect(certs.map((c: { target_type: string }) => c.target_type).sort()).toEqual(['course', 'course', 'program']);
    expect(certs.find((c: { target_type: string }) => c.target_type === 'program')).toMatchObject({ target_id: p.id, title: p.title });
  });

  it('haalt certificaten in voor cursussen die al af waren', async () => {
    const { course } = await createCourse({ modules: [[5]] });
    await prisma.courseProgress.create({ data: { user_id: learnerId, course_id: course.id, percent_complete: 100, completed_at: new Date() } });
    expect(await myCertificates()).toHaveLength(1);
    expect(await myCertificates()).toHaveLength(1);
  });

  it('verifieert publiek met de code en geeft een pdf', async () => {
    const { course, lessons } = await createCourse({ modules: [[5]] });
    await enroll(learnerId, course.id);
    await complete([lessons[0]!.id]);
    const [cert] = await myCertificates();

    const verified = expectContract(await get(`/certificates/${cert.code.toLowerCase()}`, {}), 'verifyCertificate', 200);
    expect(verified).toEqual({
      code: cert.code,
      status: 'valid',
      recipient_name: 'Zoë Dziędzic',
      title: course.title,
      target_type: 'course',
      issued_at: cert.issued_at,
      revoked_at: null,
    });
    const pdf = await get(`/certificates/${cert.code}/pdf`, {});
    expect(pdf.statusCode).toBe(200);
    expect(pdf.headers['content-type']).toBe('application/pdf');
    expect(pdf.rawPayload.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pdf.rawPayload.length).toBeGreaterThan(1000);

    expectContract(await get('/certificates/AAAA-BBBB-CCCC', {}), 'verifyCertificate', 404);
  });

  it('beheer: lijst, zoeken en intrekken', async () => {
    const { course, lessons } = await createCourse({ modules: [[5]] });
    await enroll(learnerId, course.id);
    await complete([lessons[0]!.id]);

    const list = expectContract(await get('/admin/certificates?q=dzi', admin), 'adminListCertificates', 200);
    expect(list.meta.total).toBe(1);
    expect(list.data[0]).toMatchObject({ user_id: learnerId, target_id: course.id });
    expect(expectContract(await get('/admin/certificates?q=niemand', admin), 'adminListCertificates', 200).meta.total).toBe(0);
    const id = list.data[0].id;
    const code = list.data[0].code;

    expect((await app.inject({ method: 'PATCH', url: `/v1/admin/certificates/${id}`, headers: learner, payload: { revoked: true } })).statusCode).toBe(403);
    const revoked = expectContract(
      await app.inject({ method: 'PATCH', url: `/v1/admin/certificates/${id}`, headers: admin, payload: { revoked: true } }),
      'adminUpdateCertificate',
      200,
    );
    expect(revoked.revoked_at).not.toBeNull();
    expect(expectContract(await get(`/certificates/${code}`, {}), 'verifyCertificate', 200).status).toBe('revoked');
    expect((await get(`/certificates/${code}/pdf`, {})).statusCode).toBe(404);
    expect(expectContract(await get('/admin/certificates?revoked=true', admin), 'adminListCertificates', 200).meta.total).toBe(1);

    const back = expectContract(
      await app.inject({ method: 'PATCH', url: `/v1/admin/certificates/${id}`, headers: admin, payload: { revoked: false } }),
      'adminUpdateCertificate',
      200,
    );
    expect(back.revoked_at).toBeNull();
    expectContract(
      await app.inject({ method: 'PATCH', url: `/v1/admin/certificates/${id}`, headers: admin, payload: {} }),
      'adminUpdateCertificate',
      422,
    );
  });
});
