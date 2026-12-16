import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/db.js';
import { BunnyStreamProvider, HttpBunnyApi, apiStatus, webhookStatus } from '../src/lib/video/bunny.js';
import { FAKE_BUNNY } from '../src/lib/video/index.js';
import { VideoProviderError } from '../src/lib/video/provider.js';
import { bearer, createCourse, createUser, enroll, expectContract, login, resetDb, setupApp } from './helpers.js';

const { app, video, bunny } = await setupApp();
const provider = video as BunnyStreamProvider;
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

let admin: Record<string, string>;
let learner: Record<string, string>;
let learnerId: string;

beforeEach(async () => {
  await resetDb();
  bunny.videos.clear();
  await createUser({ email: 'admin@example.com', roles: ['admin'] });
  admin = bearer((await login(app, 'admin@example.com')).access_token);
  learnerId = (await createUser({ email: 'lotte@example.com' })).id;
  learner = bearer((await login(app, 'lotte@example.com')).access_token);
});

const post = (url: string, payload: object, headers = admin) => app.inject({ method: 'POST', url: `/v1${url}`, headers, payload });
const get = (url: string, headers = admin) => app.inject({ method: 'GET', url: `/v1${url}`, headers });

/** Stuurt een webhook zoals Bunny: ondertekende ruwe body. */
function webhook(guid: string, status: number, opts: { signature?: string; library?: number } = {}) {
  const body = JSON.stringify({ VideoLibraryId: opts.library ?? Number(FAKE_BUNNY.libraryId), VideoGuid: guid, Status: status, IsLiveStreamWebhook: false });
  return app.inject({
    method: 'POST',
    url: '/v1/webhooks/bunny-stream',
    headers: {
      'content-type': 'application/json',
      'x-bunnystream-signature': opts.signature ?? provider.signWebhook(body),
      'x-bunnystream-signature-version': 'v1',
      'x-bunnystream-signature-algorithm': 'hmac-sha256',
    },
    payload: body,
  });
}

/** Een gepubliceerde cursus met een videoles (les 1.2, geen inkijkles) en een inkijkles (1.1). */
async function videoCourse(opts: { sequential?: boolean } = {}) {
  const { course, lessons } = await createCourse();
  await prisma.lesson.updateMany({ where: { id: { in: [lessons[0]!.id, lessons[1]!.id] } }, data: { type: 'video' } });
  if (opts.sequential) await prisma.course.update({ where: { id: course.id }, data: { is_sequential: true } });
  return { course, preview: lessons[0]!, lesson: lessons[1]!, last: lessons[2]! };
}

async function uploadFor(lessonId: string | null, name = 'Wat is een ETF? (video)') {
  return expectContract(await post('/admin/assets/video-upload', { name, lesson_id: lessonId }), 'adminCreateVideoUpload', 201);
}

