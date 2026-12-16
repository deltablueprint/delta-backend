import { beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../src/db.js';
import { grade, isCorrect, scorePercent } from '../src/lib/quiz.js';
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
  learner = bearer((await login(app, 'lotte@example.com')).access_token);
});

const req = (method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE') => (url: string, payload?: object, headers = admin) =>
  app.inject({ method, url: `/v1${url}`, headers, ...(payload ? { payload } : {}) });
const get = (url: string, headers = admin) => req('GET')(url, undefined, headers);
const post = req('POST');
const put = req('PUT');
const del = (url: string, headers = admin) => req('DELETE')(url, undefined, headers);

const QUESTIONS = [
  {
    body: 'Wat betekent een TER van 0,20%?',
    options: ['Jaarlijkse kosten van 0,20%', 'Eenmalige instapkost', 'Afwijking van de index'],
    correct_options: [0],
    explanation: 'De Total Expense Ratio is de jaarlijkse beheerkost.',
  },
  { body: 'Welke zijn ETF-kosten?', type: 'multiple_choice', options: ['TER', 'Spread', 'Rente op je spaarboek'], correct_options: [0, 1] },
  { body: 'Een ETF volgt een index.', options: ['Juist', 'Fout'], correct_options: [0] },
];

/** Cursus met een tekstles, een quizles en nog een tekstles; de quiz is ingesteld via de API. */
async function courseWithQuiz(opts: { is_sequential?: boolean; quiz?: object } = {}) {
  const { course, lessons } = await createCourse({ modules: [[5, 5, 5]] });
  const quizLesson = lessons[1]!;
  await prisma.lesson.update({ where: { id: quizLesson.id }, data: { type: 'quiz', title: 'Quiz ETF-basis' } });
  if (opts.is_sequential) await prisma.course.update({ where: { id: course.id }, data: { is_sequential: true } });
  const quiz = expectContract(await put(`/admin/lessons/${quizLesson.id}/quiz`, { questions: QUESTIONS, ...opts.quiz }), 'adminReplaceQuiz', 200);
  await enroll(learnerId, course.id);
  return { course, lessons, quizLesson, quiz };
}

const answers = (quiz: { questions: { id: string }[] }, picks: number[][]) =>
  ({ answers: quiz.questions.map((q, i) => ({ question_id: q.id, selected: picks[i]! })) });
const submit = (lessonId: string, body: object, headers = learner) => post(`/lessons/${lessonId}/quiz/attempts`, body, headers);

describe('nakijken', () => {
  it('telt een vraag met meerdere antwoorden enkel juist als precies die gekozen zijn', () => {
    expect(isCorrect([0, 1], [1, 0])).toBe(true);
    expect(isCorrect([0], [0, 1])).toBe(false);
    expect(isCorrect([0, 1, 2], [0, 1])).toBe(false);
    expect([scorePercent(2, 3), scorePercent(3, 3), scorePercent(0, 0)]).toEqual([66, 100, 0]);
  });

  it('slaagt vanaf de slaagscore', () => {
    const qs = [1, 2, 3].map((n) => ({ id: `q${n}`, correct_options: [0] })) as never[];
    const pick = (n: number) => [0, 1, 2].map((i) => ({ question_id: `q${i + 1}`, selected: [i < n ? 0 : 1] }));
    expect(grade(qs, pick(2), 66)).toMatchObject({ score_percent: 66, passed: true, correct_count: 2 });
    expect(grade(qs, pick(2), 67)).toMatchObject({ passed: false });
  });
});

describe('beheer: quiz opstellen', () => {
  it('maakt een quiz met standaardinstellingen en houdt vragen met id', async () => {
    const { quizLesson, quiz } = await courseWithQuiz();
    expect(quiz).toMatchObject({ lesson_id: quizLesson.id, pass_percent: 70, max_attempts: 3, show_answers: true, attempt_count: 0 });
    expect(quiz.questions.map((q: { position: number; type: string }) => [q.position, q.type])).toEqual([
      [1, 'single_choice'],
      [2, 'multiple_choice'],
      [3, 'single_choice'],
    ]);

    // Volgorde omdraaien, de middelste vraag weg, een nieuwe erbij, instellingen wijzigen.
    const [q1, , q3] = quiz.questions;
    const res = expectContract(
      await put(`/admin/lessons/${quizLesson.id}/quiz`, {
        pass_percent: 80,
        max_attempts: null,
        questions: [{ ...QUESTIONS[2], id: q3.id }, { ...QUESTIONS[0], id: q1.id, body: 'Aangepast' }, { body: 'Nieuw', options: ['a', 'b'], correct_options: [1] }],
      }),
      'adminReplaceQuiz',
      200,
    );
    expect(res).toMatchObject({ id: quiz.id, pass_percent: 80, max_attempts: null, show_answers: true });
    expect(res.questions.map((q: { id: string; body: string }) => [q.id, q.body])).toEqual([
      [q3.id, QUESTIONS[2]!.body],
      [q1.id, 'Aangepast'],
      [expect.any(String), 'Nieuw'],
    ]);
    expectContract(await get(`/admin/lessons/${quizLesson.id}/quiz`), 'adminGetQuiz', 200);
  });

  it('valideert de vragen', async () => {
    const { lessons, quizLesson } = await courseWithQuiz();
    const bad = async (questions: object[], field: string) => {
      const res = expectContract(await put(`/admin/lessons/${quizLesson.id}/quiz`, { questions }), 'adminReplaceQuiz', 422);
      expect(res.errors.map((e: { field: string }) => e.field)).toContain(field);
    };
    await bad([], 'questions');
    await bad([{ body: 'x', options: ['a'], correct_options: [0] }], 'questions.0.options');
    await bad([{ body: 'x', options: ['a', 'b'], correct_options: [2] }], 'questions.0.correct_options');
    await bad([{ body: 'x', options: ['a', 'b'], correct_options: [0, 1] }], 'questions.0.correct_options');
    await bad([{ body: ' ', options: ['a', 'b'], correct_options: [0] }], 'questions.0.body');
    await bad([{ id: '00000000-0000-4000-8000-000000000000', body: 'x', options: ['a', 'b'], correct_options: [0] }], 'questions.0.id');
    // Een tekstles kan geen quiz hebben.
    const res = expectContract(await put(`/admin/lessons/${lessons[0]!.id}/quiz`, { questions: QUESTIONS }), 'adminReplaceQuiz', 422);
    expect(res.errors[0].field).toBe('lesson');
    expectContract(await put('/admin/lessons/00000000-0000-4000-8000-000000000000/quiz', { questions: QUESTIONS }), 'adminReplaceQuiz', 404);
  });

  it('is enkel voor admin en instructor', async () => {
    const { quizLesson } = await courseWithQuiz();
    expect((await get(`/admin/lessons/${quizLesson.id}/quiz`, learner)).statusCode).toBe(403);
    await createUser({ email: 'support@example.com', roles: ['support'] });
    const support = bearer((await login(app, 'support@example.com')).access_token);
    expect((await put(`/admin/lessons/${quizLesson.id}/quiz`, { questions: QUESTIONS }, support)).statusCode).toBe(403);
    expect((await get('/admin/quiz-attempts', support)).statusCode).toBe(200);
  });

  it('verwijdert de quiz met de pogingen', async () => {
    const { quizLesson, quiz } = await courseWithQuiz();
    await submit(quizLesson.id, answers(quiz, [[0], [0, 1], [0]]));
    expect((await del(`/admin/lessons/${quizLesson.id}/quiz`)).statusCode).toBe(204);
    expect(await prisma.quizAttempt.count()).toBe(0);
    expectContract(await get(`/admin/lessons/${quizLesson.id}/quiz`), 'adminGetQuiz', 404);
    expect((await del(`/admin/lessons/${quizLesson.id}/quiz`)).statusCode).toBe(404);
  });
});

describe('cursist: quiz maken', () => {
  it('toont de vragen zonder de juiste antwoorden, en quiz_id in de les', async () => {
    const { quizLesson, quiz } = await courseWithQuiz();
    const lesson = expectContract(await get(`/lessons/${quizLesson.id}`, learner), 'getLesson', 200);
    expect(lesson.quiz_id).toBe(quiz.id);
    const res = expectContract(await get(`/lessons/${quizLesson.id}/quiz`, learner), 'getLessonQuiz', 200);
    expect(res).toMatchObject({ pass_percent: 70, max_attempts: 3, attempts_used: 0, attempts_left: 3, best_score: null, passed: false });
    expect(JSON.stringify(res)).not.toContain('correct_options');
    expect(JSON.stringify(res)).not.toContain('Total Expense Ratio');
  });

  it('geslaagd: voltooit de les en de cursusvoortgang volgt', async () => {
    const { quizLesson, quiz, course } = await courseWithQuiz();
    const res = expectContract(await submit(quizLesson.id, answers(quiz, [[0], [1, 0], [1]])), 'submitQuizAttempt', 201);
    expect(res).toMatchObject({ score_percent: 66, passed: false, correct_count: 2, question_count: 3, attempts_left: 2 });
    expect(res.course).toMatchObject({ course_id: course.id, percent_complete: 0, last_lesson_id: quizLesson.id });
    expect(res.results[1]).toEqual({
      question_id: quiz.questions[1].id,
      selected: [0, 1],
      correct: true,
      correct_options: [0, 1],
      explanation: null,
    });
    expect(res.results[2]).toMatchObject({ correct: false, correct_options: [0] });

    const ok = expectContract(await submit(quizLesson.id, answers(quiz, [[0], [0, 1], [0]])), 'submitQuizAttempt', 201);
    expect(ok).toMatchObject({ score_percent: 100, passed: true, attempts_left: 1 });
    expect(ok.course.percent_complete).toBe(33);
    const lp = await prisma.lessonProgress.findUniqueOrThrow({ where: { user_id_lesson_id: { user_id: learnerId, lesson_id: quizLesson.id } } });
    expect(lp.status).toBe('completed');

    const state = expectContract(await get(`/lessons/${quizLesson.id}/quiz`, learner), 'getLessonQuiz', 200);
    expect(state).toMatchObject({ attempts_used: 2, attempts_left: 1, best_score: 100, passed: true });
    const list = expectContract(await get(`/lessons/${quizLesson.id}/quiz/attempts`, learner), 'listMyQuizAttempts', 200);
    expect(list.data.map((a: { score_percent: number }) => a.score_percent)).toEqual([100, 66]);
  });

  it('weigert na het maximum aantal pogingen, tot support er een wist', async () => {
    const { quizLesson, quiz } = await courseWithQuiz({ quiz: { max_attempts: 1 } });
    expectContract(await submit(quizLesson.id, answers(quiz, [[1], [0], [1]])), 'submitQuizAttempt', 201);
    expectContract(await submit(quizLesson.id, answers(quiz, [[0], [0, 1], [0]])), 'submitQuizAttempt', 409);

    const attempts = expectContract(await get(`/admin/quiz-attempts?user_id=${learnerId}`), 'adminListQuizAttempts', 200);
    expect(attempts.data).toHaveLength(1);
    expect(attempts.data[0]).toMatchObject({ lesson_title: 'Quiz ETF-basis', score_percent: 0, passed: false });
    expect((await del(`/admin/quiz-attempts/${attempts.data[0].id}`)).statusCode).toBe(204);
    expectContract(await submit(quizLesson.id, answers(quiz, [[0], [0, 1], [0]])), 'submitQuizAttempt', 201);
  });

  it('toont geen antwoorden als show_answers uit staat', async () => {
    const { quizLesson, quiz } = await courseWithQuiz({ quiz: { show_answers: false } });
    const res = expectContract(await submit(quizLesson.id, answers(quiz, [[1], [0], [0]])), 'submitQuizAttempt', 201);
    expect(res.results.map((r: { correct: boolean; correct_options: unknown }) => [r.correct, r.correct_options])).toEqual([
      [false, null],
      [false, null],
      [true, null],
    ]);
  });

  it('valideert de antwoorden', async () => {
    const { quizLesson, quiz } = await courseWithQuiz();
    const fields = async (body: object) =>
      expectContract(await submit(quizLesson.id, body), 'submitQuizAttempt', 422).errors.map((e: { field: string }) => e.field);
    expect(await fields({ answers: [{ question_id: quiz.questions[0].id, selected: [0] }] })).toEqual(['answers']);
    expect(await fields(answers(quiz, [[0, 1], [0], [0]]))).toEqual(['answers.0.selected']);
    expect(await fields(answers(quiz, [[5], [0], [0]]))).toEqual(['answers.0.selected']);
    expect(await fields(answers(quiz, [[], [0], [0]]))).toEqual(['answers.0.selected']);
    expect(await prisma.quizAttempt.count()).toBe(0);
  });

  it('een quizles kan niet met de hand voltooid worden, tot de cursist slaagt', async () => {
    const { quizLesson, quiz } = await courseWithQuiz();
    const done = (headers = learner) => put(`/lessons/${quizLesson.id}/progress`, { status: 'completed' }, headers);
    expectContract(await done(), 'updateLessonProgress', 409);
    expectContract(await done(admin), 'updateLessonProgress', 200);
    await submit(quizLesson.id, answers(quiz, [[0], [0, 1], [0]]));
    await put(`/lessons/${quizLesson.id}/progress`, { status: 'started' }, learner);
    expectContract(await done(), 'updateLessonProgress', 200);
  });

  it('in een sequentiële cursus opent de volgende les pas na het slagen', async () => {
    const { lessons, quizLesson, quiz } = await courseWithQuiz({ is_sequential: true });
    await put(`/lessons/${lessons[0]!.id}/progress`, { status: 'completed' }, learner);
    expect((await get(`/lessons/${lessons[2]!.id}`, learner)).statusCode).toBe(403);
    await submit(quizLesson.id, answers(quiz, [[1], [0], [1]]));
    expect((await get(`/lessons/${lessons[2]!.id}`, learner)).statusCode).toBe(403);
    await submit(quizLesson.id, answers(quiz, [[0], [0, 1], [0]]));
    expect((await get(`/lessons/${lessons[2]!.id}`, learner)).statusCode).toBe(200);
  });

  it('403 zonder toegang en 404 voor een les zonder quiz', async () => {
    const { quizLesson, lessons } = await courseWithQuiz();
    await createUser({ email: 'ander@example.com' });
    const other = bearer((await login(app, 'ander@example.com')).access_token);
    expectContract(await get(`/lessons/${quizLesson.id}/quiz`, other), 'getLessonQuiz', 403);
    expectContract(await submit(quizLesson.id, { answers: [] }, other), 'submitQuizAttempt', 403);
    expectContract(await get(`/lessons/${lessons[0]!.id}/quiz`, learner), 'getLessonQuiz', 404);
    expect((await get(`/lessons/${quizLesson.id}/quiz`, {})).statusCode).toBe(401);
  });
});
