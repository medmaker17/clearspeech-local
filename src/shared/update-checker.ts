export const GITHUB_RELEASES_API =
  'https://api.github.com/repos/medmaker17/clearspeech-local/releases/latest';
export const GITHUB_RELEASES_PAGE =
  'https://github.com/medmaker17/clearspeech-local/releases/latest';
export const UPDATE_CACHE_TTL_MS = 12 * 60 * 60 * 1000;
export const UPDATE_STORAGE_KEY = 'updateCheckCache';

const OFFICIAL_RELEASE_PREFIX = 'https://github.com/medmaker17/clearspeech-local/releases';
const SEMVER_RE = /^[vV]?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;

export interface UpdateCheckCache {
  checkedAt: number;
  latestVersion: string;
  releaseUrl: string;
  dismissedVersion: string | null;
}

export interface UpdateStatus {
  currentVersion: string;
  latestVersion: string | null;
  releaseUrl: string;
  updateAvailable: boolean;
  dismissed: boolean;
  checkedAt: number | null;
  status: 'idle' | 'update' | 'up_to_date' | 'offline';
}

export interface UpdateCheckOptions {
  force?: boolean;
  now?: number;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
  loadCache?: () => Promise<Partial<UpdateCheckCache> | null>;
  saveCache?: (cache: UpdateCheckCache) => Promise<void>;
}

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string | null;
}

function parseSemver(raw: unknown): ParsedSemver | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const match = SEMVER_RE.exec(trimmed);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }
  return {
    major,
    minor,
    patch,
    prerelease: match[4] ?? null,
  };
}

/** Normalizes a SemVer string (stripping leading `v`/`V`) or returns `null` if invalid. */
export function normalizeVersion(raw: string): string | null {
  const p = parseSemver(raw);
  if (!p) return null;
  const base = `${p.major}.${p.minor}.${p.patch}`;
  return p.prerelease ? `${base}-${p.prerelease}` : base;
}

function comparePrerelease(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return 1; // stable > prerelease
  if (b === null) return -1;
  const aParts = a.split('.');
  const bParts = b.split('.');
  const len = Math.max(aParts.length, bParts.length);
  for (let i = 0; i < len; i++) {
    const pa = aParts[i];
    const pb = bParts[i];
    if (pa === undefined) return -1;
    if (pb === undefined) return 1;
    const aNum = /^\d+$/.test(pa);
    const bNum = /^\d+$/.test(pb);
    if (aNum && bNum) {
      const diff = Number(pa) - Number(pb);
      if (diff !== 0) return diff < 0 ? -1 : 1;
    } else if (aNum !== bNum) {
      return aNum ? -1 : 1;
    } else if (pa !== pb) {
      return pa < pb ? -1 : 1;
    }
  }
  return 0;
}

/** Compares two SemVer strings, returning `-1`, `0`, or `1`. */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return 0;
  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;
  return comparePrerelease(pa.prerelease, pb.prerelease);
}

/** Returns `true` iff both versions parse cleanly and `latest` is strictly newer than `current`. */
export function isNewerVersion(current: string, latest: string): boolean {
  if (!parseSemver(current) || !parseSemver(latest)) return false;
  return compareSemver(current, latest) < 0;
}

/** Restricts release links strictly to the official GitHub Releases path. */
export function sanitizeReleaseUrl(raw: unknown): string {
  if (typeof raw !== 'string') return GITHUB_RELEASES_PAGE;
  const trimmed = raw.trim();
  if (trimmed.startsWith(OFFICIAL_RELEASE_PREFIX)) {
    return trimmed;
  }
  return GITHUB_RELEASES_PAGE;
}

function getStorageArea(): chrome.storage.LocalStorageArea | null {
  const g = globalThis as { browser?: typeof chrome; chrome?: typeof chrome };
  const api = g.browser ?? g.chrome;
  return api?.storage?.local ?? null;
}

async function defaultLoadCache(): Promise<Partial<UpdateCheckCache> | null> {
  const storage = getStorageArea();
  if (!storage) return null;
  try {
    const res = await storage.get([UPDATE_STORAGE_KEY]);
    const val = res?.[UPDATE_STORAGE_KEY];
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      return val as Partial<UpdateCheckCache>;
    }
    return null;
  } catch {
    return null;
  }
}

async function defaultSaveCache(cache: UpdateCheckCache): Promise<void> {
  const storage = getStorageArea();
  if (!storage) return;
  try {
    await storage.set({ [UPDATE_STORAGE_KEY]: cache });
  } catch {
    // Ignore storage quota/permission errors
  }
}

