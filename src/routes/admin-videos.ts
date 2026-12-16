import type { FastifyPluginAsync } from 'fastify';
import type { components } from '../generated/api.js';
import { config } from '../config.js';
import { prisma } from '../db.js';
import { authenticate, requireRole } from '../lib/auth.js';
import { assetInclude, toAsset } from '../lib/content.js';
import { uuidPathParams } from '../lib/listing.js';
import { problem } from '../lib/problem.js';
import { blankFields, validateBody, validationProblem, type FieldError } from '../lib/validation.js';
import { VideoProviderError } from '../lib/video/provider.js';
import { videoPlayback } from '../lib/video/playback.js';

type S = components['schemas'];

/** Video's uploaden naar de videoprovider en bekijken in het beheer. Voor admin en instructor. */
export const adminVideoRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('preHandler', authenticate);
  app.addHook('preHandler', requireRole('admin', 'instructor'));
  app.addHook('preHandler', uuidPathParams);

  app.post<{ Body: { name: string; lesson_id?: string | null } }>(
    '/admin/assets/video-upload',
    { preHandler: validateBody('adminCreateVideoUpload') },
    async (request, reply) => {
      const provider = app.video;
      if (!provider) return problem(reply, 503, 'Geen videoprovider ingesteld.', { detail: 'Zet VIDEO_PROVIDER en de sleutels van Bunny Stream.' });
      const b = request.body;
      const errors: FieldError[] = blankFields(b, ['name']);
      if (b.lesson_id) {
        const lesson = await prisma.lesson.findUnique({ where: { id: b.lesson_id }, select: { type: true } });
        if (!lesson) errors.push({ field: 'lesson_id', message: 'Onbekende les.' });
        else if (lesson.type !== 'video') errors.push({ field: 'lesson_id', message: 'Enkel een les van het type video kan een video krijgen.' });
      }
      if (errors.length) return validationProblem(reply, errors);

      const name = b.name.trim();
      let providerId: string;
      try {
        providerId = (await provider.createVideo(name)).provider_id;
      } catch (err) {
        if (!(err instanceof VideoProviderError)) throw err;
        request.log.error(err);
        return problem(reply, 502, 'De videoprovider gaf een fout.', { detail: 'Probeer het straks opnieuw.' });
      }

      const asset = await prisma.$transaction(async (tx) => {
        const created = await tx.asset.create({
          data: { name, type: 'video', provider: provider.name, provider_id: providerId, processing_status: 'uploading' },
        });
        if (b.lesson_id) await tx.lesson.update({ where: { id: b.lesson_id }, data: { asset_id: created.id } });
        return tx.asset.findUniqueOrThrow({ where: { id: created.id }, include: assetInclude });
      });
      const ticket = provider.uploadTicket(providerId, name, config.video.uploadTtl);
      const result: S['VideoUpload'] = {
        asset: toAsset(asset),
        upload: { ...ticket, expires_at: ticket.expires_at.toISOString() },
      };
      return reply.code(201).send(result);
    },
  );

  app.get<{ Params: { id: string } }>('/admin/assets/:id/playback', async (request, reply) => {
    const asset = await prisma.asset.findUnique({ where: { id: request.params.id } });
    if (!asset || asset.type !== 'video') return problem(reply, 404, 'Video niet gevonden.');
    if (asset.processing_status && asset.processing_status !== 'ready') {
      return problem(reply, 409, 'Deze video is nog niet klaar.', {
        detail: asset.processing_status === 'failed' ? 'De verwerking is mislukt; upload de video opnieuw.' : 'De video wordt nog geüpload of verwerkt.',
      });
    }
    const playback = videoPlayback(asset, app.video);
    if (!playback) return problem(reply, 409, 'Deze video heeft geen afspeelbare bron.');
    const result: S['VideoPlayback'] = {
      playback_url: playback.url,
      playback_type: playback.type,
      expires_at: playback.expires_at?.toISOString() ?? null,
    };
    return result;
  });
};
