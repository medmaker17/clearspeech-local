import { describe, expect, it } from 'vitest';
import {
  computeToolbarBadge,
  createInitialState,
  evaluateCapturedTabUpdate,
  extractHostname,
  isRestrictedTabUrl,
} from '../src/background/lifecycle';

describe('Extension Lifecycle & Permissions', () => {
  it('flags restricted browser/store URLs', () => {
    expect(isRestrictedTabUrl('chrome://extensions')).toBe(true);
    expect(isRestrictedTabUrl('edge://settings')).toBe(true);
    expect(isRestrictedTabUrl('brave://flags')).toBe(true);
    expect(isRestrictedTabUrl('https://chromewebstore.google.com/detail/xyz')).toBe(true);
    expect(isRestrictedTabUrl('https://www.youtube.com/watch?v=123')).toBe(false);
  });

  it('keeps capture on same-origin navigation and stops on cross-origin navigation', () => {
    const state = {
      ...createInitialState(),
      active: true,
      capturedTabId: 7,
      capturedOrigin: 'https://example.com',
    };

    const sameOrigin = evaluateCapturedTabUpdate(
      state,
      7,
      { status: 'complete', url: 'https://example.com/video2' },
      { url: 'https://example.com/video2', title: 'Video 2' }
    );
    expect(sameOrigin).toEqual({ action: 'keep', title: 'Video 2', softReset: true });

    const crossOriginWithUrl = evaluateCapturedTabUpdate(
      state,
      7,
      { status: 'loading', url: 'https://other.org/' },
      { url: 'https://other.org/' }
    );
    expect(crossOriginWithUrl).toEqual({ action: 'stop', reason: 'cross_origin_navigation' });

    // activeTab revoked -> tab.url becomes undefined
    const crossOriginRevoked = evaluateCapturedTabUpdate(state, 7, { status: 'loading' }, {});
    expect(crossOriginRevoked).toEqual({ action: 'stop', reason: 'cross_origin_navigation' });
  });

  it('extracts hostnames and computes smart toolbar badges', () => {
    expect(extractHostname('https://www.youtube.com/watch?v=abc')).toBe('www.youtube.com');
    expect(extractHostname('chrome://extensions')).toBeNull();

    const base = createInitialState();
    expect(base.rememberedSites).toEqual([]);
    expect(base).not.toHaveProperty('sitePrefs');

    expect(computeToolbarBadge({ ...base, rememberedSites: ['www.youtube.com'] }, 'www.youtube.com')).toEqual({
      text: '•',
      color: '#e2a03f',
    });
    expect(computeToolbarBadge(base, 'www.youtube.com')).toEqual({ text: '', color: '#e2a03f' });
    expect(computeToolbarBadge({ ...base, active: true, bypass: true }, null)).toEqual({
      text: 'RAW',
      color: '#8a8378',
    });
    expect(
      computeToolbarBadge(
        {
          ...base,
          active: true,
          sceneTelemetry: {
            state: 'sfx_veto_restore',
            wetGain: 1,
            passthrough: 0,
            cleanContext: 0,
            repair: 0,
            activeEx: 0.1,
            p15Ex: 0.1,
            p25Er: 0.01,
            p50Ratio: 0.1,
            smartScenesEnabled: true,
            musicActivity: 0.1,
            sfxRestore: 0.9,
            speechActivity: 0.5,
            sfxProtectedCount: 1,
            sustainedSfx: false,
            sfxBed: 0,
            musicReductionDb: 0,
            contentProfile: 'sfx_rich',
            history: [],
          },
        },
        null
      )
    ).toEqual({ text: 'SFX', color: '#4cc38a' });
  });
});