describe('Bunny Stream-adapter', () => {
  const now = new Date('2026-12-16T12:00:00Z');
  const expires = Math.floor(now.getTime() / 1000) + 3600;

  it('ondertekent tus-uploads zoals Bunny vraagt', () => {
    const t = provider.uploadTicket('video-guid', 'Titel', 3600, now);
    expect(t).toEqual({
      protocol: 'tus',
      endpoint: FAKE_BUNNY.tusEndpoint,
      headers: {
        AuthorizationSignature: sha256(`${FAKE_BUNNY.libraryId}${FAKE_BUNNY.apiKey}${expires}video-guid`),
        AuthorizationExpire: String(expires),
        VideoId: 'video-guid',
        LibraryId: FAKE_BUNNY.libraryId,
      },
      metadata: { title: 'Titel' },
      expires_at: new Date(expires * 1000),
    });
  });

  it('maakt een embed-URL met token en vervaldatum', () => {
    const p = provider.playback('video-guid', 3600, now);
    const token = sha256(`${FAKE_BUNNY.tokenKey}video-guid${expires}`);
    expect(p).toEqual({
      url: `${FAKE_BUNNY.playerBaseUrl}/embed/${FAKE_BUNNY.libraryId}/video-guid?token=${token}&expires=${expires}`,
      type: 'embed',
      expires_at: new Date(expires * 1000),
    });
  });

  it('controleert de handtekening van webhooks', () => {
    const body = JSON.stringify({ VideoLibraryId: Number(FAKE_BUNNY.libraryId), VideoGuid: 'g', Status: 3 });
    const sig = provider.signWebhook(body);
    expect(provider.parseWebhook(body, { 'x-bunnystream-signature': sig })).toEqual({ provider_id: 'g', status: 'ready', deleted: false });
    expect(provider.parseWebhook(body, { 'x-bunnystream-signature': sig.toUpperCase() })).toMatchObject({ status: 'ready' });
    expect(provider.parseWebhook(body + ' ', { 'x-bunnystream-signature': sig })).toBe('invalid-signature');
    expect(provider.parseWebhook(body, {})).toBe('invalid-signature');
    expect(provider.parseWebhook(body, { 'x-bunnystream-signature': sig, 'x-bunnystream-signature-version': 'v2' })).toBe('invalid-signature');
    const other = JSON.stringify({ VideoLibraryId: 999, VideoGuid: 'g', Status: 3 });
    expect(provider.parseWebhook(other, { 'x-bunnystream-signature': provider.signWebhook(other) })).toBeNull();
  });

  it('vertaalt de statuscodes van API en webhook', () => {
    expect([0, 1, 2, 3, 4, 5, 6].map(apiStatus)).toEqual(['uploading', 'processing', 'processing', 'processing', 'ready', 'failed', 'failed']);
    expect([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 32].map(webhookStatus)).toEqual([
      'processing', 'processing', 'processing', 'ready', 'ready', 'failed', 'processing', 'processing', 'failed', null, null,
    ]);
  });

  it('praat met de Bunny-API met de AccessKey', async () => {
    const fetchFn = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response(JSON.stringify({ guid: 'nieuw', title: 'T', status: 0, length: 0 }), { status: 200 }));
    const api = new HttpBunnyApi('42', 'geheim', 'https://video.bunnycdn.com', fetchFn as typeof fetch);
    expect(await new BunnyStreamProvider({ ...FAKE_BUNNY, libraryId: '42' }, api).createVideo('T')).toEqual({ provider_id: 'nieuw' });
    const [url, init] = fetchFn.mock.calls[0]!;
    expect(url).toBe('https://video.bunnycdn.com/library/42/videos');
    expect(init).toMatchObject({ method: 'POST', body: JSON.stringify({ title: 'T' }) });
    expect((init!.headers as Record<string, string>).AccessKey).toBe('geheim');

    fetchFn.mockResolvedValueOnce(new Response('', { status: 404 }));
    expect(await api.getVideo('weg')).toBeNull();
    fetchFn.mockResolvedValueOnce(new Response('', { status: 500 }));
    await expect(api.createVideo('T')).rejects.toBeInstanceOf(VideoProviderError);
    fetchFn.mockRejectedValueOnce(new TypeError('fetch failed'));
    await expect(api.getVideo('x')).rejects.toBeInstanceOf(VideoProviderError);
  });
});

