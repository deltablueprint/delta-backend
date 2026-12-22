import type { VideoProcessingStatus } from '@prisma/client';
import { config } from '../../config.js';
import type { Playback, VideoProvider } from './provider.js';

type PlayableAsset = {
  storage_url: string | null;
  provider: string | null;
  provider_id: string | null;
  processing_status: VideoProcessingStatus | null;
};

/**
 * Afspeel-URL voor een video-asset, of null als er (nog) niets af te spelen is.
 * Video's bij de gekoppelde provider krijgen een ondertekende, kort geldige URL; ze spelen pas
 * af als ze klaar zijn. Oudere assets met een gewone URL of een Vimeo/Mux-id werken zoals voorheen.
 * De toegangscontrole (inschrijving, drip, volgorde, inkijkles) gebeurt vóór deze aanroep.
 */
export function videoPlayback(a: PlayableAsset, provider: VideoProvider | null, now = new Date()): Playback | null {
  if (a.processing_status && a.processing_status !== 'ready') return null;
  if (provider && a.provider === provider.name && a.provider_id) return provider.playback(a.provider_id, config.video.playbackTtl, now);
  if (a.storage_url) return { url: a.storage_url, type: 'file', expires_at: null };
  if (!a.provider_id) return null;
  if (a.provider === 'vimeo') return { url: `https://player.vimeo.com/video/${encodeURIComponent(a.provider_id)}`, type: 'embed', expires_at: null };
  if (a.provider === 'mux') return { url: `https://stream.mux.com/${encodeURIComponent(a.provider_id)}.m3u8`, type: 'hls', expires_at: null };
  return null;
}
