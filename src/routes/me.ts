import type { FastifyPluginAsync } from 'fastify';
import type { ConsentType } from '@prisma/client';
import type { components } from '../generated/api.js';
import { prisma } from '../db.js';
import { authenticate } from '../lib/auth.js';
import { CONSENT_DOCUMENTS, CONSENT_TYPES, latestConsents } from '../lib/consents.js';
import { problem } from '../lib/problem.js';
import { loadUser, toConsent, toMe, toProfile, userInclude } from '../lib/users.js';
import { blankFields, validateBody, validationProblem } from '../lib/validation.js';

type S = components['schemas'];

export const meRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('preHandler', authenticate);

  app.get('/me', async (request, reply) => {
    const user = await loadUser(request.currentUser.id);
    if (!user) return problem(reply, 401, 'Niet ingelogd of token verlopen.');
    return toMe(user);
  });

  app.patch<{ Body: S['MeUpdate'] }>('/me', { preHandler: validateBody('updateMe') }, async (request, reply) => {
    const { first_name, last_name, locale } = request.body;
    const errors = blankFields(request.body, ['first_name', 'last_name']);
    if (errors.length) return validationProblem(reply, errors);
    const user = await prisma.user.update({
      where: { id: request.currentUser.id },
      data: { first_name: first_name?.trim(), last_name: last_name?.trim(), locale },
      include: userInclude,
    });
    return toMe(user);
  });

  app.get('/me/profile', async (request) => {
    const profile = await prisma.userProfile.findUnique({
      where: { user_id: request.currentUser.id },
      include: { investor_profile: true },
    });
    return toProfile(profile);
  });

  app.put<{ Body: S['UserProfileUpdate'] }>(
    '/me/profile',
    { preHandler: validateBody('updateMyProfile') },
    async (request, reply) => {
      const b = request.body;
      if (b.investor_profile_id) {
        const exists = await prisma.investorProfile.findUnique({ where: { id: b.investor_profile_id } });
        if (!exists) return validationProblem(reply, [{ field: 'investor_profile_id', message: 'Onbekend beleggersprofiel.' }]);
      }
      const data = {
        investor_profile_id: b.investor_profile_id,
        experience_level: b.experience_level,
        risk_tolerance: b.risk_tolerance,
        onboarding_answers: b.onboarding_answers as object | undefined,
      };
      const current = await prisma.userProfile.findUnique({ where: { user_id: request.currentUser.id } });
      const completed = b.complete_onboarding && !current?.onboarding_completed_at ? { onboarding_completed_at: new Date() } : {};
      const profile = await prisma.userProfile.upsert({
        where: { user_id: request.currentUser.id },
        create: { user_id: request.currentUser.id, ...data, ...completed },
        update: { ...data, ...completed },
        include: { investor_profile: true },
      });
      return toProfile(profile);
    },
  );

  app.get('/me/consents', async (request): Promise<{ data: S['ConsentStatus'][] }> => {
    const rows = await prisma.consent.findMany({ where: { user_id: request.currentUser.id } });
    const latest = latestConsents(rows);
    return {
      data: CONSENT_TYPES.map((type) => {
        const doc = CONSENT_DOCUMENTS[type];
        const accepted = latest.get(type);
        return {
          type,
          current_version: doc.version,
          accepted_version: accepted?.version ?? null,
          accepted_at: accepted?.accepted_at.toISOString() ?? null,
          required: doc.required,
          document_url: doc.url,
        };
      }),
    };
  });

  app.post<{ Body: { type: ConsentType; version: string } }>(
    '/me/consents',
    { preHandler: validateBody('acceptConsent') },
    async (request, reply) => {
      const { type, version } = request.body;
      const current = CONSENT_DOCUMENTS[type].version;
      if (version !== current) {
        return validationProblem(reply, [{ field: 'version', message: `De huidige versie is ${current}.` }]);
      }
      const consent = await prisma.consent.create({ data: { user_id: request.currentUser.id, type, version } });
      return reply.code(201).send(toConsent(consent));
    },
  );
};
