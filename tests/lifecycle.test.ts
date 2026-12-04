import { describe, expect, it } from 'vitest';
import { createInitialState, evaluateCapturedTabUpdate, isRestrictedTabUrl } from '../src/background/lifecycle';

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
});
