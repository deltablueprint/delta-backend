import type { FastifyRequest } from 'fastify';
import type { Prisma, PrismaClient } from '@prisma/client';
import { prisma } from '../db.js';

export type AuditTargetType = 'user' | 'investor_profile';

/** Velden met persoonsgegevens: in het logboek komt alleen de veldnaam, niet de waarde. */
const PERSONAL_FIELDS = new Set(['email', 'first_name', 'last_name']);

/**
 * Zet een wijziging om naar wat in het logboek mag: gewone velden met hun nieuwe waarde,
 * persoonsgegevens alleen als naam in `fields`.
 */
export function auditChanges(input: Record<string, unknown>): Record<string, unknown> | null {
  const changes: Record<string, unknown> = {};
  const fields: string[] = [];
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined) continue;
    if (PERSONAL_FIELDS.has(key)) fields.push(key);
    else changes[key] = value;
  }
  if (fields.length) changes.fields = fields;
  return Object.keys(changes).length ? changes : null;
}

/**
 * Schrijft een regel in het logboek van beheeracties. Andere beheerroutes kunnen deze
 * functie ook gebruiken; geef dan een eigen action (bv. `course.updated`) en target_type mee.
 */
export async function audit(
  request: FastifyRequest,
  entry: { action: string; target_type: AuditTargetType; target_id: string; changes?: Record<string, unknown> | null },
  db: Prisma.TransactionClient | PrismaClient = prisma,
) {
  await db.auditLog.create({
    data: {
      actor_id: request.currentUser?.id ?? null,
      action: entry.action,
      target_type: entry.target_type,
      target_id: entry.target_id,
      changes: (entry.changes ?? undefined) as Prisma.InputJsonValue | undefined,
      ip: request.ip ?? null,
    },
  });
}
