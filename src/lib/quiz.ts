import type { Prisma, Question, Quiz, QuizAttempt } from '@prisma/client';
import type { components } from '../generated/api.js';
import { prisma } from '../db.js';
import type { FieldError } from './validation.js';

type S = components['schemas'];

/** Wat in quiz_attempts.answers staat: per vraag wat gekozen werd en of het juist was. */
export type StoredAnswer = { question_id: string; selected: number[]; correct: boolean };

export const options = (q: Pick<Question, 'options'>) => q.options as string[];

/** Score in procent, naar beneden afgerond: 100 enkel als alles juist is. */
export function scorePercent(correct: number, total: number): number {
  if (total === 0) return 0;
  return correct >= total ? 100 : Math.floor((correct / total) * 100);
}

/** Juist als precies de juiste antwoorden gekozen zijn, niet meer en niet minder. */
export function isCorrect(selected: number[], correctOptions: number[]): boolean {
  const a = new Set(selected);
  const b = new Set(correctOptions);
  return a.size === b.size && [...a].every((i) => b.has(i));
}

/**
 * Nakijken. `answers` moet al gecontroleerd zijn met answerErrors. Geeft de antwoorden zoals ze
 * bewaard worden en de score.
 */
export function grade(questions: Question[], answers: { question_id: string; selected: number[] }[], passPercent: number) {
  const byQuestion = new Map(answers.map((a) => [a.question_id, a]));
  const stored: StoredAnswer[] = questions.map((q) => {
    const selected = [...new Set(byQuestion.get(q.id)!.selected)].sort((x, y) => x - y);
    return { question_id: q.id, selected, correct: isCorrect(selected, q.correct_options) };
  });
  const correctCount = stored.filter((a) => a.correct).length;
  const score = scorePercent(correctCount, questions.length);
  return { answers: stored, correct_count: correctCount, question_count: questions.length, score_percent: score, passed: score >= passPercent };
}

/** Elke vraag precies één keer, geen onbekende vragen, en enkel bestaande antwoordmogelijkheden. */
export function answerErrors(questions: Question[], answers: { question_id: string; selected: number[] }[]): FieldError[] {
  const errors: FieldError[] = [];
  const byId = new Map(questions.map((q) => [q.id, q]));
  const seen = new Set<string>();
  answers.forEach((a, i) => {
    const q = byId.get(a.question_id);
    if (!q) errors.push({ field: `answers.${i}.question_id`, message: 'Deze vraag hoort niet bij deze quiz.' });
    else if (seen.has(a.question_id)) errors.push({ field: `answers.${i}.question_id`, message: 'Deze vraag is al beantwoord.' });
    else if (a.selected.some((o) => o >= options(q).length))
      errors.push({ field: `answers.${i}.selected`, message: `Kies uit 0 tot ${options(q).length - 1}.` });
    else if (q.type === 'single_choice' && new Set(a.selected).size > 1)
      errors.push({ field: `answers.${i}.selected`, message: 'Bij deze vraag kies je één antwoord.' });
    seen.add(a.question_id);
  });
  const missing = questions.filter((q) => !seen.has(q.id)).length;
  if (missing) errors.push({ field: 'answers', message: `Beantwoord alle vragen (nog ${missing} open).` });
  return errors;
}

/** Controleert de vragen uit AdminQuizInput, bovenop wat het contract al nakijkt. */
export function questionErrors(questions: S['AdminQuizInput']['questions']): FieldError[] {
  const errors: FieldError[] = [];
  const ids = new Set<string>();
  questions.forEach((q, i) => {
    if (!q.body.trim()) errors.push({ field: `questions.${i}.body`, message: 'Mag niet leeg zijn.' });
    q.options.forEach((o, j) => {
      if (!o.trim()) errors.push({ field: `questions.${i}.options.${j}`, message: 'Mag niet leeg zijn.' });
    });
    const correct = new Set(q.correct_options);
    if (q.correct_options.some((c) => c >= q.options.length))
      errors.push({ field: `questions.${i}.correct_options`, message: `Kies uit 0 tot ${q.options.length - 1}.` });
    else if (correct.size !== q.correct_options.length)
      errors.push({ field: `questions.${i}.correct_options`, message: 'Elk antwoord maar één keer.' });
    else if ((q.type ?? 'single_choice') === 'single_choice' && correct.size !== 1)
      errors.push({ field: `questions.${i}.correct_options`, message: 'Een vraag met één antwoord heeft precies één juist antwoord.' });
    if (q.id) {
      if (ids.has(q.id)) errors.push({ field: `questions.${i}.id`, message: 'Deze vraag staat er al in.' });
      ids.add(q.id);
    }
  });
  return errors;
}

export type QuizWithQuestions = Quiz & { questions: Question[] };

export const quizInclude = { questions: { orderBy: { position: 'asc' } } } satisfies Prisma.QuizInclude;

export function toQuizQuestion(q: Question): S['QuizQuestion'] {
  return { id: q.id, position: q.position, type: q.type, body: q.body, options: options(q) };
}

export function toAdminQuiz(quiz: QuizWithQuestions, attemptCount: number): S['AdminQuiz'] {
  return {
    id: quiz.id,
    lesson_id: quiz.lesson_id,
    pass_percent: quiz.pass_percent,
    max_attempts: quiz.max_attempts,
    show_answers: quiz.show_answers,
    questions: quiz.questions.map((q) => ({ ...toQuizQuestion(q), correct_options: q.correct_options, explanation: q.explanation })),
    attempt_count: attemptCount,
    created_at: quiz.created_at.toISOString(),
    updated_at: quiz.updated_at.toISOString(),
  };
}

export const attemptsLeft = (quiz: Pick<Quiz, 'max_attempts'>, used: number) =>
  quiz.max_attempts === null ? null : Math.max(0, quiz.max_attempts - used);

/**
 * Een poging zoals de cursist ze ziet. De juiste antwoorden en uitleg komen uit de huidige vragen,
 * en enkel als de quiz ze toont.
 */
export function toQuizAttempt(attempt: QuizAttempt, quiz: QuizWithQuestions, lessonId: string): S['QuizAttempt'] {
  const questions = new Map(quiz.questions.map((q) => [q.id, q]));
  return {
    id: attempt.id,
    lesson_id: lessonId,
    score_percent: attempt.score_percent,
    passed: attempt.passed,
    correct_count: attempt.correct_count,
    question_count: attempt.question_count,
    submitted_at: attempt.created_at.toISOString(),
    results: (attempt.answers as StoredAnswer[]).map((a) => {
      const q = quiz.show_answers ? questions.get(a.question_id) : undefined;
      return {
        question_id: a.question_id,
        selected: a.selected,
        correct: a.correct,
        correct_options: q ? q.correct_options : null,
        explanation: q ? q.explanation : null,
      };
    }),
  };
}

/**
 * Een quizles met vragen wordt enkel voltooid door te slagen. Zonder quiz (of zonder vragen)
 * werkt "Markeer als voltooid" gewoon.
 */
export async function quizBlocksCompletion(
  lesson: { type: string; quiz: { id: string; _count: { questions: number } } | null },
  userId: string,
): Promise<boolean> {
  if (lesson.type !== 'quiz' || !lesson.quiz || lesson.quiz._count.questions === 0) return false;
  const passed = await prisma.quizAttempt.count({ where: { quiz_id: lesson.quiz.id, user_id: userId, passed: true } });
  return passed === 0;
}
