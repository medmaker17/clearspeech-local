import {
  computeToolbarBadge,
  createInitialState,
  cycleNextPreset,
  evaluateCapturedTabUpdate,
  extractHostname,
  extractOrigin,
  isRestrictedTabUrl,
  PRESET_CONFIGS,
  resolveActivePreset,
  type ExtensionState,
  type SitePref,
  type SmartPresetId,
} from './lifecycle';
import type { MusicStrength } from '../dsp/audio-options';
import type { SfxProtectionMode } from '../dsp/sfx-arbiter';
import { ALL_MODEL_IDS } from '../worker/model-catalog';
import { checkForUpdates } from '../shared/update-checker';
import type { ExecutionBackend, ModelId } from '../worker/engines/types';

let state: ExtensionState = createInitialState('dpdfnet_hr', 'desktop');
let offscreenCreating: Promise<void> | null = null;
let pendingUpdateVersion: string | null = null;
const OFFSCREEN_URL = 'offscreen.html';
const VALID_MODELS = new Set<ModelId>(ALL_MODEL_IDS);

async function loadPersistedPrefs(): Promise<void> {
  const stored = await chrome.storage.local.get([
    'modelId',
    'backend',
    'wetMix',
    'smartScenes',
    'musicStrength',
    'sfxMode',
    'voiceClarity',
    'stemgenLicenseAccepted',
    'language',
    'rememberedSites',
    'sitePrefs',
  ]);
  if (typeof stored.modelId === 'string' && VALID_MODELS.has(stored.modelId as ModelId)) {
    state.modelId = stored.modelId as ModelId;
  }
  if (stored.backend === 'wasm' || stored.backend === 'webgpu') {
    state.backend = stored.backend;
  }
  if (typeof stored.wetMix === 'number') {
    state.wetMix = Math.max(0, Math.min(1, stored.wetMix));
  }
  if (typeof stored.smartScenes === 'boolean') {
    state.smartScenes = stored.smartScenes;
  }
  if (
    stored.musicStrength === 'off' ||
    stored.musicStrength === 'gentle' ||
    stored.musicStrength === 'balanced' ||
    stored.musicStrength === 'ultra'
  ) {
    state.musicStrength = stored.musicStrength;
  }
  if (stored.sfxMode === 'off' || stored.sfxMode === 'standard' || stored.sfxMode === 'extended') {
    state.sfxMode = stored.sfxMode;
  }
  if (typeof stored.voiceClarity === 'boolean') {
    state.voiceClarity = stored.voiceClarity;
  }
  state.activePreset = resolveActivePreset(state);
  if (typeof stored.stemgenLicenseAccepted === 'boolean') {
    state.stemgenLicenseAccepted = stored.stemgenLicenseAccepted;
  }
  if (stored.language === 'ar' || stored.language === 'en') {
    state.language = stored.language;
  }
  if (Array.isArray(stored.rememberedSites)) {
    state.rememberedSites = stored.rememberedSites
      .filter((s): s is string => typeof s === 'string' && s.length > 0)
      .slice(-200);
  }
  if (stored.sitePrefs && typeof stored.sitePrefs === 'object' && !Array.isArray(stored.sitePrefs)) {
    const cleanPrefs: Record<string, SitePref> = {};
    for (const [host, raw] of Object.entries(stored.sitePrefs as Record<string, unknown>).slice(-200)) {
      if (!host || !raw || typeof raw !== 'object') continue;
      const r = raw as Partial<SitePref>;
      if (typeof r.wetMix === 'number' && Number.isFinite(r.wetMix) && typeof r.smartScenes === 'boolean') {
        cleanPrefs[host] = {
          wetMix: Math.max(0, Math.min(1, r.wetMix)),
          smartScenes: r.smartScenes,
          ...(r.musicStrength === 'off' ||
          r.musicStrength === 'gentle' ||
          r.musicStrength === 'balanced' ||
          r.musicStrength === 'ultra'
            ? { musicStrength: r.musicStrength }
            : {}),
          ...(r.sfxMode === 'off' || r.sfxMode === 'standard' || r.sfxMode === 'extended'
            ? { sfxMode: r.sfxMode }
            : {}),
          ...(typeof r.voiceClarity === 'boolean' ? { voiceClarity: r.voiceClarity } : {}),
          ...(r.preset === 'auto' ||
          r.preset === 'cinema_sfx' ||
          r.preset === 'strong' ||
          r.preset === 'gentle'
            ? { preset: r.preset }
            : {}),
        };
      }
    }
    state.sitePrefs = cleanPrefs;
  }
  // Never leave StemgenRT active if license not accepted
  if (state.modelId === 'stemgen_rt' && !state.stemgenLicenseAccepted) {
    state.modelId = 'dpdfnet_hr';
  }
}

