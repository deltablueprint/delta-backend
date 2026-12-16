import type { Prisma, RoleName } from '@prisma/client';
import type { components } from '../generated/api.js';
import { prisma } from '../db.js';
import { needsConsent } from './consents.js';

type S = components['schemas'];

/** Alles wat nodig is om een gebruiker volgens het contract te tonen. */
export const userInclude = {
  roles: { include: { role: true } },
  profile: { include: { investor_profile: true } },
  consents: { orderBy: { accepted_at: 'desc' } },
} satisfies Prisma.UserInclude;

export type FullUser = Prisma.UserGetPayload<{ include: typeof userInclude }>;

export const normalizeEmail = (email: string) => email.trim().toLowerCase();

/** Hoe een gebruiker kan inloggen (LoginMethod in het contract). */
export function loginMethods(u: { password_hash: string | null; google_sub: string | null }): S['LoginMethod'][] {
  return [...(u.password_hash ? (['password'] as const) : []), ...(u.google_sub ? (['google'] as const) : [])];
}

const ROLE_ORDER: RoleName[] = ['admin', 'instructor', 'support', 'learner'];
const roleNames = (u: FullUser) =>
  u.roles.map((r) => r.role.name).sort((a, b) => ROLE_ORDER.indexOf(a) - ROLE_ORDER.indexOf(b));

export function toProfile(profile: FullUser['profile']): S['UserProfile'] {
  return {
    investor_profile: profile?.investor_profile
      ? {
          id: profile.investor_profile.id,
          code: profile.investor_profile.code,
          name: profile.investor_profile.name,
          description: profile.investor_profile.description,
        }
      : null,
    experience_level: profile?.experience_level ?? 'beginner',
    risk_tolerance: profile?.risk_tolerance ?? null,
    onboarding_answers: (profile?.onboarding_answers as Record<string, unknown> | null) ?? null,
    onboarding_completed_at: profile?.onboarding_completed_at?.toISOString() ?? null,
  };
}

export function toMe(u: FullUser): S['Me'] {
  return {
    id: u.id,
    email: u.email,
    first_name: u.first_name,
    last_name: u.last_name,
    locale: u.locale as S['Locale'],
    roles: roleNames(u),
    profile: toProfile(u.profile),
    needs_consent: needsConsent(u.consents),
    login_methods: loginMethods(u),
  };
}

export function toConsent(c: FullUser['consents'][number]): S['Consent'] {
  return { type: c.type, version: c.version, accepted_at: c.accepted_at.toISOString() };
}

export function toAdminUser(u: FullUser | Omit<FullUser, 'profile' | 'consents'>): S['AdminUser'] {
  return {
    id: u.id,
    email: u.email,
    first_name: u.first_name,
    last_name: u.last_name,
    locale: u.locale as S['Locale'],
    status: u.status,
    roles: roleNames(u as FullUser),
    last_login_at: u.last_login_at?.toISOString() ?? null,
    login_methods: loginMethods(u),
    created_at: u.created_at.toISOString(),
    updated_at: u.updated_at.toISOString(),
  };
}

export function toAdminUserDetail(u: FullUser): S['AdminUserDetail'] {
  return { ...toAdminUser(u), profile: toProfile(u.profile), consents: u.consents.map(toConsent) };
}

/** Rollen koppelen; ontbrekende rijen in `roles` worden aangemaakt (ook zonder seed). */
export async function roleConnections(tx: Prisma.TransactionClient, names: RoleName[]) {
  const roles = await Promise.all(
    [...new Set(names)].map((name) => tx.role.upsert({ where: { name }, update: {}, create: { name } })),
  );
  return roles.map((r) => ({ role_id: r.id }));
}

export function loadUser(id: string) {
  return prisma.user.findUnique({ where: { id }, include: userInclude });
}
