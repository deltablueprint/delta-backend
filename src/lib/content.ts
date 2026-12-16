import type { Prisma } from '@prisma/client';
import type { components } from '../generated/api.js';
import { prisma } from '../db.js';

type S = components['schemas'];
type Tx = Prisma.TransactionClient;

// ---------------------------------------------------------------- slugs

/** "ETF's van nul tot portefeuille" -> "etfs-van-nul-tot-portefeuille" */
export function slugify(text: string): string {
  return (
    text
      .normalize('NFKD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/['’]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 80)
      .replace(/-+$/g, '') || 'cursus'
  );
}

/** Eerste vrije slug: basis, basis-2, basis-3, ... */
export async function freeCourseSlug(tx: Tx, base: string): Promise<string> {
  const taken = new Set(
    (await tx.course.findMany({ where: { slug: { startsWith: base } }, select: { slug: true } })).map((c) => c.slug),
  );
  if (!taken.has(base)) return base;
  for (let i = 2; ; i++) if (!taken.has(`${base}-${i}`)) return `${base}-${i}`;
}

/** Zelfde voor leertrajecten (eigen slugs, los van de cursussen). */
export async function freeProgramSlug(tx: Tx, base: string): Promise<string> {
  const taken = new Set(
    (await tx.learningProgram.findMany({ where: { slug: { startsWith: base } }, select: { slug: true } })).map((c) => c.slug),
  );
  if (!taken.has(base)) return base;
  for (let i = 2; ; i++) if (!taken.has(`${base}-${i}`)) return `${base}-${i}`;
}

// ---------------------------------------------------------------- volgorde

/**
 * Zet een item op `position` (1-gebaseerd) tussen zijn broers en zussen, en nummert
 * de rest opnieuw 1..n zonder gaten. Zonder position komt het achteraan.
 * `siblings` zijn de ids in de huidige volgorde, zonder het item zelf.
 */
export function placeInOrder(siblings: string[], id: string, position?: number): string[] {
  const index = position === undefined ? siblings.length : Math.min(Math.max(position - 1, 0), siblings.length);
  return [...siblings.slice(0, index), id, ...siblings.slice(index)];
}

export async function renumberModules(tx: Tx, courseId: string, order?: string[]) {
  const ids = order ?? (await tx.module.findMany({ where: { course_id: courseId }, orderBy: [{ position: 'asc' }, { created_at: 'asc' }], select: { id: true } })).map((m) => m.id);
  const current = new Map((await tx.module.findMany({ where: { id: { in: ids } }, select: { id: true, position: true } })).map((m) => [m.id, m.position]));
  for (const [i, id] of ids.entries()) {
    if (current.get(id) !== i + 1) await tx.module.update({ where: { id }, data: { position: i + 1 } });
  }
}

export async function renumberLessons(tx: Tx, moduleId: string, order?: string[]) {
  const ids = order ?? (await tx.lesson.findMany({ where: { module_id: moduleId }, orderBy: [{ position: 'asc' }, { created_at: 'asc' }], select: { id: true } })).map((l) => l.id);
  const current = new Map((await tx.lesson.findMany({ where: { id: { in: ids } }, select: { id: true, position: true } })).map((l) => [l.id, l.position]));
  for (const [i, id] of ids.entries()) {
    if (current.get(id) !== i + 1) await tx.lesson.update({ where: { id }, data: { position: i + 1 } });
  }
}

export async function siblingModuleIds(tx: Tx, courseId: string, exceptId?: string) {
  const rows = await tx.module.findMany({
    where: { course_id: courseId, ...(exceptId ? { id: { not: exceptId } } : {}) },
    orderBy: [{ position: 'asc' }, { created_at: 'asc' }],
    select: { id: true },
  });
  return rows.map((r) => r.id);
}

export async function siblingLessonIds(tx: Tx, moduleId: string, exceptId?: string) {
  const rows = await tx.lesson.findMany({
    where: { module_id: moduleId, ...(exceptId ? { id: { not: exceptId } } : {}) },
    orderBy: [{ position: 'asc' }, { created_at: 'asc' }],
    select: { id: true },
  });
  return rows.map((r) => r.id);
}