const prefsReady = loadPersistedPrefs();

async function runBackgroundUpdateCheck(): Promise<void> {
  try {
    const currentVersion = chrome.runtime.getManifest?.().version ?? '0.0.0';
    const res = await checkForUpdates(currentVersion, { force: false });
    pendingUpdateVersion = res.updateAvailable && !res.dismissed ? res.latestVersion : null;
    await updateToolbarBadge();
  } catch {
    // Silent offline fallback
  }
}

void prefsReady.then(() => runBackgroundUpdateCheck());

async function ensureOffscreen(): Promise<void> {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
  });
  if (contexts.length > 0) return;
  if (offscreenCreating) {
    await offscreenCreating;
    return;
  }
  offscreenCreating = chrome.offscreen
    .createDocument({
      url: OFFSCREEN_URL,
      reasons: [chrome.offscreen.Reason.USER_MEDIA, chrome.offscreen.Reason.AUDIO_PLAYBACK],
      justification: 'Capture active tab audio and run local neural speech/music separation.',
    })
    .finally(() => {
      offscreenCreating = null;
    });
  await offscreenCreating;
}

async function closeOffscreenIfOpen(): Promise<void> {
  try {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
    });
    if (contexts.length > 0) {
      await chrome.offscreen.closeDocument();
    }
  } catch {
    // Ignore if already closed
  }
}

let lastBadgeKey = '';

async function updateToolbarBadge(): Promise<void> {
  if (!chrome.action?.setBadgeText) return;
  let activeHost: string | null = null;
  if (!state.active) {
    try {
      const tab = await getTargetNormalTab();
      activeHost = extractHostname(tab?.url);
    } catch {
      activeHost = null;
    }
  }
  const badge = computeToolbarBadge(state, activeHost);
  const showUpdateBadge = !state.active && !badge.text && Boolean(pendingUpdateVersion);
  const finalText = showUpdateBadge ? '↑' : badge.text;
  const finalColor = showUpdateBadge ? '#e8a849' : badge.color;
  const key = `${finalText}|${finalColor}|${pendingUpdateVersion ?? ''}`;
  if (key === lastBadgeKey) return;
  lastBadgeKey = key;
  try {
    await chrome.action.setBadgeText({ text: finalText });
    if (finalText && chrome.action.setBadgeBackgroundColor) {
      await chrome.action.setBadgeBackgroundColor({ color: finalColor });
    }
    if (chrome.action.setTitle) {
      const title = showUpdateBadge
        ? `ClearSpeech Local — تحديث جديد متاح v${pendingUpdateVersion}`
        : 'ClearSpeech Local — كلام واضح';
      await chrome.action.setTitle({ title });
    }
  } catch {
    // Ignore badge errors in unsupported contexts
  }
}

function notifyContentTabs(prevTabId?: number | null): void {
  if (typeof prevTabId === 'number' && prevTabId !== state.capturedTabId) {
    chrome.tabs
      .sendMessage(prevTabId, {
        type: 'PAGE_STATE_UPDATE',
        activeForTab: false,
        bypass: state.bypass,
        language: state.language,
        activePreset: state.activePreset,
        musicReductionDb: null,
        sustainedSfx: false,
        sceneState: null,
      })
      .catch(() => {});
  }
  if (state.active && state.capturedTabId !== null) {
    chrome.tabs
      .sendMessage(state.capturedTabId, {
        type: 'PAGE_STATE_UPDATE',
        activeForTab: true,
        bypass: state.bypass,
        language: state.language,
        activePreset: state.activePreset,
        musicReductionDb: state.musicReductionDb ?? null,
        sustainedSfx: Boolean(state.sceneTelemetry?.sustainedSfx),
        sceneState: state.sceneTelemetry?.state ?? null,
      })
      .catch(() => {});
  } else if (!state.active) {
    void getTargetNormalTab()
      .then((tab) => {
        if (tab?.id && tab.id !== prevTabId) {
          chrome.tabs
            .sendMessage(tab.id, {
              type: 'PAGE_STATE_UPDATE',
              activeForTab: false,
              bypass: state.bypass,
              language: state.language,
              activePreset: state.activePreset,
              musicReductionDb: null,
              sustainedSfx: false,
              sceneState: null,
            })
            .catch(() => {});
        }
      })
      .catch(() => {});
  }
}

