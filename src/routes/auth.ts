import type { FastifyPluginAsync } from 'fastify';
import { Prisma } from '@prisma/client';
import type { components } from '../generated/api.js';
import { config } from '../config.js';
import { prisma } from '../db.js';
import { authenticate, consumeRefreshToken, issueTokens } from '../lib/auth.js';
import { CONSENT_DOCUMENTS } from '../lib/consents.js';
import { passwordLink } from '../lib/mailer.js';
import { hashPassword, newOpaqueToken, sha256, verifyPassword } from '../lib/passwords.js';
import { problem } from '../lib/problem.js';
import { normalizeEmail, roleConnections } from '../lib/users.js';
import { blankFields, validateBody, validationProblem, type FieldError } from '../lib/validation.js';

type S = components['schemas'];

export const authRoutes: FastifyPluginAsync = async (app) => {
  const sign = (claims: Parameters<typeof app.jwt.sign>[0]) => app.jwt.sign(claims);

  app.post<{ Body: S['RegisterRequest'] }>(
    '/auth/register',
    { preHandler: validateBody('register') },
    async (request, reply) => {
      const b = request.body;
      const errors: FieldError[] = blankFields(b, ['first_name', 'last_name']);
      if (b.accepted_terms_version !== CONSENT_DOCUMENTS.terms.version)
        errors.push({ field: 'accepted_terms_version', message: `De huidige versie is ${CONSENT_DOCUMENTS.terms.version}.` });
      if (b.accepted_privacy_version !== CONSENT_DOCUMENTS.privacy.version)
        errors.push({ field: 'accepted_privacy_version', message: `De huidige versie is ${CONSENT_DOCUMENTS.privacy.version}.` });
      if (errors.length) return validationProblem(reply, errors);

      const email = normalizeEmail(b.email);
      const password_hash = await hashPassword(b.password);
      try {
        const user = await prisma.$transaction(async (tx) =>
          tx.user.create({
            data: {
              email,
              password_hash,
              first_name: b.first_name.trim(),
              last_name: b.last_name.trim(),
              locale: b.locale ?? 'nl',
              last_login_at: new Date(),
              roles: { create: await roleConnections(tx, ['learner']) },
              profile: { create: {} },
              consents: {
                create: [
                  { type: 'terms', version: b.accepted_terms_version },
                  { type: 'privacy', version: b.accepted_privacy_version },
                  ...(b.marketing_opt_in ? [{ type: 'marketing' as const, version: CONSENT_DOCUMENTS.marketing.version }] : []),
                ],
              },
            },
          }),
        );
        return reply.code(201).send(await issueTokens(sign, user.id, ['learner']));
      } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
          return problem(reply, 409, 'Dit e-mailadres is al in gebruik.', {
            errors: [{ field: 'email', message: 'Dit e-mailadres is al in gebruik.' }],
          });
        }
        throw err;
      }
    },
  );

  app.post<{ Body: S['LoginRequest'] }>('/auth/login', { preHandler: validateBody('login') }, async (request, reply) => {
    const user = await prisma.user.findUnique({
      where: { email: normalizeEmail(request.body.email) },
      include: { roles: { include: { role: true } } },
    });
    const ok = await verifyPassword(request.body.password, user?.password_hash);
    if (!user || !ok) return problem(reply, 401, 'E-mailadres of wachtwoord klopt niet.');
    if (user.status !== 'active') return problem(reply, 401, 'Dit account is geblokkeerd.', { detail: 'Neem contact op met Delta Blueprint.' });

    await prisma.user.update({ where: { id: user.id }, data: { last_login_at: new Date() } });
    return issueTokens(sign, user.id, user.roles.map((r) => r.role.name));
  });

  app.post<{ Body: { refresh_token: string } }>(
    '/auth/refresh',
    { preHandler: validateBody('refreshToken') },
    async (request, reply) => {
      const session = await consumeRefreshToken(request.body.refresh_token);
      const user =
        session &&
        (await prisma.user.findUnique({ where: { id: session.user_id }, include: { roles: { include: { role: true } } } }));
      if (!user || user.status !== 'active') return problem(reply, 401, 'Sessie verlopen. Log opnieuw in.');
      return issueTokens(sign, user.id, user.roles.map((r) => r.role.name));
    },
  );

  app.post('/auth/logout', { preHandler: authenticate }, async (request, reply) => {
    await prisma.refreshToken.updateMany({
      where: { id: request.currentUser.sessionId, user_id: request.currentUser.id, revoked_at: null },
      data: { revoked_at: new Date() },
    });
    return reply.code(204).send();
  });

  app.post<{ Body: { email: string } }>(
    '/auth/password-reset',
    { preHandler: validateBody('requestPasswordReset') },
    async (request, reply) => {
      const user = await prisma.user.findUnique({ where: { email: normalizeEmail(request.body.email) } });
      // Altijd 202, zodat niemand kan nagaan welke adressen een account hebben.
      if (user && user.status === 'active') {
        const { token, hash } = newOpaqueToken('pr_');
        await prisma.passwordToken.create({
          data: { user_id: user.id, token_hash: hash, purpose: 'reset', expires_at: new Date(Date.now() + config.resetTokenTtl * 1000) },
        });
        await app.mailer.send({
          to: user.email,
          subject: 'Je wachtwoord opnieuw instellen',
          text:
            `Hallo ${user.first_name},\n\nKlik op deze link om een nieuw wachtwoord te kiezen:\n${passwordLink(token)}\n\n` +
            `De link is ${Math.round(config.resetTokenTtl / 60)} minuten geldig. Heb je dit niet gevraagd? Dan mag je deze mail negeren.`,
        });
      }
      return reply.code(202).send();
    },
  );

  app.post<{ Body: { token: string; password: string } }>(
    '/auth/password-reset/confirm',
    { preHandler: validateBody('confirmPasswordReset') },
    async (request, reply) => {
      const row = await prisma.passwordToken.findUnique({ where: { token_hash: sha256(request.body.token) } });
      if (!row || row.used_at || row.expires_at <= new Date()) {
        return problem(reply, 400, 'Deze link is ongeldig of verlopen.', { detail: 'Vraag een nieuwe link aan.' });
      }
      const password_hash = await hashPassword(request.body.password);
      const { count } = await prisma.passwordToken.updateMany({ where: { id: row.id, used_at: null }, data: { used_at: new Date() } });
      if (count !== 1) return problem(reply, 400, 'Deze link is ongeldig of verlopen.');
      await prisma.$transaction([
        prisma.user.update({ where: { id: row.user_id }, data: { password_hash } }),
        // Een nieuw wachtwoord logt alle bestaande sessies uit.
        prisma.refreshToken.updateMany({ where: { user_id: row.user_id, revoked_at: null }, data: { revoked_at: new Date() } }),
        prisma.passwordToken.updateMany({ where: { user_id: row.user_id, used_at: null }, data: { used_at: new Date() } }),
      ]);
      return reply.code(204).send();
    },
  );
};
