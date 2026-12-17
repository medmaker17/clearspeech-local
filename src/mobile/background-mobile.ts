import {
  computeToolbarBadge,
  createInitialState,
  evaluateCapturedTabUpdate,
  extractHostname,
  extractOrigin,
  isRestrictedTabUrl,
  PRESET_CONFIGS,
  resolveActivePreset,
  type ExtensionState,
  type SmartPresetId,
} from '../background/lifecycle';
import type { MusicStrength } from '../dsp/audio-options';
import type { SfxProtectionMode } from '../dsp/sfx-arbiter';
import { ALL_MODEL_IDS, isOptionalModelId, MODEL_CATALOG } from '../worker/model-catalog';
import { loadModelWeights } from '../worker/model-store';
import type { ExecutionBackend, ModelId } from '../worker/engines/types';

declare const __MOBILE_TARGET__: 'chromium' | 'firefox';
declare const __APP_PLATFORM__: 'desktop' | 'mobile';
declare const __DEFAULT_MODEL__: ModelId;

const extApi = (globalThis as { browser?: typeof chrome }).browser ?? chrome;
const VALID_MODELS = new Set<ModelId>(ALL_MODEL_IDS);

let state: ExtensionState = createInitialState(__DEFAULT_MODEL__, __APP_PLATFORM__);
const pendingFrameTokens = new Set<string>();

async function loadPersistedPrefs(): Promise<void> {
  const stored = await extApi.storage.local.get([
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
  if (state.modelId === 'stemgen_rt' && !state.stemgenLicenseAccepted) {
    state.modelId = __DEFAULT_MODEL__;
  }
}

const prefsReady = loadPersistedPrefs();

let lastBadgeKey = '';

async function updateToolbarBadge(): Promise<void> {
  if (!extApi.action?.setBadgeText) return;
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
  const key = `${badge.text}|${badge.color}`;
  if (key === lastBadgeKey) return;
  lastBadgeKey = key;
  try {
    await extApi.action.setBadgeText({ text: badge.text });
    if (badge.text && extApi.action.setBadgeBackgroundColor) {
      await extApi.action.setBadgeBackgroundColor({ color: badge.color });
    }
  } catch {
    // Ignore badge errors in unsupported contexts
  }
}

function broadcastState(): void {
  void updateToolbarBadge();
  extApi.runtime.sendMessage({ type: 'STATE_UPDATE', state }).catch(() => {});
}

async function getTargetNormalTab(): Promise<chrome.tabs.Tab | undefined> {
  const [focused] = await extApi.tabs.query({
    active: true,
    windowType: 'normal',
    lastFocusedWindow: true,
  });
  if (focused) return focused;
  const [anyNormal] = await extApi.tabs.query({ active: true, windowType: 'normal' });
  return anyNormal;
}

async function stopCapture(reason: string): Promise<void> {
  const tabId = state.capturedTabId;
  if (tabId !== null) {
    await extApi.tabs.sendMessage(tabId, { type: 'CS_MOBILE_STOP' }).catch(() => {});
  }
  state.active = false;
  state.capturedTabId = null;
  state.capturedOrigin = null;
  state.capturedTitle = null;
  state.status = 'idle';
  state.warning = null;
  state.stopReason = reason;
  state.measuredLatencyMs = null;
  state.measuredDelaySamples = null;
  state.underruns = 0;
  state.heapMb = null;
  state.audioMetrics = null;
  state.telemetry = null;
  state.sceneTelemetry = null;
  state.musicReductionDb = null;
  state.modelSwitching = false;
  broadcastState();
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

  if (state.active) {
    await stopCapture('restarting');
  }

  state.status = 'starting';
  state.error = null;
  state.warning = null;
  state.stopReason = null;
  broadcastState();

  try {
    await extApi.scripting.executeScript({
      target: { tabId: tab.id },
      files: ['content/mobile-capture.js'],
    });

    const resp = (await extApi.tabs.sendMessage(tab.id, {
      type: 'CS_MOBILE_START',
      modelId: state.modelId,
      backend: state.backend,
      bypass: state.bypass,
      wetMix: state.wetMix,
      smartScenes: state.smartScenes,
      musicStrength: state.musicStrength,
      sfxMode: state.sfxMode,
      voiceClarity: state.voiceClarity,
    })) as { ok?: boolean; error?: string; activeGraphId?: number };

    if (!resp?.ok) {
      throw new Error(resp?.error || 'MOBILE_CAPTURE_START_FAILED');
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
    state.musicGate = null;
    const hostname = extractHostname(tab.url);
    if (hostname && !state.rememberedSites.includes(hostname)) {
      state.rememberedSites = [...state.rememberedSites.slice(-199), hostname];
      await extApi.storage.local.set({ rememberedSites: state.rememberedSites });
    }
    broadcastState();
    return { ok: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await extApi.tabs.sendMessage(tab.id, { type: 'CS_MOBILE_STOP' }).catch(() => {});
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

extApi.tabs.onRemoved.addListener((tabId) => {
  if (state.active && state.capturedTabId === tabId) {
    void stopCapture('tab_closed');
  }
});

extApi.tabs.onActivated?.addListener(() => {
  void updateToolbarBadge();
});

extApi.commands?.onCommand?.addListener((command) => {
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
      if (state.active && state.capturedTabId !== null) {
        await extApi.tabs
          .sendMessage(state.capturedTabId, { type: 'CS_MOBILE_SET_BYPASS', bypass: state.bypass })
          .catch(() => {});
      }
      broadcastState();
    }
  })();
});

extApi.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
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
    // Same-origin full navigation replaces DOM, so re-inject cleanly if video exists
    void extApi.scripting
      .executeScript({ target: { tabId }, files: ['content/mobile-capture.js'] })
      .then(() =>
        extApi.tabs.sendMessage(tabId, {
          type: 'CS_MOBILE_START',
          modelId: state.modelId,
          backend: state.backend,
          bypass: state.bypass,
          wetMix: state.wetMix,
        })
      )
      .catch(() => {});
  }
});

