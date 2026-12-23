import fp from 'fastify-plugin';
import jwt from '@fastify/jwt';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { RoleName } from '@prisma/client';
import { config } from '../config.js';
import { prisma } from '../db.js';
import { problem } from './problem.js';
import { newOpaqueToken, sha256 } from './passwords.js';

export type AccessClaims = { sub: string; sid: string; roles: RoleName[] };
export type CurrentUser = { id: string; sessionId: string; roles: RoleName[] };

declare module '@fastify/jwt' {
  interface FastifyJWT {
    payload: AccessClaims;
    user: AccessClaims;
  }
}

declare module 'fastify' {
  interface FastifyRequest {
    currentUser: CurrentUser;
  }
  interface FastifyInstance {
    mailer: import('./mailer.js').Mailer;
    /** De gekoppelde videoprovider, of null als er geen ingesteld is. */
    video: import('./video/provider.js').VideoProvider | null;
    /** null als GOOGLE_CLIENT_ID niet gezet is. */
    googleVerifier: import('./google.js').GoogleVerifier | null;
    /** null als STRIPE_SECRET_KEY of STRIPE_WEBHOOK_SECRET niet gezet is. */
    stripe: import('./billing/stripe.js').StripeGateway | null;
    /** null als JORTT_CLIENT_ID of JORTT_CLIENT_SECRET niet gezet is. */
    jortt: import('./billing/jortt.js').JorttClient | null;
  }
}

/**
 * Login met korte JWT (access token) en lange, roterende refresh token.
 * Elke refresh token is een "sessie" (rij in refresh_tokens). De access token draagt
 * het id van die sessie (sid), zodat uitloggen precies die sessie intrekt.
 */
export const authPlugin = fp(async (app) => {
  await app.register(jwt, { secret: config.jwtSecret, sign: { expiresIn: config.accessTokenTtl } });
  app.decorateRequest('currentUser', null as unknown as CurrentUser);
});

/** preHandler: vereist een geldige access token van een actieve gebruiker. */
export async function authenticate(request: FastifyRequest, reply: FastifyReply) {
  let claims: AccessClaims;
  try {
    claims = await request.jwtVerify<AccessClaims>();
  } catch {
    return problem(reply, 401, 'Niet ingelogd of token verlopen.');
  }
  // Rollen en status komen uit de database, zodat blokkeren of een rol afnemen meteen werkt.
  const user = await prisma.user.findUnique({
    where: { id: claims.sub },
    select: { id: true, status: true, roles: { select: { role: { select: { name: true } } } } },
  });
  if (!user || user.status !== 'active') return problem(reply, 401, 'Niet ingelogd of token verlopen.');
  request.currentUser = { id: user.id, sessionId: claims.sid, roles: user.roles.map((r) => r.role.name) };
}

export function requireRole(...roles: RoleName[]) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.currentUser?.roles.some((r) => roles.includes(r))) {
      return problem(reply, 403, 'Geen toegang.', { detail: `Vereist een van de rollen: ${roles.join(', ')}.` });
    }
  };
}

/** Maakt een nieuwe sessie aan en geeft tokens terug zoals AuthTokens in het contract. */
export async function issueTokens(
  sign: (claims: AccessClaims) => string,
  userId: string,
  roles: RoleName[],
) {
  const { token, hash } = newOpaqueToken('rt_');
  const session = await prisma.refreshToken.create({
    data: { user_id: userId, token_hash: hash, expires_at: new Date(Date.now() + config.refreshTokenTtl * 1000) },
  });
  return {
    access_token: sign({ sub: userId, sid: session.id, roles }),
    token_type: 'Bearer' as const,
    expires_in: config.accessTokenTtl,
    refresh_token: token,
  };
}

/** Zoekt een geldige refresh token en trekt hem in (rotatie). null als hij niet (meer) geldig is. */
export async function consumeRefreshToken(token: string) {
  const row = await prisma.refreshToken.findUnique({ where: { token_hash: sha256(token) } });
  if (!row || row.revoked_at || row.expires_at <= new Date()) return null;
  // updateMany met revoked_at: null, zodat twee gelijktijdige refreshes niet allebei slagen.
  const { count } = await prisma.refreshToken.updateMany({
    where: { id: row.id, revoked_at: null },
    data: { revoked_at: new Date() },
  });
  return count === 1 ? row : null;
}