describe('POST /admin/assets/video-upload', () => {
  it('maakt de video bij de provider, een asset en koppelt hem aan de les', async () => {
    const { lesson } = await videoCourse();
    const res = await uploadFor(lesson.id);
    expect(res.asset).toMatchObject({ type: 'video', provider: 'bunny', processing_status: 'uploading', used_in_lessons: 1 });
    expect(bunny.videos.get(res.asset.provider_id)).toMatchObject({ title: 'Wat is een ETF? (video)' });
    expect(res.upload.headers.VideoId).toBe(res.asset.provider_id);
    expect(new Date(res.upload.expires_at).getTime()).toBeGreaterThan(Date.now() + 23 * 3600_000);
    expect((await prisma.lesson.findUnique({ where: { id: lesson.id } }))!.asset_id).toBe(res.asset.id);
  });

  it('werkt ook zonder les, en weigert een les die geen videoles is', async () => {
    const { last } = await videoCourse();
    const res = await uploadFor(null);
    expect(res.asset.used_in_lessons).toBe(0);
    const bad = expectContract(await post('/admin/assets/video-upload', { name: 'X', lesson_id: last.id }), 'adminCreateVideoUpload', 422);
    expect(bad.errors).toEqual([{ field: 'lesson_id', message: 'Enkel een les van het type video kan een video krijgen.' }]);
    expectContract(await post('/admin/assets/video-upload', { name: ' ' }), 'adminCreateVideoUpload', 422);
    expectContract(await post('/admin/assets/video-upload', {}), 'adminCreateVideoUpload', 422);
    expect(bunny.videos.size).toBe(1);
  });

  it('enkel voor admin en instructor', async () => {
    expect((await post('/admin/assets/video-upload', { name: 'X' }, learner)).statusCode).toBe(403);
  });

  it('502 als de provider faalt, 503 zonder provider', async () => {
    const spy = vi.spyOn(bunny, 'createVideo').mockRejectedValueOnce(new VideoProviderError('stuk'));
    expectContract(await post('/admin/assets/video-upload', { name: 'X' }), 'adminCreateVideoUpload', 502);
    spy.mockRestore();
    expect(await prisma.asset.count()).toBe(0);

    const bare = await buildApp({ logger: false, video: null });
    const token = (await login(bare, 'admin@example.com')).access_token;
    const res = await bare.inject({ method: 'POST', url: '/v1/admin/assets/video-upload', headers: bearer(token), payload: { name: 'X' } });
    expectContract(res, 'adminCreateVideoUpload', 503);
  });
});

describe('webhook van Bunny Stream', () => {
  it('zet de status en haalt de duur op zodra de video klaar is', async () => {
    const { asset } = await uploadFor(null);
    const guid = asset.provider_id;
    expect((await webhook(guid, 1)).statusCode).toBe(204);
    expect(await prisma.asset.findUnique({ where: { id: asset.id } })).toMatchObject({ processing_status: 'processing', duration_seconds: null });

    bunny.videos.set(guid, { ...bunny.videos.get(guid)!, status: 4, length: 480 });
    expect((await webhook(guid, 3)).statusCode).toBe(204);
    expect(await prisma.asset.findUnique({ where: { id: asset.id } })).toMatchObject({ processing_status: 'ready', duration_seconds: 480 });

    // Laat binnenkomende "bezig"-melding zet een klare video niet terug; ondertitels veranderen niets.
    await webhook(guid, 2);
    await webhook(guid, 9);
    expect((await prisma.asset.findUnique({ where: { id: asset.id } }))!.processing_status).toBe('ready');
  });

  it('markeert mislukte verwerking', async () => {
    const { asset } = await uploadFor(null);
    await webhook(asset.provider_id, 5);
    expect((await prisma.asset.findUnique({ where: { id: asset.id } }))!.processing_status).toBe('failed');
  });

  it('weigert een foute handtekening en negeert onbekende video\'s', async () => {
    const { asset } = await uploadFor(null);
    expectContract(await webhook(asset.provider_id, 3, { signature: '0'.repeat(64) }), 'handleBunnyStreamWebhook', 401);
    expect((await prisma.asset.findUnique({ where: { id: asset.id } }))!.processing_status).toBe('uploading');
    expect((await webhook('onbekend', 3)).statusCode).toBe(204);
    expectContract(await webhook(asset.provider_id, 3, { library: 999 }), 'handleBunnyStreamWebhook', 400);
  });
});