function buildStatus(
  currentRaw: string,
  latestVersion: string | null,
  releaseUrl: string,
  checkedAt: number | null,
  dismissedVersion: string | null,
  fallbackStatus: 'idle' | 'offline'
): UpdateStatus {
  const currentVersion = normalizeVersion(currentRaw) ?? currentRaw.trim();
  const normalizedLatest = latestVersion ? normalizeVersion(latestVersion) : null;
  const updateAvailable =
    normalizedLatest !== null && isNewerVersion(currentVersion, normalizedLatest);
  const dismissed = Boolean(
    updateAvailable &&
      normalizedLatest &&
      dismissedVersion &&
      parseSemver(dismissedVersion) &&
      compareSemver(normalizedLatest, dismissedVersion) <= 0
  );
  const status: UpdateStatus['status'] = updateAvailable
    ? 'update'
    : normalizedLatest !== null
      ? 'up_to_date'
      : fallbackStatus;
  return {
    currentVersion,
    latestVersion: normalizedLatest,
    releaseUrl: sanitizeReleaseUrl(releaseUrl),
    updateAvailable,
    dismissed,
    checkedAt,
    status,
  };
}

/**
 * Checks GitHub Releases API for a newer version with a 12-hour local cache.
 * Never throws; returns cached state or `status: 'offline'` on network/API failure.
 */
export async function checkForUpdates(
  currentVersion: string,
  opts: UpdateCheckOptions = {}
): Promise<UpdateStatus> {
  const force = Boolean(opts.force);
  const now = typeof opts.now === 'number' && Number.isFinite(opts.now) ? opts.now : Date.now();
  const timeoutMs = opts.timeoutMs ?? 5000;
  const fetchFn = opts.fetchFn ?? globalThis.fetch;
  const loadCache = opts.loadCache ?? defaultLoadCache;
  const saveCache = opts.saveCache ?? defaultSaveCache;

  const cached = await loadCache().catch(() => null);
  const dismissedVersion =
    typeof cached?.dismissedVersion === 'string' ? normalizeVersion(cached.dismissedVersion) : null;
  const cachedLatest =
    typeof cached?.latestVersion === 'string' ? normalizeVersion(cached.latestVersion) : null;
  const cachedAt =
    typeof cached?.checkedAt === 'number' && Number.isFinite(cached.checkedAt)
      ? cached.checkedAt
      : null;
  const cachedUrl = sanitizeReleaseUrl(cached?.releaseUrl);

  if (!force && cachedLatest && cachedAt !== null && now - cachedAt >= 0 && now - cachedAt < UPDATE_CACHE_TTL_MS) {
    return buildStatus(currentVersion, cachedLatest, cachedUrl, cachedAt, dismissedVersion, 'idle');
  }

  if (typeof fetchFn !== 'function') {
    return buildStatus(currentVersion, cachedLatest, cachedUrl, cachedAt, dismissedVersion, 'offline');
  }

  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller
    ? setTimeout(() => {
        try {
          controller.abort();
        } catch {
          // ignore
        }
      }, timeoutMs)
    : null;

  try {
    const resp = await fetchFn(GITHUB_RELEASES_API, {
      method: 'GET',
      headers: { Accept: 'application/vnd.github+json' },
      cache: 'no-store',
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (!resp.ok) {
      return buildStatus(currentVersion, cachedLatest, cachedUrl, cachedAt, dismissedVersion, 'offline');
    }
    const data = (await resp.json()) as {
      tag_name?: unknown;
      html_url?: unknown;
      draft?: unknown;
    };
    if (data?.draft === true) {
      return buildStatus(currentVersion, cachedLatest, cachedUrl, cachedAt, dismissedVersion, 'offline');
    }
    const latest = typeof data?.tag_name === 'string' ? normalizeVersion(data.tag_name) : null;
    if (!latest) {
      return buildStatus(currentVersion, cachedLatest, cachedUrl, cachedAt, dismissedVersion, 'offline');
    }
    const releaseUrl = sanitizeReleaseUrl(data.html_url);
    const nextCache: UpdateCheckCache = {
      checkedAt: now,
      latestVersion: latest,
      releaseUrl,
      dismissedVersion,
    };
    await saveCache(nextCache).catch(() => {});
    return buildStatus(currentVersion, latest, releaseUrl, now, dismissedVersion, 'offline');
  } catch {
    return buildStatus(currentVersion, cachedLatest, cachedUrl, cachedAt, dismissedVersion, 'offline');
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }
}

/** Records that the user dismissed the update notification for `version`. */
export async function dismissUpdate(
  version: string,
  opts: Pick<UpdateCheckOptions, 'loadCache' | 'saveCache'> = {}
): Promise<void> {
  const normalized = normalizeVersion(version);
  if (!normalized) return;
  const loadCache = opts.loadCache ?? defaultLoadCache;
  const saveCache = opts.saveCache ?? defaultSaveCache;
  const cached = await loadCache().catch(() => null);
  const nextCache: UpdateCheckCache = {
    checkedAt:
      typeof cached?.checkedAt === 'number' && Number.isFinite(cached.checkedAt)
        ? cached.checkedAt
        : 0,
    latestVersion:
      typeof cached?.latestVersion === 'string'
        ? normalizeVersion(cached.latestVersion) ?? normalized
        : normalized,
    releaseUrl: sanitizeReleaseUrl(cached?.releaseUrl),
    dismissedVersion: normalized,
  };
  await saveCache(nextCache).catch(() => {});
}
