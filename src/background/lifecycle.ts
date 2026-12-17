import type { MusicStrength } from '../dsp/audio-options';
import type { SceneTelemetry } from '../dsp/audio-scene';
import type { SfxProtectionMode } from '../dsp/sfx-arbiter';
import type { ExecutionBackend, ModelId, WorkerTelemetry } from '../worker/engines/types';

export type SmartPresetId = 'auto' | 'cinema_sfx' | 'strong' | 'gentle';

export interface PresetConfig {
  wetMix: number;
  smartScenes: boolean;
  musicStrength: MusicStrength;
  sfxMode: SfxProtectionMode;
  voiceClarity: boolean;
}

export const PRESET_CONFIGS: Record<SmartPresetId, PresetConfig> = {
  auto: {
    wetMix: 1.0,
    smartScenes: true,
    musicStrength: 'balanced',
    sfxMode: 'extended',
    voiceClarity: false,
  },
  cinema_sfx: {
    wetMix: 0.92,
    smartScenes: true,
    musicStrength: 'balanced',
    sfxMode: 'extended',
    voiceClarity: true,
  },
  strong: {
    wetMix: 1.0,
    smartScenes: false,
    musicStrength: 'ultra',
    sfxMode: 'off',
    voiceClarity: true,
  },
  gentle: {
    wetMix: 0.72,
    smartScenes: true,
    musicStrength: 'gentle',
    sfxMode: 'extended',
    voiceClarity: false,
  },
};

export const PRESET_ORDER: readonly SmartPresetId[] = ['auto', 'cinema_sfx', 'strong', 'gentle'];

export function resolveActivePreset(
  s: Pick<ExtensionState, 'wetMix' | 'smartScenes' | 'musicStrength' | 'sfxMode' | 'voiceClarity'>
): SmartPresetId | 'custom' {
  for (const id of PRESET_ORDER) {
    const cfg = PRESET_CONFIGS[id];
    if (
      Math.abs(s.wetMix - cfg.wetMix) <= 0.02 &&
      s.smartScenes === cfg.smartScenes &&
      s.musicStrength === cfg.musicStrength &&
      s.sfxMode === cfg.sfxMode &&
      s.voiceClarity === cfg.voiceClarity
    ) {
      return id;
    }
  }
  return 'custom';
}

export function cycleNextPreset(current: SmartPresetId | 'custom'): SmartPresetId {
  const idx = current === 'custom' ? -1 : PRESET_ORDER.indexOf(current);
  return PRESET_ORDER[(idx + 1) % PRESET_ORDER.length];
}

export interface SitePref {
  wetMix: number;
  smartScenes: boolean;
  musicStrength?: MusicStrength;
  sfxMode?: SfxProtectionMode;
  voiceClarity?: boolean;
  preset?: SmartPresetId;
}

export interface ExtensionState {
  active: boolean;
  capturedTabId: number | null;
  capturedOrigin: string | null;
  capturedTitle: string | null;
  modelId: ModelId;
  backend: ExecutionBackend;
  bypass: boolean;
  smartScenes: boolean;
  musicStrength: MusicStrength;
  sfxMode: SfxProtectionMode;
  voiceClarity: boolean;
  activePreset: SmartPresetId | 'custom';
  modelSwitching: boolean;
  wetMix: number;
  stemgenLicenseAccepted: boolean;
  status: 'idle' | 'starting' | 'active' | 'error';
  error: string | null;
  warning: string | null;
  stopReason: string | null;
  measuredLatencyMs: number | null;
  measuredDelaySamples: number | null;
  audioCtxBaseLatencyMs?: number | null;
  audioCtxOutputLatencyMs?: number | null;
  musicGate?: number | null;
  musicReductionDb?: number | null;
  sceneTelemetry?: SceneTelemetry | null;
  underruns: number;
  activeGraphId: number;
  statsSeq: number;
  heapMb: number | null;
  audioMetrics: { inputRms: number; outputRms: number; diffRms: number } | null;
  telemetry: WorkerTelemetry | null;
  language: 'ar' | 'en';
  platform: 'desktop' | 'mobile';
  rememberedSites: string[];
  sitePrefs?: Record<string, SitePref>;
}

