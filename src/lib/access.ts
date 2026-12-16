import type { FastifyReply, FastifyRequest } from 'fastify';
import type { RoleName } from '@prisma/client';
import type { components } from '../generated/api.js';
import { prisma } from '../db.js';
import { authenticate } from './auth.js';

type S = components['schemas'];

/** Rollen die alle content mogen zien, ook concepten, zonder inschrijving en zonder drip. */
export const STAFF_ROLES: RoleName[] = ['admin', 'instructor'];

/** preHandler voor endpoints die met én zonder login werken: met een token moet het geldig zijn. */
export async function optionalAuthenticate(request: FastifyRequest, reply: FastifyReply) {
  if (request.headers.authorization) return authenticate(request, reply);
}

type CourseAccess = { enrollment_id: string; expires_at: Date | null; started_at: Date };

/**
 * Wat een gebruiker mag zien. Toegang tot een cursus komt van een actieve inschrijving
 * op die cursus, of op een leertraject waar de cursus in zit. Een inschrijving telt als
 * status = active en expires_at leeg of in de toekomst.
 */
export class Access {
  private constructor(
    readonly userId: string | null,
    readonly staff: boolean,
    private courses: Map<string, CourseAccess>,
    private programs: Map<string, CourseAccess> = new Map(),
  ) {}

  static anonymous() {
    return new Access(null, false, new Map());
  }

  static async forRequest(request: FastifyRequest): Promise<Access> {
    const user = request.currentUser;
    if (!user) return Access.anonymous();
    return Access.forUser(user.id, user.roles);
  }

  static async forUser(userId: string, roles: RoleName[]): Promise<Access> {
    const now = new Date();
    const enrollments = await prisma.enrollment.findMany({
      where: { user_id: userId, status: 'active', OR: [{ expires_at: null }, { expires_at: { gt: now } }] },
      orderBy: { started_at: 'asc' },
    });
    const programIds = enrollments.filter((e) => e.target_type === 'program').map((e) => e.target_id);
    const items = programIds.length
      ? await prisma.programItem.findMany({ where: { program_id: { in: programIds } }, select: { program_id: true, course_id: true } })
      : [];

    const courses = new Map<string, CourseAccess>();
    const programs = new Map<string, CourseAccess>();
    const add = (map: Map<string, CourseAccess>, id: string, e: (typeof enrollments)[number]) => {
      const cur = map.get(id);
      if (!cur) {
        map.set(id, { enrollment_id: e.id, expires_at: e.expires_at, started_at: e.started_at });
        return;
      }
      // De vroegste start telt voor drip; de langst geldige inschrijving wordt getoond.
      const startedAt = e.started_at < cur.started_at ? e.started_at : cur.started_at;
      const longer = cur.expires_at !== null && (e.expires_at === null || e.expires_at > cur.expires_at);
      map.set(id, longer ? { enrollment_id: e.id, expires_at: e.expires_at, started_at: startedAt } : { ...cur, started_at: startedAt });
    };
    for (const e of enrollments) {
      if (e.target_type === 'course') add(courses, e.target_id, e);
      else {
        add(programs, e.target_id, e);
        for (const item of items) if (item.program_id === e.target_id) add(courses, item.course_id, e);
      }
    }
    return new Access(userId, roles.some((r) => STAFF_ROLES.includes(r)), courses, programs);
  }

  hasCourse(courseId: string): boolean {
    return this.staff || this.courses.has(courseId);
  }

  info(courseId: string): S['AccessInfo'] {
    const a = this.courses.get(courseId);
    if (a) return { has_access: true, enrollment_id: a.enrollment_id, expires_at: a.expires_at?.toISOString() ?? null };
    return { has_access: this.staff, enrollment_id: null, expires_at: null };
  }

  hasProgram(programId: string): boolean {
    return this.staff || this.programs.has(programId);
  }

  /** Toegang tot een leertraject: enkel via een inschrijving op het traject zelf. */
  programInfo(programId: string): S['AccessInfo'] {
    const a = this.programs.get(programId);
    if (a) return { has_access: true, enrollment_id: a.enrollment_id, expires_at: a.expires_at?.toISOString() ?? null };
    return { has_access: this.staff, enrollment_id: null, expires_at: null };
  }

  /** De leertrajecten met een actieve inschrijving, met de start van die inschrijving. */
  enrolledPrograms(): { program_id: string; started_at: Date }[] {
    return [...this.programs.entries()].map(([program_id, a]) => ({ program_id, started_at: a.started_at }));
  }

  /**
   * Wanneer een module opengaat door drip (drip_days na de start van de inschrijving).
   * null als ze al open is, of als drip niet van toepassing is.
   */
  moduleAvailableAt(courseId: string, dripDays: number | null, now = new Date()): Date | null {
    if (this.staff || !dripDays) return null;
    const a = this.courses.get(courseId);
    if (!a) return null;
    const at = new Date(a.started_at.getTime() + dripDays * 86_400_000);
    return at > now ? at : null;
  }

  /** Mag deze les geopend worden? Inkijklessen altijd; anders toegang tot de cursus en geen drip. */
  lessonLocked(courseId: string, lesson: { is_preview: boolean }, dripDays: number | null): boolean {
    if (this.staff || lesson.is_preview) return false;
    if (!this.courses.has(courseId)) return true;
    return this.moduleAvailableAt(courseId, dripDays) !== null;
  }
}
