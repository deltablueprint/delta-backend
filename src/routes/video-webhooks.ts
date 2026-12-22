import type { FastifyPluginAsync } from 'fastify';
import type { Prisma, VideoProcessingStatus } from '@prisma/client';
import { prisma } from '../db.js';
import { problem } from '../lib/problem.js';

/**
 * Webhook van de videoprovider: werkt processing_status (en de duur) van de asset bij.
 * De handtekening wordt op de ruwe body gecontroleerd, daarom leest deze plugin JSON als tekst.
 * Bunny probeert opnieuw bij een fout, dus meldingen over onbekende video's krijgen gewoon 204.
 */
export const videoWebhookRoutes: FastifyPluginAsync = async (app) => {
  app.addContentTypeParser('application/json', { parseAs: 'string', bodyLimit: 64 * 1024 }, (_req, body, done) => done(null, body));

  app.post<{ Body: string }>('/webhooks/bunny-stream', async (request, reply) => {
    const provider = app.video;
    if (!provider || provider.name !== 'bunny') return problem(reply, 503, 'Bunny Stream is niet ingesteld.');
    const raw = typeof request.body === 'string' ? request.body : '';
    const event = provider.parseWebhook(raw, request.headers);
    if (event === 'invalid-signature') return problem(reply, 401, 'Ongeldige handtekening.');
    if (!event) return problem(reply, 400, 'Onleesbare webhook.');

    const asset = await prisma.asset.findFirst({
      where: { provider: provider.name, provider_id: event.provider_id },
      select: { id: true, processing_status: true, duration_seconds: true },
    });
    // Enkel video's die via de backend geüpload zijn volgen we op.
    if (!asset || asset.processing_status === null) {
      request.log.info({ provider_id: event.provider_id }, 'videowebhook voor onbekende video genegeerd');
      return reply.code(204).send();
    }

    const current = asset.processing_status;
    let next: VideoProcessingStatus | null = null;
    if (event.deleted) next = 'failed';
    else if (event.status === 'ready') next = 'ready';
    // Meldingen komen niet altijd in volgorde: een klare video gaat niet meer terug.
    else if (event.status && current !== 'ready') next = event.status;

    const data: Prisma.AssetUpdateInput = {};
    if (next && next !== current) data.processing_status = next;
    if (next === 'ready' && asset.duration_seconds === null) {
      try {
        const video = await provider.getVideo(event.provider_id);
        if (video?.duration_seconds) data.duration_seconds = video.duration_seconds;
      } catch (err) {
        request.log.warn({ err }, 'duur van de video kon niet opgehaald worden');
      }
    }
    if (Object.keys(data).length) await prisma.asset.update({ where: { id: asset.id }, data });
    return reply.code(204).send();
  });
};
