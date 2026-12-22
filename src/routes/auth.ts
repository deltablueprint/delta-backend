import type { FastifyPluginAsync } from 'fastify';
import { Prisma } from '@prisma/client';
import type { components } from '../generated/api.js';
import { config } from '../config.js';
import { prisma } from '../db.js';
import { authenticate, consumeRefreshToken, issueTokens } from '../lib/auth.js';
import { CONSENT_DOCUMENTS, CONSENT_TYPES } from '../lib/consents.js';
import { passwordLink } from '../lib/mailer.js';
import { hashPassword, newOpaqueToken, sha256, verifyPassword } from '../lib/passwords.js';
import { problem } from '../lib/problem.js';
import { normalizeEmail, roleConnections } from '../lib/users.js';
import { blankFields, validateBody, validationProblem, type FieldError } from '../lib/validation.js';

type S = components['schemas'];

// Pogingen per IP-adres. Ruim genoeg voor iemand die zich vergist, te krap om wachtwoorden te raden.
const limit = (max: number, timeWindow: string) => ({ config: { rateLimit: { max, timeWindow } } });
const LIMITS = {
  login: limit(10, '1 minute'),
  google: limit(20, '1 minute'),
  register: limit(10, '1 hour'),
  reset: limit(5, '15 minutes'),
  confirm: limit(10, '15 minutes'),
};
/** Een nieuw account moet de huidige voorwaarden en privacyverklaring aanvaarden. */
function signupConsentErrors(b: { accepted_terms_version?: string; accepted_privacy_version?: string }): FieldError[] {
  const errors: FieldError[] = [];
  for (const type of ['terms', 'privacy'] as const) {
    const field = `accepted_${type}_version` as const;
    const { version } = CONSENT_DOCUMENTS[type];
    if (b[field] !== version) errors.push({ field, message: `De huidige versie is ${version}.` });
  }
  return errors;
}

/** Toestemmingen bij een nieuw account, nadat signupConsentErrors niets vond. */
const signupConsents = (marketing: boolean | undefined) =>
  (['terms', 'privacy', ...(marketing ? (['marketing'] as const) : [])] as const).map((type) => ({
    type,
    version: CONSENT_DOCUMENTS[type].version,
  }));

const withRoles = { roles: { include: { role: true } } } satisfies Prisma.UserInclude;
const isUniqueViolation = (err: unknown) => err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';

