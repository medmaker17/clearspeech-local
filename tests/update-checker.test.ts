import { describe, expect, it, vi } from 'vitest';
import {
  checkForUpdates,
  compareSemver,
  dismissUpdate,
  GITHUB_RELEASES_PAGE,
  isNewerVersion,
  normalizeVersion,
  sanitizeReleaseUrl,
  UPDATE_CACHE_TTL_MS,
  type UpdateCheckCache,
} from '../src/shared/update-checker';

describe('Update checker (SemVer, URL guard, caching & dismiss)', () => {
  it('normalizes and compares SemVer versions accurately', () => {
    expect(normalizeVersion('v0.3.1')).toBe('0.3.1');
    expect(normalizeVersion('V1.2.0-beta.1')).toBe('1.2.0-beta.1');
    expect(normalizeVersion('invalid')).toBeNull();

    expect(compareSemver('0.3.0', '0.3.1')).toBe(-1);
    expect(compareSemver('0.3.0', '0.3.0')).toBe(0);
    expect(compareSemver('0.4.0', '0.3.9')).toBe(1);
    expect(compareSemver('0.3.1-beta.1', '0.3.1')).toBe(-1);

    expect(isNewerVersion('0.3.0', 'v0.3.1')).toBe(true);
    expect(isNewerVersion('0.3.0', '0.4.0')).toBe(true);
    expect(isNewerVersion('0.3.0', '1.0.0')).toBe(true);
    expect(isNewerVersion('0.3.0', '0.3.0')).toBe(false);
    expect(isNewerVersion('0.3.0', '0.2.9')).toBe(false);
    expect(isNewerVersion('0.3.0', 'not-a-version')).toBe(false);
  });

  it('sanitizes release URLs strictly to the official repository', () => {
    const valid = 'https://github.com/medmaker17/clearspeech-local/releases/tag/v0.3.1';
    expect(sanitizeReleaseUrl(valid)).toBe(valid);
    expect(sanitizeReleaseUrl('http://github.com/medmaker17/clearspeech-local/releases/tag/v0.3.1')).toBe(
      GITHUB_RELEASES_PAGE
    );
    expect(sanitizeReleaseUrl('javascript:alert(1)')).toBe(GITHUB_RELEASES_PAGE);
    expect(sanitizeReleaseUrl('https://github.com/other/repo/releases/tag/v9.9.9')).toBe(
      GITHUB_RELEASES_PAGE
    );
  });

  it('fetches, caches for 12h, forces refresh, respects dismiss, and fails silently offline', async () => {
    let store: UpdateCheckCache | null = null;
    const loadCache = async () => store;
    const saveCache = async (c: UpdateCheckCache) => {
      store = c;
    };

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        tag_name: 'v0.3.1',
        html_url: 'https://github.com/medmaker17/clearspeech-local/releases/tag/v0.3.1',
        draft: false,
      }),
    });

    const t0 = 1_700_000_000_000;
    const first = await checkForUpdates('0.3.0', {
      now: t0,
      fetchFn: fetchMock as unknown as typeof fetch,
      loadCache,
      saveCache,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(first.updateAvailable).toBe(true);
    expect(first.latestVersion).toBe('0.3.1');
    expect(first.dismissed).toBe(false);
    expect(first.status).toBe('update');

    // Within 12h TTL -> uses cache, does not call fetch again
    const cached = await checkForUpdates('0.3.0', {
      now: t0 + UPDATE_CACHE_TTL_MS - 1000,
      fetchFn: fetchMock as unknown as typeof fetch,
      loadCache,
      saveCache,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(cached.updateAvailable).toBe(true);

    // Dismiss v0.3.1 -> dismissed flag becomes true
    await dismissUpdate('0.3.1', { loadCache, saveCache });
    const afterDismiss = await checkForUpdates('0.3.0', {
      now: t0 + 5000,
      fetchFn: fetchMock as unknown as typeof fetch,
      loadCache,
      saveCache,
    });
    expect(afterDismiss.updateAvailable).toBe(true);
    expect(afterDismiss.dismissed).toBe(true);

    // Newer version v0.3.2 with force:true -> bypasses cache and un-dismisses
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        tag_name: 'v0.3.2',
        html_url: 'https://github.com/medmaker17/clearspeech-local/releases/tag/v0.3.2',
        draft: false,
      }),
    });
    const newer = await checkForUpdates('0.3.0', {
      force: true,
      now: t0 + 6000,
      fetchFn: fetchMock as unknown as typeof fetch,
      loadCache,
      saveCache,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(newer.latestVersion).toBe('0.3.2');
    expect(newer.dismissed).toBe(false);

    // Offline failure with empty cache -> never throws, returns offline status
    const offline = await checkForUpdates('0.3.0', {
      now: t0,
      fetchFn: vi.fn().mockRejectedValue(new Error('network down')) as unknown as typeof fetch,
      loadCache: async () => null,
      saveCache: async () => {},
    });
    expect(offline.status).toBe('offline');
    expect(offline.updateAvailable).toBe(false);
  });
});