/** courses.estimated_minutes is de som van de lesduren (readOnly in het contract). */
export async function refreshCourseMinutes(tx: Tx, courseId: string) {
  const sum = await tx.lesson.aggregate({ where: { module: { course_id: courseId } }, _sum: { duration_minutes: true } });
  await tx.course.update({ where: { id: courseId }, data: { estimated_minutes: sum._sum.duration_minutes ?? 0 } });
}

// ---------------------------------------------------------------- beheer: mappers

export const adminCourseInclude = {
  investor_profiles: { select: { investor_profile_id: true } },
  modules: { select: { _count: { select: { lessons: true } } } },
} satisfies Prisma.CourseInclude;

type AdminCourseRow = Prisma.CourseGetPayload<{ include: typeof adminCourseInclude }>;

export function toAdminCourse(c: AdminCourseRow): S['AdminCourse'] {
  return {
    id: c.id,
    title: c.title,
    slug: c.slug,
    subtitle: c.subtitle,
    description: c.description,
    cover_image: c.cover_image,
    level: c.level,
    status: c.status,
    estimated_minutes: c.estimated_minutes,
    module_count: c.modules.length,
    lesson_count: c.modules.reduce((n, m) => n + m._count.lessons, 0),
    published_at: c.published_at?.toISOString() ?? null,
    is_sequential: c.is_sequential,
    investor_profile_ids: c.investor_profiles.map((p) => p.investor_profile_id).sort(),
    created_at: c.created_at.toISOString(),
    updated_at: c.updated_at.toISOString(),
  };
}

export const adminModuleInclude = { _count: { select: { lessons: true } } } satisfies Prisma.ModuleInclude;

export function toAdminModule(m: Prisma.ModuleGetPayload<{ include: typeof adminModuleInclude }>): S['AdminModule'] {
  return {
    id: m.id,
    course_id: m.course_id,
    title: m.title,
    position: m.position,
    drip_days: m.drip_days,
    lesson_count: m._count.lessons,
    created_at: m.created_at.toISOString(),
    updated_at: m.updated_at.toISOString(),
  };
}

export const adminLessonInclude = {
  module: { select: { course_id: true } },
  attachments: { orderBy: { position: 'asc' }, select: { asset_id: true } },
} satisfies Prisma.LessonInclude;

export function toAdminLesson(l: Prisma.LessonGetPayload<{ include: typeof adminLessonInclude }>): S['AdminLesson'] {
  return {
    id: l.id,
    module_id: l.module_id,
    course_id: l.module.course_id,
    title: l.title,
    type: l.type,
    position: l.position,
    duration_minutes: l.duration_minutes,
    is_preview: l.is_preview,
    body: l.body,
    asset_id: l.asset_id,
    attachment_asset_ids: l.attachments.map((a) => a.asset_id),
    tool_code: (l.tool_code as S['ToolCode'] | null) ?? null,
    created_at: l.created_at.toISOString(),
    updated_at: l.updated_at.toISOString(),
  };
}

export const assetInclude = {
  _count: { select: { lessons: true, attachments: true } },
} satisfies Prisma.AssetInclude;

export function toAsset(a: Prisma.AssetGetPayload<{ include: typeof assetInclude }>): S['Asset'] {
  return {
    id: a.id,
    name: a.name,
    type: a.type,
    storage_url: a.storage_url,
    provider: (a.provider as S['Asset']['provider']) ?? null,
    provider_id: a.provider_id,
    duration_seconds: a.duration_seconds,
    transcript: a.transcript,
    used_in_lessons: a._count.lessons + a._count.attachments,
    created_at: a.created_at.toISOString(),
    updated_at: a.updated_at.toISOString(),
  };
}

/**
 * Afspeel-URL voor een video-asset. Zolang er geen videoprovider gekoppeld is, is dit de
 * opgeslagen URL, of de standaard-URL van de provider. Ondertekenen komt met de koppeling.
 */
export function playbackUrl(a: { storage_url: string | null; provider: string | null; provider_id: string | null }): string | null {
  if (a.storage_url) return a.storage_url;
  if (!a.provider_id) return null;
  if (a.provider === 'vimeo') return `https://player.vimeo.com/video/${encodeURIComponent(a.provider_id)}`;
  if (a.provider === 'mux') return `https://stream.mux.com/${encodeURIComponent(a.provider_id)}.m3u8`;
  return null;
}

export async function loadAdminCourse(id: string) {
  return prisma.course.findUnique({ where: { id }, include: adminCourseInclude });
}
