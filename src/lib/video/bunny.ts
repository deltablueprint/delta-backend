import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  VideoProviderError,
  type Playback,
  type UploadTicket,
  type VideoProvider,
  type VideoStatus,
  type WebhookEvent,
} from './provider.js';

/**
 * Bunny Stream (bunny.net). Uploads gaan met tus rechtstreeks van de browser naar Bunny,
 * afspelen via hun iframe-speler met embed-token, verwerkingsstatus via een ondertekende webhook.
 *
 * Documentatie:
 * - Upload: https://docs.bunny.net/stream/tus-resumable-uploads
 * - Afspelen: https://docs.bunny.net/stream/token-authentication
 * - Webhook: https://docs.bunny.net/stream/webhooks
 */

export type BunnyConfig = {
  libraryId: string;
  /** Library API key (Stream > library > API). Blijft op de server. */
  apiKey: string;
  /** Token authentication key (Stream > library > Security). Niet hetzelfde als de API key. */
  tokenKey: string;
  /** Read-only API key: Bunny ondertekent er de webhooks mee. */
  readOnlyApiKey: string;
  playerBaseUrl?: string;
  tusEndpoint?: string;
};

/** Video-object zoals de Bunny Stream API het teruggeeft (enkel wat we gebruiken). */
export type BunnyVideo = { guid: string; title: string; status: number; length: number };

/** De HTTP-aanroepen naar Bunny, apart zodat tests en lokale ontwikkeling zonder account werken. */
export interface BunnyApi {
  createVideo(title: string): Promise<BunnyVideo>;
  getVideo(guid: string): Promise<BunnyVideo | null>;
  deleteVideo(guid: string): Promise<void>;
}

export class HttpBunnyApi implements BunnyApi {
  constructor(
    private libraryId: string,
    private apiKey: string,
    private baseUrl = 'https://video.bunnycdn.com',
    private fetchFn: typeof fetch = fetch,
  ) {}

  private async call(method: string, path: string, body?: unknown): Promise<Response> {
    let res: Response;
    try {
      res = await this.fetchFn(`${this.baseUrl}/library/${encodeURIComponent(this.libraryId)}${path}`, {
        method,
        headers: { AccessKey: this.apiKey, accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(10_000),
      });
    } catch (err) {
      throw new VideoProviderError(`Bunny Stream onbereikbaar: ${(err as Error).message}`);
    }
    return res;
  }

  async createVideo(title: string): Promise<BunnyVideo> {
    const res = await this.call('POST', '/videos', { title });
    if (!res.ok) throw new VideoProviderError(`Bunny Stream: video aanmaken gaf ${res.status}.`);
    return (await res.json()) as BunnyVideo;
  }

  async getVideo(guid: string): Promise<BunnyVideo | null> {
    const res = await this.call('GET', `/videos/${encodeURIComponent(guid)}`);
    if (res.status === 404) return null;
    if (!res.ok) throw new VideoProviderError(`Bunny Stream: video opvragen gaf ${res.status}.`);
    return (await res.json()) as BunnyVideo;
  }

  async deleteVideo(guid: string): Promise<void> {
    const res = await this.call('DELETE', `/videos/${encodeURIComponent(guid)}`);
    if (!res.ok && res.status !== 404) throw new VideoProviderError(`Bunny Stream: video verwijderen gaf ${res.status}.`);
  }
}

/** Bunny in het geheugen: voor tests en `VIDEO_PROVIDER=fake`. */
export class MemoryBunnyApi implements BunnyApi {
  readonly videos = new Map<string, BunnyVideo>();

  async createVideo(title: string): Promise<BunnyVideo> {
    const video = { guid: randomUUID(), title, status: 0, length: 0 };
    this.videos.set(video.guid, video);
    return { ...video };
  }

  async getVideo(guid: string): Promise<BunnyVideo | null> {
    const v = this.videos.get(guid);
    return v ? { ...v } : null;
  }