export function createInitialState(
  defaultModelId: ModelId = 'dpdfnet_hr',
  platform: 'desktop' | 'mobile' = 'desktop'
): ExtensionState {
  return {
    active: false,
    capturedTabId: null,
    capturedOrigin: null,
    capturedTitle: null,
    modelId: defaultModelId,
    backend: 'wasm',
    bypass: false,
    smartScenes: true,
    musicStrength: 'balanced',
    sfxMode: 'extended',
    voiceClarity: false,
    activePreset: 'auto',
    modelSwitching: false,
    wetMix: 1.0,
    stemgenLicenseAccepted: false,
    status: 'idle',
    error: null,
    warning: null,
    stopReason: null,
    measuredLatencyMs: null,
    measuredDelaySamples: null,
    musicReductionDb: null,
    sceneTelemetry: null,
    underruns: 0,
    activeGraphId: 0,
    statsSeq: 0,
    heapMb: null,
    audioMetrics: null,
    telemetry: null,
    language: 'ar',
    platform,
    rememberedSites: [],
    sitePrefs: {},
  };
}

export function isRestrictedTabUrl(url: string | undefined): boolean {
  if (!url) return false;
  const lower = url.toLowerCase();
  return (
    lower.startsWith('chrome://') ||
    lower.startsWith('edge://') ||
    lower.startsWith('brave://') ||
    lower.startsWith('chrome-extension://') ||
    lower.startsWith('extension://') ||
    lower.startsWith('about:') ||
    lower.startsWith('view-source:') ||
    lower.startsWith('https://chromewebstore.google.com') ||
    lower.startsWith('https://chrome.google.com/webstore') ||
    lower.startsWith('https://microsoftedge.microsoft.com/addons')
  );
}

export function extractOrigin(url: string | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

export function extractHostname(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.hostname || null;
  } catch {
    return null;
  }
}

export interface ToolbarBadgeSpec {
  text: string;
  color: string;
}

export function computeToolbarBadge(
  state: Pick<ExtensionState, 'active' | 'bypass' | 'sceneTelemetry' | 'rememberedSites'>,
  activeTabHostname: string | null
): ToolbarBadgeSpec {
  if (state.active) {
    if (state.bypass) {
      return { text: 'RAW', color: '#8a8378' };
    }
    const sceneState = state.sceneTelemetry?.state;
    if (sceneState === 'sfx_veto_restore' || sceneState === 'sfx_music_negotiating') {
      return { text: 'SFX', color: '#4cc38a' };
    }
    if (sceneState === 'clean_speech_passthrough' || sceneState === 'singing_or_chant') {
      return { text: 'CLR', color: '#4cc38a' };
    }
    return { text: 'ON', color: '#e2a03f' };
  }
  if (activeTabHostname && state.rememberedSites.includes(activeTabHostname)) {
    return { text: '•', color: '#e2a03f' };
  }
  return { text: '', color: '#e2a03f' };
}

export type TabUpdateAction =
  | { action: 'ignore' }
  | { action: 'keep'; title?: string; softReset?: boolean }
  | { action: 'stop'; reason: 'cross_origin_navigation' };

/**
 * Pure decision function for chrome.tabs.onUpdated on the captured tab.
 * Empirical testing in Brave 157 showed `activeTab` alone does not guarantee
 * `tab.url` visibility across all invocation paths, so minimal read-only `"tabs"`
 * permission is used strictly in RAM for `capturedTabId` origin comparison and
 * tab title display (never stored or transmitted).
 */
export function evaluateCapturedTabUpdate(
  state: Pick<ExtensionState, 'active' | 'capturedTabId' | 'capturedOrigin'>,
  tabId: number,
  changeInfo: { status?: string; url?: string; title?: string },
  tab: { url?: string; title?: string }
): TabUpdateAction {
  if (!state.active || state.capturedTabId !== tabId) {
    return { action: 'ignore' };
  }

  const candidateUrl = changeInfo.url ?? tab.url;
  if (candidateUrl) {
    const newOrigin = extractOrigin(candidateUrl);
    if (newOrigin && state.capturedOrigin && newOrigin !== state.capturedOrigin) {
      return { action: 'stop', reason: 'cross_origin_navigation' };
    }
    return {
      action: 'keep',
      title: tab.title ?? changeInfo.title,
      softReset: changeInfo.status === 'complete',
    };
  }

  // activeTab revokes `tab.url` immediately when navigating cross-origin
  if (state.capturedOrigin !== null && (changeInfo.status === 'loading' || changeInfo.status === 'complete')) {
    return { action: 'stop', reason: 'cross_origin_navigation' };
  }

  if (tab.title || changeInfo.title) {
    return { action: 'keep', title: tab.title ?? changeInfo.title, softReset: false };
  }

  return { action: 'ignore' };
}
