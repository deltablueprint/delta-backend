import type { FastifyPluginAsync } from 'fastify';
import type { Prisma } from '@prisma/client';
import type { components } from '../generated/api.js';
import { prisma } from '../db.js';
import { Access, optionalAuthenticate } from '../lib/access.js';
import { uuidParam } from '../lib/listing.js';
import { problem } from '../lib/problem.js';
import { UserProgress } from '../lib/progress.js';
import { validationProblem, type FieldError } from '../lib/validation.js';
import { outlineInclude, toCourseSummary, visible } from './learning.js';

type S = components['schemas'];

export const programInclude = {
  items: { orderBy: { position: 'asc' }, include: { course: { include: outlineInclude } } },
} satisfies Prisma.LearningProgramInclude;

export type ProgramRow = Prisma.LearningProgramGetPayload<{ include: typeof programInclude }>;

/** Mag deze gebruiker het traject zien? Zoals bij cursussen: gepubliceerd, gearchiveerd met toegang, concept enkel voor staff. */
export function programVisible(program: { id: string; status: string }, access: Access) {
  if (program.status === 'published') return true;
  if (program.status === 'archived') return access.hasProgram(program.id);
  return access.staff;
}

/**
 * De items die de cursist ziet: dezelfde regel als in de cursuscatalogus. Een cursus die terug
 * naar concept gaat valt weg; een gearchiveerde blijft voor wie toegang heeft (ook via dit traject).
 */
function visibleItems(program: ProgramRow, access: Access) {
  return program.items.filter((i) => visible(i.course, access));
}

/**
 * Welke items open zijn. Een cursus die al gestart is, blijft open. Met unlock_after opent een item
 * als die cursus af is; anders, bij is_sequential, als alle vorige verplichte items af zijn.
 * Enkel informatief voor de frontend: lessen openen hangt af van de inschrijving, niet van deze volgorde.
 */
export function unlockedItems(program: ProgramRow, items: ProgramRow['items'], progress: UserProgress): Map<string, boolean> {
  const done = (courseId: string) => progress.percent(courseId) === 100;
  const courseOfItem = new Map(program.items.map((i) => [i.id, i.course_id]));
  const result = new Map<string, boolean>();
  items.forEach((item, index) => {
    let open: boolean;
    if (progress.percent(item.course_id) !== null) open = true;
    else if (item.unlock_after_item_id && courseOfItem.has(item.unlock_after_item_id))
      open = done(courseOfItem.get(item.unlock_after_item_id)!);
    else if (program.is_sequential) open = items.slice(0, index).every((prev) => !prev.is_required || done(prev.course_id));
    else open = true;
    result.set(item.id, open);
  });
  return result;
}

/**
 * Voortgang in een traject: het gemiddelde van de verplichte cursussen (alle cursussen als er geen
 * verplichte zijn), naar beneden afgerond, zodat 100 enkel kan als alles af is. null zolang
 * geen enkele cursus gestart is.
 */
export function programPercent(items: ProgramRow['items'], progress: UserProgress): number | null {
  if (!items.some((i) => progress.percent(i.course_id) !== null)) return null;
  const counted = items.some((i) => i.is_required) ? items.filter((i) => i.is_required) : items;
  if (!counted.length) return null;
  const sum = counted.reduce((n, i) => n + (progress.percent(i.course_id) ?? 0), 0);
  return Math.floor(sum / counted.length);
}

export function toProgramSummary(p: ProgramRow, access: Access, progress: UserProgress): S['ProgramSummary'] {
  const items = visibleItems(p, access);
  return {
    id: p.id,
    slug: p.slug,
    title: p.title,
    description: p.description,
    cover_image: p.cover_image,
    investor_profile_id: p.investor_profile_id,
    is_sequential: p.is_sequential,
    course_count: items.length,
    access: access.programInfo(p.id),
    percent_complete: programPercent(items, progress),
  };
}

export function toProgramDetail(p: ProgramRow, access: Access, progress: UserProgress): S['ProgramDetail'] {
  const items = visibleItems(p, access);
  const unlocked = unlockedItems(p, items, progress);
  return {
    ...toProgramSummary(p, access, progress),
    items: items.map((item, i) => ({
      position: i + 1,
      is_required: item.is_required,
      unlocked: unlocked.get(item.id)!,
      course: toCourseSummary(item.course, access, progress),
    })),
  };
}

const courseIdsOf = (programs: ProgramRow[]) => [...new Set(programs.flatMap((p) => p.items.map((i) => i.course_id)))];

/** Leertrajecten in de catalogus, met en zonder login. */
export const programRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: { investor_profile_id?: string } }>(
    '/catalog/programs',
    { preHandler: optionalAuthenticate },
    async (request, reply) => {
      const errors: FieldError[] = [];
      const profileId = uuidParam(request.query.investor_profile_id, 'investor_profile_id', errors);
      if (errors.length) return validationProblem(reply, errors);
      const programs = await prisma.learningProgram.findMany({
        where: { status: 'published', ...(profileId ? { investor_profile_id: profileId } : {}) },
        orderBy: [{ published_at: 'asc' }, { title: 'asc' }],
        include: programInclude,
      });
      const [access, progress] = await Promise.all([
        Access.forRequest(request),
        UserProgress.load(request.currentUser?.id ?? null, courseIdsOf(programs)),
      ]);
      return { data: programs.map((p) => toProgramSummary(p, access, progress)) };
    },
  );

  app.get<{ Params: { slug: string } }>('/catalog/programs/:slug', { preHandler: optionalAuthenticate }, async (request, reply) => {
    const program = await prisma.learningProgram.findUnique({ where: { slug: request.params.slug }, include: programInclude });
    const access = await Access.forRequest(request);
    if (!program || !programVisible(program, access)) return problem(reply, 404, 'Leertraject niet gevonden.');
    const progress = await UserProgress.load(request.currentUser?.id ?? null, courseIdsOf([program]));
    return toProgramDetail(program, access, progress);
  });
};