// Firefox Android MV3 event page hosts the ONNX Worker directly without injecting an iframe
if (__MOBILE_TARGET__ === 'firefox') {
  extApi.runtime.onConnect.addListener((port) => {
    if (port.name !== 'clearspeech-mobile-audio') return;

    let worker: Worker | null = null;
    let audioChannel: MessageChannel | null = null;

    const cleanup = () => {
      if (audioChannel) {
        try {
          audioChannel.port2.onmessage = null;
          audioChannel.port2.close();
        } catch {}
        audioChannel = null;
      }
      if (worker) {
        try {
          worker.onmessage = null;
          worker.postMessage({ type: 'DISPOSE' });
          worker.terminate();
        } catch {}
        worker = null;
      }
    };

    port.onDisconnect.addListener(cleanup);

    port.onMessage.addListener(async (msg: {
      type?: string;
      modelId?: ModelId;
      backend?: ExecutionBackend;
      contextSampleRate?: number;
      workletHopSize?: number;
      musicStrength?: MusicStrength;
      left?: number[];
      right?: number[];
      seq?: number;
    }) => {
      if (msg?.type === 'INIT' && msg.modelId) {
        try {
          cleanup();
          const spec = MODEL_CATALOG[msg.modelId];
          let modelBytes: ArrayBuffer;
          if (isOptionalModelId(msg.modelId)) {
            const stored = await loadModelWeights(msg.modelId);
            if (!stored) {
              throw new Error(
                msg.modelId === 'stemgen_rt' ? 'STEMGEN_WEIGHTS_NOT_FOUND' : 'MODEL_WEIGHTS_NOT_FOUND'
              );
            }
            modelBytes = stored.bytes.slice(0);
          } else {
            const resp = await fetch(extApi.runtime.getURL(spec.bundledUrl!));
            if (!resp.ok) throw new Error(`Model missing: ${spec.bundledUrl}`);
            modelBytes = await resp.arrayBuffer();
          }

          let meta: unknown;
          if (spec.bundledMetaUrl) {
            const mResp = await fetch(extApi.runtime.getURL(spec.bundledMetaUrl));
            if (mResp.ok) meta = await mResp.json();
          }

          audioChannel = new MessageChannel();
          audioChannel.port2.onmessage = (ev: MessageEvent) => {
            const out = ev.data;
            if (out?.type === 'HOP_OUT') {
              try {
                port.postMessage({
                  type: 'HOP_OUT',
                  left: Array.from(out.left as Float32Array),
                  right: Array.from(out.right as Float32Array),
                  seq: out.seq,
                });
              } catch {}
            }
          };
          audioChannel.port2.start();

          worker = new Worker(extApi.runtime.getURL('worker/inference-worker.js'), { type: 'module' });
          worker.onmessage = (ev: MessageEvent) => {
            const wmsg = ev.data;
            try {
              if (wmsg?.type === 'READY') {
                port.postMessage({ type: 'READY', telemetry: wmsg.telemetry });
              } else if (wmsg?.type === 'TELEMETRY') {
                port.postMessage({ type: 'TELEMETRY', telemetry: wmsg.telemetry });
              } else if (wmsg?.type === 'ERROR') {
                port.postMessage({ type: 'ERROR', error: wmsg.error });
              }
            } catch {}
          };

          worker.postMessage(
            {
              type: 'INIT',
              modelId: msg.modelId,
              backend: msg.backend ?? 'wasm',
              modelBytes,
              meta,
              contextSampleRate: msg.contextSampleRate,
              workletHopSize: msg.workletHopSize,
              musicStrength: msg.musicStrength ?? 'balanced',
              ortBaseUrl: extApi.runtime.getURL('ort/'),
              audioPort: audioChannel.port1,
            },
            [modelBytes, audioChannel.port1]
          );
        } catch (err) {
          cleanup();
          try {
            port.postMessage({
              type: 'ERROR',
              error: err instanceof Error ? err.message : String(err),
            });
          } catch {}
        }
      } else if (msg?.type === 'HOP' && audioChannel && msg.left && msg.right) {
        const l = new Float32Array(msg.left);
        const r = new Float32Array(msg.right);
        audioChannel.port2.postMessage({ type: 'HOP', left: l, right: r, seq: msg.seq }, [
          l.buffer,
          r.buffer,
        ]);
      } else if (msg?.type === 'RESET') {
        worker?.postMessage({ type: 'RESET' });
      }
    });
  });
}