  async deleteVideo(guid: string): Promise<void> {
    this.videos.delete(guid);
  }
}

const sha256Hex = (s: string) => createHash('sha256').update(s).digest('hex');
const epoch = (d: Date) => Math.floor(d.getTime() / 1000);

/** Status van het video-object in de API: 0 Created, 1 Uploaded, 2 Processing, 3 Transcoding, 4 Finished, 5 Error, 6 UploadFailed. */
export function apiStatus(code: number): VideoStatus {
  if (code === 0) return 'uploading';
  if (code === 4) return 'ready';
  if (code === 5 || code === 6) return 'failed';
  return 'processing';
}

/**
 * Status in een webhook (andere codes dan de API): 0 Queued, 1 Processing, 2 Encoding, 3 Finished,
 * 4 Resolution finished (afspeelbaar), 5 Failed, 6-8 presigned upload gestart/klaar/mislukt.
 * 9 en hoger zijn ondertitels, hoofdstukken, ... en veranderen niets aan het afspelen.
 */
export function webhookStatus(code: number): VideoStatus | null {
  if (code === 3 || code === 4) return 'ready';
  if (code === 5 || code === 8) return 'failed';
  if (code === 0 || code === 1 || code === 2 || code === 6 || code === 7) return 'processing';
  return null;
}

const header = (h: Record<string, string | string[] | undefined>, name: string) => {
  const v = h[name.toLowerCase()];
  return Array.isArray(v) ? v[0] : v;
};

export class BunnyStreamProvider implements VideoProvider {
  readonly name = 'bunny' as const;
  private playerBaseUrl: string;
  private tusEndpoint: string;

  constructor(
    private cfg: BunnyConfig,
    private api: BunnyApi = new HttpBunnyApi(cfg.libraryId, cfg.apiKey),
  ) {
    this.playerBaseUrl = (cfg.playerBaseUrl ?? 'https://player.mediadelivery.net').replace(/\/+$/, '');
    this.tusEndpoint = cfg.tusEndpoint ?? 'https://video.bunnycdn.com/tusupload';
  }

  async createVideo(title: string) {
    const v = await this.api.createVideo(title);
    if (!v?.guid) throw new VideoProviderError('Bunny Stream gaf geen video-id terug.');
    return { provider_id: v.guid };
  }

  /** Signature = sha256(library_id + api_key + expiration + video_id), zie de tus-documentatie. */
  uploadTicket(providerId: string, title: string, ttlSeconds: number, now = new Date()): UploadTicket {
    const expires = epoch(now) + ttlSeconds;
    return {
      protocol: 'tus',
      endpoint: this.tusEndpoint,
      headers: {
        AuthorizationSignature: sha256Hex(`${this.cfg.libraryId}${this.cfg.apiKey}${expires}${providerId}`),
        AuthorizationExpire: String(expires),
        VideoId: providerId,
        LibraryId: this.cfg.libraryId,
      },
      metadata: { title },
      expires_at: new Date(expires * 1000),
    };
  }

  /** Embed-URL met token = sha256(token_key + video_id + expires). */
  playback(providerId: string, ttlSeconds: number, now = new Date()): Playback {
    const expires = epoch(now) + ttlSeconds;
    const token = sha256Hex(`${this.cfg.tokenKey}${providerId}${expires}`);
    const url = `${this.playerBaseUrl}/embed/${encodeURIComponent(this.cfg.libraryId)}/${encodeURIComponent(providerId)}?token=${token}&expires=${expires}`;
    return { url, type: 'embed', expires_at: new Date(expires * 1000) };
  }

  async getVideo(providerId: string) {
    const v = await this.api.getVideo(providerId);
    if (!v) return null;
    return { status: apiStatus(v.status), duration_seconds: v.length > 0 ? Math.round(v.length) : null };
  }

  async deleteVideo(providerId: string) {
    await this.api.deleteVideo(providerId);
  }

  /** HMAC-SHA256 (hex) van de ruwe body met de read-only API key, in X-BunnyStream-Signature. */
  signWebhook(rawBody: string): string {
    return createHmac('sha256', this.cfg.readOnlyApiKey).update(rawBody, 'utf8').digest('hex');
  }

  parseWebhook(rawBody: string, headers: Record<string, string | string[] | undefined>): WebhookEvent | 'invalid-signature' | null {
    const signature = header(headers, 'x-bunnystream-signature');
    if (!this.cfg.readOnlyApiKey || !signature) return 'invalid-signature';
    if ((header(headers, 'x-bunnystream-signature-version') ?? 'v1') !== 'v1') return 'invalid-signature';
    if ((header(headers, 'x-bunnystream-signature-algorithm') ?? 'hmac-sha256').toLowerCase() !== 'hmac-sha256') return 'invalid-signature';
    const expected = Buffer.from(this.signWebhook(rawBody), 'utf8');
    const given = Buffer.from(signature.trim().toLowerCase(), 'utf8');
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) return 'invalid-signature';

    let body: { VideoLibraryId?: unknown; VideoGuid?: unknown; Status?: unknown };
    try {
      body = JSON.parse(rawBody);
    } catch {
      return null;
    }
    if (typeof body?.VideoGuid !== 'string' || typeof body.Status !== 'number') return null;
    if (String(body.VideoLibraryId) !== this.cfg.libraryId) return null;
    return { provider_id: body.VideoGuid, status: webhookStatus(body.Status), deleted: body.Status === 32 };
  }
}