export const authRoutes: FastifyPluginAsync = async (app) => {
  const sign = (claims: Parameters<typeof app.jwt.sign>[0]) => app.jwt.sign(claims);

  // Publiek: de registratiepagina heeft de versies nodig voor er een account is.
  app.get('/consent-documents', async (): Promise<{ data: S['ConsentDocument'][] }> => ({
    data: CONSENT_TYPES.map((type) => {
      const { version, required, url } = CONSENT_DOCUMENTS[type];
      return { type, current_version: version, required, document_url: url };
    }),
  }));

  app.post<{ Body: S['RegisterRequest'] }>(
    '/auth/register',
    { ...LIMITS.register, preHandler: validateBody('register') },
    async (request, reply) => {
      const b = request.body;
      const errors: FieldError[] = [...blankFields(b, ['first_name', 'last_name']), ...signupConsentErrors(b)];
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
              consents: { create: signupConsents(b.marketing_opt_in) },
            },
          }),
        );
        return reply.code(201).send(await issueTokens(sign, user.id, ['learner']));
      } catch (err) {
        if (isUniqueViolation(err)) {
          return problem(reply, 409, 'Dit e-mailadres is al in gebruik.', {
            errors: [{ field: 'email', message: 'Dit e-mailadres is al in gebruik.' }],
          });
        }
        throw err;
      }
    },
  );

  app.post<{ Body: S['LoginRequest'] }>('/auth/login', { ...LIMITS.login, preHandler: validateBody('login') }, async (request, reply) => {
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

  app.post<{ Body: S['GoogleLoginRequest'] }>(
    '/auth/google',
    { ...LIMITS.google, preHandler: validateBody('loginWithGoogle') },
    async (request, reply) => {
      const b = request.body;
      // Zelfde antwoord als een endpoint dat nog niet gebouwd is; de frontend toont dan "nog niet beschikbaar".
      if (!app.googleVerifier) return problem(reply, 501, 'Inloggen met Google is nog niet ingesteld.');

      const google = await app.googleVerifier(b.id_token);
      if (!google) return problem(reply, 401, 'Inloggen met Google is mislukt.', { detail: 'Het Google-token is ongeldig of verlopen.' });
      if (!google.email_verified) return problem(reply, 401, 'Dit Google-account heeft geen bevestigd e-mailadres.');
      const email = normalizeEmail(google.email);

      // Eerst op Google-ID (dat blijft gelijk als het e-mailadres wijzigt), dan op e-mailadres.
      const findExisting = async () =>
        (await prisma.user.findUnique({ where: { google_sub: google.sub }, include: withRoles })) ??
        (await prisma.user.findUnique({ where: { email }, include: withRoles }));

      let user = await findExisting();
      let created = false;
      if (!user) {
        const errors = signupConsentErrors(b);
        if (errors.length) return validationProblem(reply, errors);

        const [first, ...rest] = (google.name ?? '').trim().split(/\s+/);
        try {
          user = await prisma.$transaction(async (tx) =>
            tx.user.create({
              data: {
                email,
                google_sub: google.sub,
                email_verified_at: new Date(),
                first_name: google.given_name?.trim() || first || email.split('@')[0],
                // Niet elk Google-account heeft een achternaam; de gebruiker kan ze aanvullen in het profiel.
                last_name: google.given_name ? (google.family_name?.trim() ?? '') : rest.join(' '),
                locale: b.locale ?? 'nl',
                last_login_at: new Date(),
                roles: { create: await roleConnections(tx, ['learner']) },
                profile: { create: {} },
                consents: { create: signupConsents(b.marketing_opt_in) },
              },
              include: withRoles,
            }),
          );
          created = true;
        } catch (err) {
          // Twee gelijktijdige verzoeken: het andere maakte het account net aan. Dan gewoon inloggen.
          if (!isUniqueViolation(err)) throw err;
          user = await findExisting();
          if (!user) throw err;
        }
      }

      if (!created) {
        if (user.status !== 'active') return problem(reply, 401, 'Dit account is geblokkeerd.', { detail: 'Neem contact op met Delta Blueprint.' });
        // De voorwaarde op google_sub voorkomt dat een bestaande koppeling overschreven wordt.
        // Was het e-mailadres nooit bewezen, dan kan iemand anders het account aangemaakt hebben met
        // een wachtwoord dat hij kent. Google bewijst nu wie de eigenaar is: dat wachtwoord en alle
        // open sessies vervallen. De eigenaar kan altijd een nieuw wachtwoord instellen via de mail.
        const { id, email_verified_at } = user;
        const linked = await prisma.$transaction(async (tx) => {
          const { count } = await tx.user.updateMany({
            where: { id, OR: [{ google_sub: null }, { google_sub: google.sub }] },
            data: {
              google_sub: google.sub,
              last_login_at: new Date(),
              ...(email_verified_at ? {} : { email_verified_at: new Date(), password_hash: null }),
            },
          });
          if (count === 1 && !email_verified_at) {
            await tx.refreshToken.updateMany({ where: { user_id: id, revoked_at: null }, data: { revoked_at: new Date() } });
          }
          return count === 1;
        });
        if (!linked) return problem(reply, 401, 'Dit account is al gekoppeld aan een ander Google-account.');
      }
      return reply.code(created ? 201 : 200).send(await issueTokens(sign, user.id, user.roles.map((r) => r.role.name)));
    },
  );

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
    { ...LIMITS.reset, preHandler: validateBody('requestPasswordReset') },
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
    { ...LIMITS.confirm, preHandler: validateBody('confirmPasswordReset') },
    async (request, reply) => {
      const row = await prisma.passwordToken.findUnique({ where: { token_hash: sha256(request.body.token) } });
      if (!row || row.used_at || row.expires_at <= new Date()) {
        return problem(reply, 400, 'Deze link is ongeldig of verlopen.', { detail: 'Vraag een nieuwe link aan.' });
      }
      const password_hash = await hashPassword(request.body.password);
      const { count } = await prisma.passwordToken.updateMany({ where: { id: row.id, used_at: null }, data: { used_at: new Date() } });
      if (count !== 1) return problem(reply, 400, 'Deze link is ongeldig of verlopen.');
      await prisma.$transaction([
        // De link kwam per mail aan, dus het e-mailadres is nu bewezen.
        prisma.user.update({
          where: { id: row.user_id },
          data: { password_hash, email_verified_at: new Date() },
        }),
        // Een nieuw wachtwoord logt alle bestaande sessies uit.
        prisma.refreshToken.updateMany({ where: { user_id: row.user_id, revoked_at: null }, data: { revoked_at: new Date() } }),
        prisma.passwordToken.updateMany({ where: { user_id: row.user_id, used_at: null }, data: { used_at: new Date() } }),
      ]);
      return reply.code(204).send();
    },
  );
};