function broadcastState(prevTabId?: number | null): void {
  void updateToolbarBadge();
  notifyContentTabs(prevTabId);
  chrome.runtime.sendMessage({ type: 'STATE_UPDATE', state }).catch(() => {});
}

async function getTargetNormalTab(): Promise<chrome.tabs.Tab | undefined> {
  const [focused] = await chrome.tabs.query({
    active: true,
    windowType: 'normal',
    lastFocusedWindow: true,
  });
  if (focused) return focused;
  const [anyNormal] = await chrome.tabs.query({ active: true, windowType: 'normal' });
  return anyNormal;
}

async function stopCapture(reason: string): Promise<void> {
  const prevTabId = state.capturedTabId;
  try {
    await chrome.runtime.sendMessage({ type: 'OFFSCREEN_STOP' }).catch(() => {});
  } finally {
    await closeOffscreenIfOpen();
    state.active = false;
    state.capturedTabId = null;
    state.capturedOrigin = null;
    state.capturedTitle = null;
    state.status = 'idle';
    state.stopReason = reason;
    state.measuredLatencyMs = null;
    state.measuredDelaySamples = null;
    state.underruns = 0;
    state.activeGraphId = 0;
    state.statsSeq = 0;
    state.heapMb = null;
    state.audioMetrics = null;
    state.telemetry = null;
    state.sceneTelemetry = null;
    state.musicReductionDb = null;
    state.modelSwitching = false;
    broadcastState(prevTabId);
  }
}

async function persistSitePrefForHost(hostname: string | null, preset?: SmartPresetId): Promise<void> {
  if (!hostname) return;
  const nextPrefs: Record<string, SitePref> = { ...(state.sitePrefs ?? {}) };
  nextPrefs[hostname] = {
    wetMix: state.wetMix,
    smartScenes: state.smartScenes,
    musicStrength: state.musicStrength,
    sfxMode: state.sfxMode,
    voiceClarity: state.voiceClarity,
    ...(preset ? { preset } : {}),
  };
  const keys = Object.keys(nextPrefs);
  if (keys.length > 200) {
    for (const k of keys.slice(0, keys.length - 200)) {
      delete nextPrefs[k];
    }
  }
  state.sitePrefs = nextPrefs;
  await chrome.storage.local.set({ sitePrefs: nextPrefs });
}