extApi.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (sender.id && sender.id !== extApi.runtime.id) return false;
  if (!msg || typeof msg !== 'object') return false;

  (async () => {
    await prefsReady;

    if (msg.type === 'MOBILE_REGISTER_TOKEN' && typeof msg.token === 'string') {
      pendingFrameTokens.add(msg.token);
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === 'MOBILE_CONSUME_TOKEN' && typeof msg.token === 'string') {
      const ok = pendingFrameTokens.delete(msg.token);
      sendResponse({ ok });
      return;
    }

    if (msg.type === 'MOBILE_LOAD_OPTIONAL_MODEL' && typeof msg.modelId === 'string') {
      const id = msg.modelId as ModelId;
      if (!isOptionalModelId(id)) {
        sendResponse({ ok: false, error: 'INVALID_MODEL' });
        return;
      }
      const stored = await loadModelWeights(id).catch(() => null);
      if (!stored) {
        sendResponse({
          ok: false,
          error: id === 'stemgen_rt' ? 'STEMGEN_WEIGHTS_NOT_FOUND' : 'MODEL_WEIGHTS_NOT_FOUND',
        });
        return;
      }
      const u8 = new Uint8Array(stored.bytes);
      const chunks: string[] = [];
      for (let i = 0; i < u8.length; i += 0x8000) {
        chunks.push(String.fromCharCode(...u8.subarray(i, i + 0x8000)));
      }
      sendResponse({ ok: true, base64: btoa(chunks.join('')) });
      return;
    }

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

    if (msg.type === 'START_CAPTURE_TAB') {
      let targetTab: chrome.tabs.Tab | undefined;
      if (typeof msg.tabId === 'number' && Number.isInteger(msg.tabId) && msg.tabId > 0) {
        try {
          const t = await extApi.tabs.get(msg.tabId);
          if (t && !isRestrictedTabUrl(t.url)) {
            targetTab = t;
          }
        } catch {
          targetTab = undefined;
        }
      }
      if (!targetTab) {
        const tabs = await extApi.tabs.query({ windowType: 'normal' });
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
      await extApi.tabs.update(targetTab.id, { active: true }).catch(() => {});
      const res = await startCaptureOnTab(targetTab);
      sendResponse({ ...res, state });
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
      if (state.active && state.capturedTabId !== null) {
        await extApi.tabs
          .sendMessage(state.capturedTabId, { type: 'CS_MOBILE_SET_BYPASS', bypass: state.bypass })
          .catch(() => {});
      }
      broadcastState();
      sendResponse({ ok: true, state });
      return;
    }

    if (msg.type === 'SET_SMART_SCENES') {
      state.smartScenes = Boolean(msg.enabled);
      state.activePreset = resolveActivePreset(state);
      await extApi.storage.local.set({ smartScenes: state.smartScenes });
      if (state.active && state.capturedTabId !== null) {
        await extApi.tabs
          .sendMessage(state.capturedTabId, { type: 'CS_MOBILE_SET_SMART_SCENES', enabled: state.smartScenes })
          .catch(() => {});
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
      await extApi.storage.local.set({ wetMix: state.wetMix });
      if (state.active && state.capturedTabId !== null) {
        await extApi.tabs
          .sendMessage(state.capturedTabId, { type: 'CS_MOBILE_SET_WET_MIX', wetMix: state.wetMix })
          .catch(() => {});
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
      await extApi.storage.local.set({ musicStrength: state.musicStrength });
      if (state.active && state.capturedTabId !== null) {
        await extApi.tabs
          .sendMessage(state.capturedTabId, {
            type: 'CS_MOBILE_SET_AUDIO_OPTIONS',
            musicStrength: state.musicStrength,
          })
          .catch(() => {});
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
      await extApi.storage.local.set({ sfxMode: state.sfxMode });
      if (state.active && state.capturedTabId !== null) {
        await extApi.tabs
          .sendMessage(state.capturedTabId, {
            type: 'CS_MOBILE_SET_AUDIO_OPTIONS',
            sfxMode: state.sfxMode,
          })
          .catch(() => {});
      }
      broadcastState();
      sendResponse({ ok: true, state });
      return;
    }

    if (msg.type === 'SET_VOICE_CLARITY') {
      state.voiceClarity = Boolean(msg.enabled);
      state.activePreset = resolveActivePreset(state);
      await extApi.storage.local.set({ voiceClarity: state.voiceClarity });
      if (state.active && state.capturedTabId !== null) {
        await extApi.tabs
          .sendMessage(state.capturedTabId, {
            type: 'CS_MOBILE_SET_AUDIO_OPTIONS',
            voiceClarity: state.voiceClarity,
          })
          .catch(() => {});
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
      const cfg = PRESET_CONFIGS[preset];
      state.wetMix = cfg.wetMix;
      state.smartScenes = cfg.smartScenes;
      state.musicStrength = cfg.musicStrength;
      state.sfxMode = cfg.sfxMode;
      state.voiceClarity = cfg.voiceClarity;
      state.activePreset = preset;
      await extApi.storage.local.set({
        wetMix: state.wetMix,
        smartScenes: state.smartScenes,
        musicStrength: state.musicStrength,
        sfxMode: state.sfxMode,
        voiceClarity: state.voiceClarity,
      });
      if (state.active && state.capturedTabId !== null) {
        await extApi.tabs
          .sendMessage(state.capturedTabId, { type: 'CS_MOBILE_SET_WET_MIX', wetMix: state.wetMix })
          .catch(() => {});
        await extApi.tabs
          .sendMessage(state.capturedTabId, { type: 'CS_MOBILE_SET_SMART_SCENES', enabled: state.smartScenes })
          .catch(() => {});
        await extApi.tabs
          .sendMessage(state.capturedTabId, {
            type: 'CS_MOBILE_SET_AUDIO_OPTIONS',
            musicStrength: state.musicStrength,
            sfxMode: state.sfxMode,
            voiceClarity: state.voiceClarity,
          })
          .catch(() => {});
      }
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
        await extApi.storage.local.set({ rememberedSites: state.rememberedSites });
        lastBadgeKey = '';
      }
      broadcastState();
      sendResponse({ ok: true, state });
      return;
    }

    if (msg.type === 'ACCEPT_STEMGEN_LICENSE') {
      state.stemgenLicenseAccepted = true;
      await extApi.storage.local.set({ stemgenLicenseAccepted: true });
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
      if (state.active && state.capturedTabId !== null) {
        const prevModel = state.modelId;
        state.modelSwitching = true;
        broadcastState();
        const resp = (await extApi.tabs
          .sendMessage(state.capturedTabId, {
            type: 'CS_MOBILE_SWITCH',
            modelId: nextModel,
            backend: state.backend,
          })
          .catch(() => ({ ok: false, error: 'SWITCH_FAILED', activeModelId: prevModel }))) as {
          ok?: boolean;
          error?: string;
          activeModelId?: ModelId;
          activeGraphId?: number;
        };
        state.modelSwitching = false;
        if (!resp?.ok) {
          state.modelId = resp?.activeModelId ?? prevModel;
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
        state.musicGate = null;
      }
      state.modelId = nextModel;
      state.error = null;
      await extApi.storage.local.set({ modelId: nextModel });
      broadcastState();
      sendResponse({ ok: true, state });
      return;
    }

    if (msg.type === 'SET_BACKEND') {
      const nextBackend: ExecutionBackend = msg.backend === 'webgpu' ? 'webgpu' : 'wasm';
      if (state.active && state.capturedTabId !== null) {
        const prevBackend = state.backend;
        const resp = (await extApi.tabs
          .sendMessage(state.capturedTabId, {
            type: 'CS_MOBILE_SWITCH',
            modelId: state.modelId,
            backend: nextBackend,
          })
          .catch(() => ({ ok: false, error: 'BACKEND_SWITCH_FAILED' }))) as {
          ok?: boolean;
          error?: string;
          activeGraphId?: number;
        };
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
        state.musicGate = null;
      }
      state.backend = nextBackend;
      state.error = null;
      await extApi.storage.local.set({ backend: state.backend });
      broadcastState();
      sendResponse({ ok: true, state });
      return;
    }

    if (msg.type === 'SET_LANGUAGE') {
      state.language = msg.language === 'en' ? 'en' : 'ar';
      await extApi.storage.local.set({ language: state.language });
      broadcastState();
      sendResponse({ ok: true, state });
      return;
    }

    if (msg.type === 'MOBILE_STATUS') {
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
      if (typeof msg.musicGate === 'number') state.musicGate = msg.musicGate;
      if (typeof msg.musicReductionDb === 'number') state.musicReductionDb = msg.musicReductionDb;
      if (msg.sceneTelemetry) state.sceneTelemetry = msg.sceneTelemetry;
      if (typeof msg.underruns === 'number') state.underruns = msg.underruns;
      if (typeof msg.heapMb === 'number') state.heapMb = msg.heapMb;
      if (msg.audioMetrics) state.audioMetrics = msg.audioMetrics;
      if ('warning' in msg) state.warning = (msg.warning as string | null) ?? null;
      if (msg.error) {
        await stopCapture('stream_error');
        state.status = 'error';
        state.error = String(msg.error);
      }
      broadcastState();
      sendResponse({ ok: true });
    }
  })();

  return true;
});
