import type { FastifyReply, FastifyRequest } from 'fastify';
import type { FieldError } from './validation.js';
import { problem } from './problem.js';

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type PageQuery = { page?: string; page_size?: string; sort?: string };

/**
 * Leest ?page, ?page_size en ?sort zoals in het contract (Page, PageSize, Sort).
 * Fouten komen in `errors` terecht, zodat de route één 422 kan geven.
 */
export function parsePaging<F extends string>(
  q: PageQuery,
  sortable: readonly F[],
  defaultSort: string,
  errors: FieldError[],
): { page: number; pageSize: number; skip: number; sortField: F; sortDir: 'asc' | 'desc' } {
  const page = q.page === undefined ? 1 : Number(q.page);
  const pageSize = q.page_size === undefined ? 25 : Number(q.page_size);
  if (!Number.isInteger(page) || page < 1) errors.push({ field: 'page', message: 'Geheel getal vanaf 1.' });
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100)
    errors.push({ field: 'page_size', message: 'Geheel getal van 1 tot 100.' });
  const sort = q.sort ?? defaultSort;
  const sortField = sort.replace(/^-/, '') as F;
  if (!sortable.includes(sortField)) errors.push({ field: 'sort', message: `Sorteer op: ${sortable.join(', ')}.` });
  return { page, pageSize, skip: (page - 1) * pageSize, sortField, sortDir: sort.startsWith('-') ? 'desc' : 'asc' };
}

/** Controleert dat een filterparameter een UUID is. */
export function uuidParam(value: string | undefined, field: string, errors: FieldError[]): string | undefined {
  if (value === undefined) return undefined;
  if (!UUID.test(value)) errors.push({ field, message: 'Geen geldige id.' });
  return value;
}

/** Controleert dat een filterparameter een van de toegelaten waarden is. */
export function enumParam<T extends string>(value: string | undefined, allowed: readonly T[], field: string, errors: FieldError[]) {
  if (value === undefined) return undefined;
  if (!allowed.includes(value as T)) errors.push({ field, message: `Kies uit: ${allowed.join(', ')}.` });
  return value as T;
}

/** preHandler: een ongeldige id in het pad is gewoon "niet gevonden", geen databasefout. */
export async function uuidPathParams(request: FastifyRequest, reply: FastifyReply) {
  const params = (request.params ?? {}) as Record<string, string>;
  for (const key of ['id', 'lesson_id']) {
    if (params[key] !== undefined && !UUID.test(params[key])) return problem(reply, 404, 'Niet gevonden.');
  }
}

export const pageMeta = (page: number, pageSize: number, total: number) => ({ page, page_size: pageSize, total });
