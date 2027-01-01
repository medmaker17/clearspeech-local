import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ExtensionState } from '../src/background/lifecycle';
import { AUTO_AUDIO } from '../src/dsp/audio-options';

vi.mock('../src/shared/update-checker', () => ({
  checkForUpdates: async () => ({ updateAvailable: false }),
}));

afterEach(() => vi.unstubAllGlobals());

describe('Auto-only upgrade', () => {
  it.each(['desktop', 'mobile'])('ignores retired global and per-site controls on %s', async platform => {
    const onMessage = { addListener: vi.fn() };
    const event = { addListener: vi.fn() };
    const oldAudio = {
      activePreset: 'strong', musicStrength: 'ultra', wetMix: 0.5,
      smartScenes: false, voiceClarity: true, sfxMode: 'extended',
    };
    const get = vi.fn(async () => ({
      ...oldAudio,
      sitePrefs: { 'example.org': oldAudio },
      language: 'en', rememberedSites: ['example.org'], modelId: 'gtcrn',
    }));
    vi.stubGlobal('chrome', {
      storage: { local: { get } },
      runtime: { id: 'test', onMessage },
      tabs: {
        onUpdated: event, onActivated: event, onRemoved: event,
        query: async () => [{ id: 7, url: 'https://example.org/' }],
      },
    });
    if (platform === 'desktop') {
      await import('../src/background/service-worker');
    } else {
      vi.stubGlobal('__APP_PLATFORM__', platform);
      vi.stubGlobal('__DEFAULT_MODEL__', 'dpdfnet_hr');
      vi.stubGlobal('__MOBILE_TARGET__', 'chromium');
      await import('../src/mobile/background-mobile');
    }
    const listener = onMessage.addListener.mock.calls[0][0];
    const { state } = await new Promise<{ state: ExtensionState }>(resolve => {
      listener({ type: 'GET_STATE' }, { id: 'test' }, resolve);
    });
    expect(state).toMatchObject({
      ...AUTO_AUDIO, activePreset: 'auto', language: 'en', modelId: 'gtcrn',
      rememberedSites: ['example.org'], platform,
    });
    expect(get).toHaveBeenCalledWith([
      'modelId', 'backend', 'stemgenLicenseAccepted', 'language', 'rememberedSites',
    ]);
  });
});