describe('afspelen', () => {
  async function readyVideo(lessonId: string) {
    const { asset } = await uploadFor(lessonId);
    bunny.videos.set(asset.provider_id, { ...bunny.videos.get(asset.provider_id)!, status: 4, length: 480 });
    await webhook(asset.provider_id, 3);
    return asset as { id: string; provider_id: string };
  }

  it('geeft een ondertekende embed-URL aan een ingeschreven cursist, pas als de video klaar is', async () => {
    const { course, lesson } = await videoCourse();
    await enroll(learnerId, course.id);
    const { asset } = await uploadFor(lesson.id);
    const processing = expectContract(await get(`/lessons/${lesson.id}`, learner), 'getLesson', 200);
    expect(processing.video).toBeNull();

    bunny.videos.set(asset.provider_id, { ...bunny.videos.get(asset.provider_id)!, status: 4, length: 480 });
    await webhook(asset.provider_id, 3);
    const res = expectContract(await get(`/lessons/${lesson.id}`, learner), 'getLesson', 200);
    expect(res.video).toMatchObject({ playback_type: 'embed', duration_seconds: 480, transcript: null });
    const url = new URL(res.video.playback_url);
    expect(url.pathname).toBe(`/embed/${FAKE_BUNNY.libraryId}/${asset.provider_id}`);
    const exp = url.searchParams.get('expires')!;
    expect(url.searchParams.get('token')).toBe(sha256(`${FAKE_BUNNY.tokenKey}${asset.provider_id}${exp}`));
    expect(new Date(res.video.expires_at).getTime()).toBe(Number(exp) * 1000);
    const ttl = Number(exp) * 1000 - Date.now();
    expect(ttl).toBeGreaterThan(7100_000);
    expect(ttl).toBeLessThanOrEqual(7200_000);
  });

  it('geen URL zonder inschrijving, wel voor een inkijkles', async () => {
    const { preview, lesson } = await videoCourse();
    await readyVideo(lesson.id);
    const denied = expectContract(await get(`/lessons/${lesson.id}`, learner), 'getLesson', 403);
    expect(JSON.stringify(denied)).not.toContain('token=');

    await readyVideo(preview.id);
    const open = expectContract(await get(`/lessons/${preview.id}`, learner), 'getLesson', 200);
    expect(open.video.playback_url).toContain('token=');
  });

  it('geen URL voor een les die door de volgorde nog dicht is', async () => {
    const { course, preview, lesson } = await videoCourse({ sequential: true });
    await enroll(learnerId, course.id);
    await readyVideo(lesson.id);
    // Les 1.2 komt na 1.1, die nog niet af is. (1.1 is een inkijkles en dus altijd open.)
    expectContract(await get(`/lessons/${lesson.id}`, learner), 'getLesson', 403);
    await app.inject({ method: 'PUT', url: `/v1/lessons/${preview.id}/progress`, headers: learner, payload: { status: 'completed' } });
    expect(expectContract(await get(`/lessons/${lesson.id}`, learner), 'getLesson', 200).video.playback_url).toContain('token=');
  });

  it('beheer: bekijken zodra klaar, 409 ervoor, en verwijderen ruimt ook bij de provider op', async () => {
    const { asset } = await uploadFor(null);
    expectContract(await get(`/admin/assets/${asset.id}/playback`), 'adminGetAssetPlayback', 409);
    await webhook(asset.provider_id, 4);
    const p = expectContract(await get(`/admin/assets/${asset.id}/playback`), 'adminGetAssetPlayback', 200);
    expect(p.playback_type).toBe('embed');
    expect((await get(`/admin/assets/${asset.id}/playback`, learner)).statusCode).toBe(403);

    expect((await app.inject({ method: 'DELETE', url: `/v1/admin/assets/${asset.id}`, headers: admin })).statusCode).toBe(204);
    expect(bunny.videos.has(asset.provider_id)).toBe(false);
  });
});
