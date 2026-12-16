/**
 * Een videoprovider achter één interface, zodat Bunny Stream later vervangen kan worden
 * (Vimeo, Mux, ...) zonder de routes te veranderen. De routes kennen enkel dit bestand.
 */

/** Verwerkingsstatus van een video die via de backend geüpload is (assets.processing_status). */
export type VideoStatus = 'uploading' | 'processing' | 'ready' | 'failed';

/** Hoe de frontend een afspeel-URL toont: iframe-speler, HLS-stream of gewoon bestand. */
export type PlaybackType = 'embed' | 'hls' | 'file';

export type Playback = { url: string; type: PlaybackType; expires_at: Date | null };

/** Alles wat de frontend nodig heeft om rechtstreeks bij de provider te uploaden (tus-protocol). */
export type UploadTicket = {
  protocol: 'tus';
  endpoint: string;
  headers: Record<string, string>;
  metadata: Record<string, string>;
  expires_at: Date;
};

export type WebhookEvent = {
  provider_id: string;
  /** null: een melding zonder statuswijziging (bv. ondertitels klaar); die wordt genegeerd. */
  status: VideoStatus | null;
  /** De video is bij de provider verwijderd. */
  deleted: boolean;
};

export class VideoProviderError extends Error {}

export interface VideoProvider {
  /** Waarde van assets.provider voor video's van deze provider. */
  readonly name: 'bunny';
  /** Maakt een lege video aan bij de provider en geeft zijn id terug. */
  createVideo(title: string): Promise<{ provider_id: string }>;
  /** Ondertekende, tijdelijke toegang om het bestand rechtstreeks te uploaden. */
  uploadTicket(providerId: string, title: string, ttlSeconds: number, now?: Date): UploadTicket;
  /** Ondertekende afspeel-URL, `ttlSeconds` geldig. */
  playback(providerId: string, ttlSeconds: number, now?: Date): Playback;
  /** Status en duur bij de provider; null als de video er niet (meer) is. */
  getVideo(providerId: string): Promise<{ status: VideoStatus; duration_seconds: number | null } | null>;
  deleteVideo(providerId: string): Promise<void>;
  /**
   * Controleert de handtekening van een webhook op de ruwe body en leest hem.
   * 'invalid-signature' als de handtekening ontbreekt of niet klopt, null als de body onleesbaar is.
   */
  parseWebhook(rawBody: string, headers: Record<string, string | string[] | undefined>): WebhookEvent | 'invalid-signature' | null;
}
