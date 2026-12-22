import { config } from '../../config.js';
import { BunnyStreamProvider, MemoryBunnyApi } from './bunny.js';
import type { VideoProvider } from './provider.js';

export * from './provider.js';

/** Sleutels van de nepprovider (VIDEO_PROVIDER=fake). Enkel voor lokaal en tests. */
export const FAKE_BUNNY = {
  libraryId: '100001',
  apiKey: 'fake-api-key',
  tokenKey: 'fake-token-key',
  readOnlyApiKey: 'fake-readonly-key',
  playerBaseUrl: 'https://player.fake-video.invalid',
  tusEndpoint: 'https://video.fake-video.invalid/tusupload',
} as const;

/** Bunny Stream zonder netwerk: video's leven in het geheugen, URL's wijzen naar een onbestaand domein. */
export function fakeVideoProvider() {
  const api = new MemoryBunnyApi();
  return { provider: new BunnyStreamProvider({ ...FAKE_BUNNY }, api), api };
}

/** De videoprovider volgens de omgevingsvariabelen, of null als er geen ingesteld is. */
export function videoProviderFromConfig(): VideoProvider | null {
  const v = config.video;
  if (v.provider === 'bunny') return new BunnyStreamProvider(v.bunny);
  if (v.provider === 'fake') return fakeVideoProvider().provider;
  return null;
}