async function startCaptureOnTab(tab: chrome.tabs.Tab): Promise<{ ok: boolean; error?: string }> {
  await prefsReady;
  if (!tab.id) {
    return { ok: false, error: 'NO_ACTIVE_TAB' };
  }
  if (isRestrictedTabUrl(tab.url)) {
    state.status = 'error';
    state.error = 'RESTRICTED_PAGE';
    broadcastState();
    return { ok: false, error: 'RESTRICTED_PAGE' };
  }
  if (state.modelId === 'stemgen_rt' && !state.stemgenLicenseAccepted) {
    state.status = 'error';
    state.error = 'NC_LICENSE_REQUIRED';
    broadcastState();
    return { ok: false, error: 'NC_LICENSE_REQUIRED' };
  }

  const wasIdle = !state.active;
  if (state.active) {
    await stopCapture('restarting');
  }

  const hostname = extractHostname(tab.url);
  if (wasIdle && hostname && state.sitePrefs?.[hostname]) {
    const sp = state.sitePrefs[hostname];
    state.wetMix = sp.wetMix;
    state.smartScenes = sp.smartScenes;
    if (sp.musicStrength) state.musicStrength = sp.musicStrength;
    if (sp.sfxMode) state.sfxMode = sp.sfxMode;
    if (typeof sp.voiceClarity === 'boolean') state.voiceClarity = sp.voiceClarity;
    state.activePreset = resolveActivePreset(state);
  }

  state.status = 'starting';
  state.error = null;
  state.stopReason = null;
  broadcastState();

  try {
    const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
    await ensureOffscreen();

    const resp = await chrome.runtime.sendMessage({
      type: 'OFFSCREEN_START',
      streamId,
      modelId: state.modelId,
      backend: state.backend,
      bypass: state.bypass,
      wetMix: state.wetMix,
      smartScenes: state.smartScenes,
      musicStrength: state.musicStrength,
      sfxMode: state.sfxMode,
      voiceClarity: state.voiceClarity,
    });

    if (!resp?.ok) {
      throw new Error(resp?.error || 'OFFSCREEN_START_FAILED');
    }

    state.active = true;
    state.capturedTabId = tab.id;
    state.capturedOrigin = extractOrigin(tab.url);
    state.capturedTitle = tab.title ?? 'Active Tab';
    state.status = 'active';
    state.error = null;
    state.activeGraphId = typeof resp.activeGraphId === 'number' ? resp.activeGraphId : state.activeGraphId + 1;
    state.statsSeq = 0;
    state.measuredLatencyMs = null;
    state.measuredDelaySamples = null;
    state.underruns = 0;
    state.audioMetrics = null;
    state.telemetry = null;
    state.sceneTelemetry = null;
    state.musicReductionDb = null;
    state.modelSwitching = false;
    const hostname = extractHostname(tab.url);
    if (hostname && !state.rememberedSites.includes(hostname)) {
      state.rememberedSites = [...state.rememberedSites.slice(-199), hostname];
      await chrome.storage.local.set({ rememberedSites: state.rememberedSites });
    }
    broadcastState();
    return { ok: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await closeOffscreenIfOpen();
    state.active = false;
    state.capturedTabId = null;
    state.capturedOrigin = null;
    state.capturedTitle = null;
    state.status = 'error';
    state.error = msg;
    broadcastState();
    return { ok: false, error: msg };
  }
}

chrome.tabs.onRemoved.addListener((tabId) => {
  if (state.active && state.capturedTabId === tabId) {
    void stopCapture('tab_closed');
  }
});

chrome.tabs.onActivated.addListener(() => {
  void updateToolbarBadge();
});

async function applyPreset(preset: SmartPresetId): Promise<void> {
  const cfg = PRESET_CONFIGS[preset];
  state.wetMix = cfg.wetMix;
  state.smartScenes = cfg.smartScenes;
  state.musicStrength = cfg.musicStrength;
  state.sfxMode = cfg.sfxMode;
  state.voiceClarity = cfg.voiceClarity;
  state.activePreset = preset;
  await chrome.storage.local.set({
    wetMix: state.wetMix,
    smartScenes: state.smartScenes,
    musicStrength: state.musicStrength,
    sfxMode: state.sfxMode,
    voiceClarity: state.voiceClarity,
  });
  if (state.active) {
    await chrome.runtime.sendMessage({ type: 'OFFSCREEN_SET_WET_MIX', wetMix: state.wetMix }).catch(() => {});
    await chrome.runtime
      .sendMessage({ type: 'OFFSCREEN_SET_SMART_SCENES', enabled: state.smartScenes })
      .catch(() => {});
    await chrome.runtime
      .sendMessage({
        type: 'OFFSCREEN_SET_AUDIO_OPTIONS',
        musicStrength: state.musicStrength,
        sfxMode: state.sfxMode,
        voiceClarity: state.voiceClarity,
      })
      .catch(() => {});
    await persistSitePrefForHost(extractHostname(state.capturedOrigin ?? undefined), preset);
  }
  broadcastState();
}

chrome.commands?.onCommand?.addListener((command) => {
  void (async () => {
    await prefsReady;
    if (command === 'toggle-capture') {
      if (state.active) {
        await stopCapture('command_toggle');
      } else {
        const activeTab = await getTargetNormalTab();
        if (activeTab) {
          await startCaptureOnTab(activeTab);
        }
      }
      return;
    }
    if (command === 'toggle-bypass') {
      state.bypass = !state.bypass;
      if (state.active) {
        await chrome.runtime.sendMessage({ type: 'OFFSCREEN_SET_BYPASS', bypass: state.bypass }).catch(() => {});
      }
      broadcastState();
      return;
    }
    if (command === 'cycle-preset') {
      const next = cycleNextPreset(state.activePreset);
      await applyPreset(next);
    }
  })();
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (!state.active && tab.active && (changeInfo.url || changeInfo.status === 'complete')) {
    void updateToolbarBadge();
  }
  const decision = evaluateCapturedTabUpdate(state, tabId, changeInfo, tab);
  if (decision.action === 'ignore') return;
  if (decision.action === 'stop') {
    void stopCapture(decision.reason);
    return;
  }
  if (decision.title && decision.title !== state.capturedTitle) {
    state.capturedTitle = decision.title;
    broadcastState();
  }
  if (decision.softReset) {
    chrome.runtime.sendMessage({ type: 'OFFSCREEN_SOFT_RESET' }).catch(() => {});
  }
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) return false;
  if (!msg || typeof msg !== 'object') return false;

  (async () => {
    await prefsReady;

    if (msg.type === 'GET_STATE') {
      const activeTab = await getTargetNormalTab();
      sendResponse({
        state,
        currentTab: activeTab
          ? { id: activeTab.id ?? null, title: activeTab.title ?? '', url: activeTab.url }
          : null,
      });
      return;
    }

    if (msg.type === 'START_CAPTURE') {
      const activeTab = await getTargetNormalTab();
      if (!activeTab) {
        sendResponse({ ok: false, error: 'NO_ACTIVE_TAB' });
        return;
      }
      const res = await startCaptureOnTab(activeTab);
      sendResponse({ ...res, state });
      return;
    }

    if (msg.type === 'PAGE_GET_STATE') {
      const tabId = sender.tab?.id ?? null;
      sendResponse({
        ok: true,
        activeForTab: Boolean(state.active && tabId !== null && state.capturedTabId === tabId),
        bypass: state.bypass,
        language: state.language,
        activePreset: state.activePreset,
        musicReductionDb: state.musicReductionDb ?? null,
        sustainedSfx: Boolean(state.sceneTelemetry?.sustainedSfx),
        sceneState: state.sceneTelemetry?.state ?? null,
      });
      return;
    }

    if (msg.type === 'PAGE_TOGGLE_CAPTURE') {
      const tab = sender.tab;
      if (!tab?.id) {
        sendResponse({ ok: false, error: 'NO_ACTIVE_TAB' });
        return;
      }
      if (state.active && state.capturedTabId === tab.id) {
        await stopCapture('page_button_stopped');
        sendResponse({ ok: true, active: false, state });
        return;
      }
      const res = await startCaptureOnTab(tab);
      sendResponse({ ...res, active: res.ok, state });
      return;
    }

    if (msg.type === 'PAGE_TOGGLE_BYPASS') {
      const tabId = sender.tab?.id ?? null;
      if (!state.active || tabId === null || state.capturedTabId !== tabId) {
        sendResponse({ ok: false, error: 'NOT_CAPTURING_TAB' });
        return;
      }
      state.bypass = !state.bypass;
      await chrome.runtime.sendMessage({ type: 'OFFSCREEN_SET_BYPASS', bypass: state.bypass }).catch(() => {});
      broadcastState();
      sendResponse({ ok: true, bypass: state.bypass, state });
      return;
    }

    if (msg.type === 'PAGE_CYCLE_PRESET') {
      const next = cycleNextPreset(state.activePreset);
      await applyPreset(next);
      sendResponse({ ok: true, activePreset: state.activePreset, state });
      return;
    }

    if (msg.type === 'START_CAPTURE_TAB') {
      let targetTab: chrome.tabs.Tab | undefined;
      if (typeof msg.tabId === 'number' && Number.isInteger(msg.tabId) && msg.tabId > 0) {
        try {
          const t = await chrome.tabs.get(msg.tabId);
          if (t && !isRestrictedTabUrl(t.url)) {
            targetTab = t;
          }
        } catch {
          targetTab = undefined;
        }
      }
      if (!targetTab) {
        const tabs = await chrome.tabs.query({ windowType: 'normal' });
        const httpTabs = tabs.filter(
          (t) =>
            typeof t.url === 'string' &&
            (t.url.startsWith('http://') || t.url.startsWith('https://')) &&
            !isRestrictedTabUrl(t.url)
        );
        targetTab = httpTabs.find((t) => t.audible) ?? httpTabs[0];
      }
      if (!targetTab?.id) {
        sendResponse({ ok: false, error: 'NO_ACTIVE_TAB' });
        return;
      }
      await chrome.tabs.update(targetTab.id, { active: true }).catch(() => {});
      const res = await startCaptureOnTab(targetTab);
      sendResponse({ ...res, state });
      return;
    }

    if (msg.type === 'OPEN_PREPARE_URL' && typeof msg.url === 'string') {
      const tabParam = sender.tab?.id ? `&sourceTabId=${sender.tab.id}` : '';
      const url = chrome.runtime.getURL(`prepare.html?url=${encodeURIComponent(msg.url)}${tabParam}`);
      await chrome.tabs.create({ url });
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === 'MOVE_CAPTURE') {
      const activeTab = await getTargetNormalTab();
      if (!activeTab) {
        sendResponse({ ok: false, error: 'NO_ACTIVE_TAB' });
        return;
      }
      const res = await startCaptureOnTab(activeTab);
      sendResponse({ ...res, state });
      return;
    }

    if (msg.type === 'STOP_CAPTURE') {
      await stopCapture('user_stopped');
      sendResponse({ ok: true, state });
      return;
    }

    if (msg.type === 'SET_BYPASS') {
      state.bypass = Boolean(msg.bypass);
      if (state.active) {
        await chrome.runtime.sendMessage({ type: 'OFFSCREEN_SET_BYPASS', bypass: state.bypass }).catch(() => {});
      }
      broadcastState();
      sendResponse({ ok: true, state });
      return;
    }

    if (msg.type === 'SET_SMART_SCENES') {
      state.smartScenes = Boolean(msg.enabled);
      state.activePreset = resolveActivePreset(state);
      await chrome.storage.local.set({ smartScenes: state.smartScenes });
      if (state.active) {
        await chrome.runtime
          .sendMessage({ type: 'OFFSCREEN_SET_SMART_SCENES', enabled: state.smartScenes })
          .catch(() => {});
        await persistSitePrefForHost(extractHostname(state.capturedOrigin ?? undefined));
      }
      broadcastState();
      sendResponse({ ok: true, state });
      return;
    }

    if (msg.type === 'SET_WET_MIX') {
      const raw = Number(msg.wetMix);
      if (!Number.isFinite(raw)) {
        sendResponse({ ok: false, error: 'INVALID_WET_MIX', state });
        return;
      }
      state.wetMix = Math.max(0, Math.min(1, raw));
      state.activePreset = resolveActivePreset(state);
      await chrome.storage.local.set({ wetMix: state.wetMix });
      if (state.active) {
        await chrome.runtime.sendMessage({ type: 'OFFSCREEN_SET_WET_MIX', wetMix: state.wetMix }).catch(() => {});
        await persistSitePrefForHost(extractHostname(state.capturedOrigin ?? undefined));
      }
      broadcastState();
      sendResponse({ ok: true, state });
      return;
    }

    if (msg.type === 'SET_MUSIC_STRENGTH') {
      const val = msg.musicStrength as MusicStrength;
      if (val !== 'off' && val !== 'gentle' && val !== 'balanced' && val !== 'ultra') {
        sendResponse({ ok: false, error: 'INVALID_MUSIC_STRENGTH', state });
        return;
      }
      state.musicStrength = val;
      state.activePreset = resolveActivePreset(state);
      await chrome.storage.local.set({ musicStrength: state.musicStrength });
      if (state.active) {
        await chrome.runtime
          .sendMessage({
            type: 'OFFSCREEN_SET_AUDIO_OPTIONS',
            musicStrength: state.musicStrength,
          })
          .catch(() => {});
        await persistSitePrefForHost(extractHostname(state.capturedOrigin ?? undefined));
      }
      broadcastState();
      sendResponse({ ok: true, state });
      return;
    }

    if (msg.type === 'SET_SFX_MODE') {
      const val = msg.sfxMode as SfxProtectionMode;
      if (val !== 'off' && val !== 'standard' && val !== 'extended') {
        sendResponse({ ok: false, error: 'INVALID_SFX_MODE', state });
        return;
      }
      state.sfxMode = val;
      state.activePreset = resolveActivePreset(state);
      await chrome.storage.local.set({ sfxMode: state.sfxMode });
      if (state.active) {
        await chrome.runtime
          .sendMessage({
            type: 'OFFSCREEN_SET_AUDIO_OPTIONS',
            sfxMode: state.sfxMode,
          })
          .catch(() => {});
        await persistSitePrefForHost(extractHostname(state.capturedOrigin ?? undefined));
      }
      broadcastState();
      sendResponse({ ok: true, state });
      return;
    }

    if (msg.type === 'SET_VOICE_CLARITY') {
      state.voiceClarity = Boolean(msg.enabled);
      state.activePreset = resolveActivePreset(state);
      await chrome.storage.local.set({ voiceClarity: state.voiceClarity });
      if (state.active) {
        await chrome.runtime
          .sendMessage({
            type: 'OFFSCREEN_SET_AUDIO_OPTIONS',
            voiceClarity: state.voiceClarity,
          })
          .catch(() => {});
        await persistSitePrefForHost(extractHostname(state.capturedOrigin ?? undefined));
      }
      broadcastState();
      sendResponse({ ok: true, state });
      return;
    }

    if (msg.type === 'SET_PRESET') {
      const rawPreset = msg.preset === 'ultra_music' ? 'strong' : msg.preset;
      const preset = rawPreset as SmartPresetId;
      if (
        preset !== 'auto' &&
        preset !== 'cinema_sfx' &&
        preset !== 'strong' &&
        preset !== 'gentle'
      ) {
        sendResponse({ ok: false, error: 'INVALID_PRESET', state });
        return;
      }
      await applyPreset(preset);
      sendResponse({ ok: true, state });
      return;
    }

    if (msg.type === 'ACCEPT_STEMGEN_LICENSE') {
      state.stemgenLicenseAccepted = true;
      await chrome.storage.local.set({ stemgenLicenseAccepted: true });
      broadcastState();
      sendResponse({ ok: true, state });
      return;
    }

    if (msg.type === 'SET_MODEL') {
      const nextModel = msg.modelId as ModelId;
      if (!VALID_MODELS.has(nextModel)) {
        sendResponse({ ok: false, error: 'INVALID_MODEL', state });
        return;
      }
      if (nextModel === 'stemgen_rt' && !state.stemgenLicenseAccepted) {
        sendResponse({ ok: false, error: 'NC_LICENSE_REQUIRED', state });
        return;
      }
      if (state.active) {
        const prevModel = state.modelId;
        state.modelSwitching = true;
        broadcastState();
        const resp = await chrome.runtime
          .sendMessage({ type: 'OFFSCREEN_SWITCH_ENGINE', modelId: nextModel, backend: state.backend })
          .catch(() => ({ ok: false, error: 'SWITCH_FAILED', activeModelId: prevModel }));
        state.modelSwitching = false;
        if (!resp?.ok) {
          // Rollback cleanly: previous engine continues playing audio!
          state.modelId = (resp?.activeModelId as ModelId) ?? prevModel;
          state.status = 'active';
          state.error = resp?.error || 'SWITCH_FAILED';
          broadcastState();
          sendResponse({ ok: false, error: state.error, state });
          return;
        }
        state.activeGraphId =
          typeof resp.activeGraphId === 'number' ? resp.activeGraphId : state.activeGraphId + 1;
        state.statsSeq = 0;
        state.measuredLatencyMs = null;
        state.measuredDelaySamples = null;
        state.underruns = 0;
        state.audioMetrics = null;
        state.telemetry = null;
        state.sceneTelemetry = null;
      }
      state.modelId = nextModel;
      state.error = null;
      await chrome.storage.local.set({ modelId: nextModel });
      broadcastState();
      sendResponse({ ok: true, state });
      return;
    }

    if (msg.type === 'SET_BACKEND') {
      const nextBackend: ExecutionBackend = msg.backend === 'webgpu' ? 'webgpu' : 'wasm';
      if (state.active) {
        const prevBackend = state.backend;
        const resp = await chrome.runtime
          .sendMessage({ type: 'OFFSCREEN_SWITCH_ENGINE', modelId: state.modelId, backend: nextBackend })
          .catch(() => ({ ok: false, error: 'BACKEND_SWITCH_FAILED' }));
        if (!resp?.ok) {
          state.backend = prevBackend;
          state.error = resp?.error || 'BACKEND_SWITCH_FAILED';
          broadcastState();
          sendResponse({ ok: false, error: state.error, state });
          return;
        }
        state.activeGraphId =
          typeof resp.activeGraphId === 'number' ? resp.activeGraphId : state.activeGraphId + 1;
        state.statsSeq = 0;
        state.measuredLatencyMs = null;
        state.measuredDelaySamples = null;
        state.underruns = 0;
        state.audioMetrics = null;
        state.telemetry = null;
      }
      state.backend = nextBackend;
      state.error = null;
      await chrome.storage.local.set({ backend: state.backend });
      broadcastState();
      sendResponse({ ok: true, state });
      return;
    }

    if (msg.type === 'SET_LANGUAGE') {
      state.language = msg.language === 'en' ? 'en' : 'ar';
      await chrome.storage.local.set({ language: state.language });
      broadcastState();
      sendResponse({ ok: true, state });
      return;
    }

    if (msg.type === 'FORGET_SITE') {
      const rawHost =
        typeof msg.hostname === 'string'
          ? msg.hostname
          : typeof msg.host === 'string'
            ? msg.host
            : '';
      let host = rawHost.trim();
      if (!host) {
        const activeTab = await getTargetNormalTab();
        host = extractHostname(activeTab?.url) ?? '';
      }
      if (host) {
        state.rememberedSites = state.rememberedSites.filter((s) => s !== host);
        const nextPrefs: Record<string, SitePref> = { ...(state.sitePrefs ?? {}) };
        delete nextPrefs[host];
        state.sitePrefs = nextPrefs;
        await chrome.storage.local.set({
          rememberedSites: state.rememberedSites,
          sitePrefs: state.sitePrefs,
        });
        lastBadgeKey = '';
      }
      broadcastState();
      sendResponse({ ok: true, state });
      return;
    }

    if (msg.type === 'OFFSCREEN_STATUS') {
      if (
        typeof msg.graphId === 'number' &&
        state.activeGraphId > 0 &&
        msg.graphId !== state.activeGraphId
      ) {
        sendResponse({ ok: true, ignoredStale: true });
        return;
      }
      if (typeof msg.statsSeq === 'number') state.statsSeq = msg.statsSeq;
      if (msg.telemetry) state.telemetry = msg.telemetry;
      if (typeof msg.measuredLatencyMs === 'number') state.measuredLatencyMs = msg.measuredLatencyMs;
      if (typeof msg.measuredDelaySamples === 'number') state.measuredDelaySamples = msg.measuredDelaySamples;
      if (typeof msg.audioCtxBaseLatencyMs === 'number') state.audioCtxBaseLatencyMs = msg.audioCtxBaseLatencyMs;
      if (typeof msg.audioCtxOutputLatencyMs === 'number') state.audioCtxOutputLatencyMs = msg.audioCtxOutputLatencyMs;
      if (typeof msg.musicGate === 'number') state.musicGate = msg.musicGate;
      if (typeof msg.musicReductionDb === 'number') state.musicReductionDb = msg.musicReductionDb;
      if (msg.sceneTelemetry) state.sceneTelemetry = msg.sceneTelemetry;
      if (typeof msg.underruns === 'number') state.underruns = msg.underruns;
      if (typeof msg.heapMb === 'number') state.heapMb = msg.heapMb;
      if (msg.audioMetrics) state.audioMetrics = msg.audioMetrics;
      if (msg.error) {
        await stopCapture('stream_error');
        state.status = 'error';
        state.error = String(msg.error);
      }
      broadcastState();
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === 'UPDATE_STATUS_SYNC') {
      pendingUpdateVersion =
        msg.updateAvailable === true &&
        msg.dismissed !== true &&
        typeof msg.latestVersion === 'string' &&
        msg.latestVersion.length > 0
          ? msg.latestVersion
          : null;
      lastBadgeKey = '';
      await updateToolbarBadge();
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === 'OFFSCREEN_KEEPALIVE') {
      sendResponse({ ok: true });
    }
  })();

  return true;
});
