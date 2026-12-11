import { MESSAGES } from '../i18n/messages';
import {
  isOptionalModelId,
  MODEL_CATALOG,
  type ModelId,
  type OptionalModelId,
} from '../worker/model-catalog';
import {
  deleteModelWeights,
  listStoredModelIds,
  saveModelWeights,
} from '../worker/model-store';
import {
  SCENE_LABELS_AR,
  SCENE_LABELS_EN,
  type AudioSceneStateId,
} from '../dsp/audio-scene';
import type { ExtensionState } from '../background/lifecycle';
import type { ExecutionBackend } from '../worker/engines/types';

let currentState: ExtensionState | null = null;
let currentTab: { id: number | null; title: string; url?: string } | null = null;
let pendingOptionalModel: OptionalModelId | null = null;
let hasPackagedStemgen = false;
let storedOptionalIds = new Set<OptionalModelId>();
let experimentalDrawerOpen = false;

const el = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

async function refreshAvailability(): Promise<void> {
  storedOptionalIds = await listStoredModelIds().catch(() => new Set<OptionalModelId>());
  try {
    const resp = await fetch(chrome.runtime.getURL('models/non-commercial/stemgen_rt_vocals.onnx'), {
      method: 'HEAD',
    });
    hasPackagedStemgen = resp.ok;
  } catch {
    hasPackagedStemgen = false;
  }
}

function hasWeightsReady(id: ModelId): boolean {
  if (!isOptionalModelId(id)) return true;
  if (id === 'stemgen_rt' && hasPackagedStemgen) return true;
  return storedOptionalIds.has(id);
}

async function sendBg<T = { ok: boolean; state?: ExtensionState; error?: string }>(
  msg: Record<string, unknown>
): Promise<T> {
  return chrome.runtime.sendMessage(msg) as Promise<T>;
}

function resolveErrorText(err: string, lang: 'ar' | 'en'): string {
  const t = MESSAGES[lang];
  switch (err) {
    case 'RESTRICTED_PAGE':
      return t.errRestricted;
    case 'NC_LICENSE_REQUIRED':
      return t.errNcRequired;
    case 'STEMGEN_WEIGHTS_NOT_FOUND':
      return t.errNoWeights;
    case 'MODEL_WEIGHTS_NOT_FOUND':
      return t.errNoOptionalWeights;
    case 'NO_MEDIA_ELEMENT':
      return t.errNoMediaElement;
    case 'DRM_PROTECTED':
      return t.errDrmProtected;
    case 'CSP_WORKLET_BLOCKED':
    case 'CSP_FRAME_BLOCKED':
      return t.errCspBlocked;
    default:
      return err;
  }
}

function render(): void {
  if (!currentState) return;
  const s = currentState;
  const lang = s.language;
  const t = MESSAGES[lang];
  const isMobile = s.platform === 'mobile';

  document.documentElement.lang = lang;
  document.documentElement.dir = lang === 'ar' ? 'rtl' : 'ltr';
  document.body.classList.toggle('is-mobile', isMobile);

  el('app-name').textContent = t.appName;
  el('app-subtitle').textContent = isMobile ? t.subtitleMobile : t.subtitle;
  el('lang-btn').textContent = t.langSwitch;

  const pill = el('status-pill');
  pill.className = 'pill';
  if (s.status === 'error') {
    pill.textContent = t.statusError;
    pill.classList.add('pill-error');
  } else if (s.active && s.bypass) {
    pill.textContent = t.statusBypassed;
    pill.classList.add('pill-bypass');
  } else if (s.active) {
    pill.textContent = t.statusActive;
    pill.classList.add('pill-active');
  } else if (s.status === 'starting') {
    pill.textContent = t.statusStarting;
    pill.classList.add('pill-idle');
  } else {
    pill.textContent = t.statusIdle;
    pill.classList.add('pill-idle');
  }

  const tabInfo = el('tab-info');
  const primaryBtn = el<HTMLButtonElement>('primary-btn');
  const moveBtn = el<HTMLButtonElement>('move-btn');
  const sameTab = s.active && currentTab?.id !== null && currentTab?.id === s.capturedTabId;

  if (s.active) {
    tabInfo.classList.remove('hidden');
    el('tab-info-label').textContent = sameTab ? t.capturingThisTab : t.capturingOtherTab;
    el('tab-info-title').textContent = s.capturedTitle || 'Tab';
    primaryBtn.textContent = t.stopCapture;
    primaryBtn.classList.add('is-stop');
    if (!sameTab && currentTab?.id) {
      moveBtn.textContent = t.moveCapture;
      moveBtn.classList.remove('hidden');
    } else {
      moveBtn.classList.add('hidden');
    }
  } else {
    tabInfo.classList.add('hidden');
    primaryBtn.textContent = t.startOnTab;
    primaryBtn.classList.remove('is-stop');
    moveBtn.classList.add('hidden');
  }

  const alertBox = el('alert-box');
  if (s.error) {
    alertBox.classList.remove('hidden');
    alertBox.textContent = resolveErrorText(s.error, lang);
  } else if (!s.active && s.stopReason === 'cross_origin_navigation') {
    alertBox.classList.remove('hidden');
    alertBox.textContent = t.stopCrossOrigin;
  } else {
    alertBox.classList.add('hidden');
  }

  const warningBox = el('warning-box');
  if (s.warning === 'CROSS_ORIGIN_SILENCE') {
    warningBox.classList.remove('hidden');
    warningBox.textContent = t.warnCrossOriginSilence;
  } else {
    warningBox.classList.add('hidden');
  }

  const bypassBtn = el<HTMLButtonElement>('bypass-btn');
  bypassBtn.classList.toggle('active', s.bypass);
  bypassBtn.setAttribute('aria-pressed', String(s.bypass));
  el('bypass-label').textContent = t.bypassLabel;
  el('bypass-hint').textContent = t.bypassHint;

  el('mix-label').textContent = t.mixLabel;
  el('mix-orig').textContent = t.originalPct;
  el('mix-proc').textContent = t.processedPct;
  const pct = Math.round(s.wetMix * 100);
  el<HTMLInputElement>('wet-slider').value = String(pct);
  el('mix-readout').textContent = `${pct}%`;

  // Live 16-State Smart Scene Card (pure DOM nodes, zero innerHTML)
  el('scene-heading').textContent = t.sceneHeading;
  const smartBtn = el<HTMLButtonElement>('scene-toggle-btn');
  const smartOn = s.smartScenes !== false;
  smartBtn.classList.toggle('active', smartOn);
  smartBtn.setAttribute('aria-pressed', String(smartOn));
  el('smart-scenes-label').textContent = t.smartScenesLabel;

  const sceneLabels = s.language === 'ar' ? SCENE_LABELS_AR : SCENE_LABELS_EN;
  let activeSceneId: AudioSceneStateId = 'warmup_sync';
  if (s.bypass) {
    activeSceneId = 'manual_bypass';
  } else if (s.modelSwitching) {
    activeSceneId = 'model_warm_switching';
  } else if (s.sceneTelemetry?.underrunActive) {
    activeSceneId = 'underrun_recovery';
  } else if (s.sceneTelemetry?.state) {
    activeSceneId = s.sceneTelemetry.state;
  }

  const scenePill = el('scene-pill');
  scenePill.className = 'pill';
  if (!s.active) {
    scenePill.classList.add('pill-idle');
    scenePill.textContent = t.statusIdle;
  } else {
    if (
      activeSceneId === 'clean_speech_passthrough' ||
      activeSceneId === 'singing_or_chant' ||
      activeSceneId === 'speech_plus_music' ||
      activeSceneId === 'music_only_suppress' ||
      activeSceneId === 'quiet_bed_guard' ||
      activeSceneId === 'music_onset_fast_attack'
    ) {
      scenePill.classList.add('pill-active');
    } else if (
      activeSceneId === 'manual_bypass' ||
      activeSceneId === 'model_warm_switching' ||
      activeSceneId === 'underrun_recovery' ||
      activeSceneId === 'speech_collapse_repair'
    ) {
      scenePill.classList.add('pill-bypass');
    } else {
      scenePill.classList.add('pill-idle');
    }
    scenePill.textContent = sceneLabels[activeSceneId] ?? activeSceneId;
  }

  const sceneMeta = el('scene-meta');
  if (s.active && s.sceneTelemetry) {
    const sc = s.sceneTelemetry;
    sceneMeta.textContent =
      s.language === 'ar'
        ? `العزل الفعلي: ${Math.round(sc.wetGain * 100)}% • سياق نظيف: ${Math.round(sc.cleanContext * 100)}% • ترميم: ${Math.round(sc.repair * 100)}%`
        : `Wet: ${Math.round(sc.wetGain * 100)}% • Clean ctx: ${Math.round(sc.cleanContext * 100)}% • Repair: ${Math.round(sc.repair * 100)}%`;
  } else {
    sceneMeta.textContent = smartOn ? t.sceneIdleNote : t.sceneDisabledNote;
  }

  const chipLim = el('chip-limiter');
  const limOn = Boolean(s.active && s.sceneTelemetry?.peakLimiterActive);
  chipLim.textContent = limOn ? t.chipLimiterActive : t.chipLimiterQuiet;
  chipLim.className = limOn ? 'scene-chip active' : 'scene-chip';

  const chipChan = el('chip-channel');
  if (s.active && s.telemetry) {
    chipChan.textContent = s.telemetry.dualMonoActive ? t.chipChannelMono : t.chipChannelStereo;
    chipChan.className = 'scene-chip ok';
  } else {
    chipChan.textContent = '—';
    chipChan.className = 'scene-chip';
  }

  const chipSwitch = el('chip-switch');
  chipSwitch.textContent = s.modelSwitching ? t.chipSwitchBusy : t.chipSwitchOk;
  chipSwitch.className = s.modelSwitching ? 'scene-chip active' : 'scene-chip';

  const chipWasm = el('chip-wasm');
  const wasmFallback = Boolean(
    s.active && s.backend === 'webgpu' && s.telemetry?.activeBackend === 'wasm' && s.telemetry?.fallbackReason
  );
  chipWasm.classList.toggle('hidden', !wasmFallback);
  if (wasmFallback) {
    chipWasm.textContent = t.chipWasmFallback;
    chipWasm.className = 'scene-chip active';
  }

  const histWrap = el('scene-history-wrap');
  const histList = el('scene-history-list');
  const hist = s.sceneTelemetry?.history ?? [];
  if (s.active && hist.length > 0) {
    histWrap.classList.remove('hidden');
    el('scene-history-heading').textContent = t.sceneHistoryHeading;
    histList.replaceChildren();
    for (const item of hist.slice(-5).reverse()) {
      const row = document.createElement('div');
      const fromLabel = sceneLabels[item.from] ?? item.from;
      const toLabel = sceneLabels[item.to] ?? item.to;
      row.textContent = `${fromLabel} → ${toLabel} (${Math.round(item.wetGain * 100)}%)`;
      histList.appendChild(row);
    }
  } else {
    histWrap.classList.add('hidden');
  }

  // Engine selector cards (pure DOM nodes, zero innerHTML)
  el('engine-heading').textContent = t.engineHeading;
  const list = el('engine-list');
  list.replaceChildren();

  const primaryIds: ModelId[] = isMobile
    ? ['fastenhancer', 'dpdfnet_hr']
    : ['dpdfnet_hr'];
  const optionalOrder: OptionalModelId[] = ['stemgen_rt'];
  const experimentalIds: ModelId[] = isMobile
    ? ['fastenhancer_t', 'gtcrn', 'fastenhancer_m', 'dpdfnet8_hr']
    : ['fastenhancer_m', 'fastenhancer', 'fastenhancer_t', 'gtcrn', 'dpdfnet8_hr'];

  const createModelCard = (id: ModelId): HTMLButtonElement => {
    const info = t.engines[id];
    const ready = hasWeightsReady(id);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'engine-item' + (s.modelId === id ? ' selected' : '');
    btn.dataset.modelId = id;
    btn.setAttribute('role', 'radio');
    btn.setAttribute('aria-checked', String(s.modelId === id));

    const header = document.createElement('div');
    header.className = 'engine-item-header';

    const titleEl = document.createElement('span');
    titleEl.className = 'engine-item-title';
    titleEl.textContent = info.name;

    const statusPill = document.createElement('span');
    statusPill.className = 'engine-status-pill' + (ready ? ' ready' : '');
    if (!isOptionalModelId(id)) {
      statusPill.textContent = t.pillBundled;
    } else if (ready) {
      statusPill.textContent = t.pillLoaded;
    } else {
      statusPill.textContent = t.pillImport;
    }
    header.append(titleEl, statusPill);

    const badgeEl = document.createElement('span');
    badgeEl.className = 'engine-item-badge';
    badgeEl.textContent = info.badge;

    const descEl = document.createElement('span');
    descEl.className = 'engine-item-desc';
    descEl.textContent = info.desc;

    btn.append(header, badgeEl, descEl);
    btn.addEventListener('click', () => void onSelectModel(id));
    return btn;
  };

  const appendGroup = (label: string, ids: ModelId[]) => {
    const grp = document.createElement('div');
    grp.className = 'engine-group-label';
    grp.textContent = label;
    list.appendChild(grp);
    for (const id of ids) {
      list.appendChild(createModelCard(id));
    }
  };

  appendGroup(t.bundledGroupLabel, primaryIds);
  appendGroup(t.optionalGroupLabel, optionalOrder);

  const expDetails = document.createElement('details');
  expDetails.id = 'experimental-engines';
  expDetails.className = 'exp-engines';
  if (experimentalDrawerOpen || experimentalIds.includes(s.modelId)) {
    expDetails.open = true;
  }
  expDetails.addEventListener('toggle', () => {
    experimentalDrawerOpen = expDetails.open;
  });

  const expSummary = document.createElement('summary');
  expSummary.className = 'exp-summary';
  expSummary.textContent = t.experimentalGroupLabel;
  expDetails.appendChild(expSummary);

  const expWarn = document.createElement('p');
  expWarn.className = 'exp-warning';
  expWarn.textContent = t.experimentalWarning;
  expDetails.appendChild(expWarn);

  for (const id of experimentalIds) {
    expDetails.appendChild(createModelCard(id));
  }
  list.appendChild(expDetails);

  // Unified Optional Model / License Gate Drawer
  const drawerModel: OptionalModelId | null =
    pendingOptionalModel ??
    (s.modelId === 'stemgen_rt' && (!s.stemgenLicenseAccepted || !hasWeightsReady('stemgen_rt'))
      ? 'stemgen_rt'
      : isOptionalModelId(s.modelId) && !hasWeightsReady(s.modelId)
        ? s.modelId
        : null);

  const ncGate = el('nc-gate');
  if (drawerModel) {
    const spec = MODEL_CATALOG[drawerModel];
    const isStemgen = drawerModel === 'stemgen_rt';
    const isStored = storedOptionalIds.has(drawerModel);
    const isReady = hasWeightsReady(drawerModel);

    ncGate.classList.remove('hidden');
    el('nc-gate-title').textContent = isStemgen
      ? t.ncGateTitle
      : `${t.optGateTitlePrefix}${t.engines[drawerModel].name}`;
    el('nc-gate-body').textContent = isStemgen ? t.ncGateBody : t.optGateBody;

    const dlLink = el<HTMLAnchorElement>('opt-download-link');
    dlLink.href = spec.officialUrl;
    dlLink.textContent = `${t.optDownloadLink} (${spec.fileName} • ${spec.sizeLabel})`;
    dlLink.classList.remove('hidden');

    const shaHint = el('opt-sha-hint');
    shaHint.textContent = `${t.optShaHintPrefix}${spec.expectedSha256.slice(0, 16)}…`;
    shaHint.classList.remove('hidden');

    const accBtn = el<HTMLButtonElement>('nc-accept-btn');
    accBtn.textContent = t.ncAcceptBtn;
    accBtn.classList.toggle('hidden', !isStemgen || s.stemgenLicenseAccepted);

    const impWrap = el('nc-import-wrap');
    if (isStemgen && hasPackagedStemgen) {
      impWrap.classList.add('hidden');
    } else {
      impWrap.classList.remove('hidden');
      el('nc-import-label').textContent = t.ncImportLabel;
      el('nc-weights-status').textContent = isReady
        ? t.ncWeightsReady
        : isStemgen
          ? t.ncWeightsMissing
          : t.optWeightsMissing;
      const removeBtn = el<HTMLButtonElement>('nc-remove-btn');
      removeBtn.textContent = t.optRemoveBtn;
      removeBtn.classList.toggle('hidden', !isStored);
    }
  } else {
    ncGate.classList.add('hidden');
  }

  // Unlocked Backend Selector (WASM SIMD + Experimental WebGPU with automatic fallback)
  el('backend-heading').textContent = t.backendHeading;
  const wasmBtn = el<HTMLButtonElement>('backend-wasm');
  const webgpuBtn = el<HTMLButtonElement>('backend-webgpu');
  wasmBtn.textContent = t.backendWasm;
  webgpuBtn.textContent = t.backendWebgpu;
  webgpuBtn.disabled = false;
  wasmBtn.classList.toggle('active', s.backend === 'wasm');
  webgpuBtn.classList.toggle('active', s.backend === 'webgpu');

  const backendNote = el('backend-note');
  backendNote.classList.remove('hidden', 'backend-fallback-alert');
  if (s.backend === 'webgpu' && s.telemetry?.activeBackend === 'wasm' && s.telemetry?.fallbackReason) {
    backendNote.classList.add('backend-fallback-alert');
    backendNote.textContent = `${t.backendFallbackPrefix}${s.telemetry.fallbackReason}`;
  } else if (s.telemetry?.fallbackReason) {
    backendNote.classList.add('backend-fallback-alert');
    backendNote.textContent = s.telemetry.fallbackReason;
  } else {
    backendNote.textContent =
      s.backend === 'webgpu' ? t.backendWebgpuNoteExperimental : t.backendWebgpuNoteWasm;
  }

  // Live Telemetry
  const telCard = el('telemetry-card');
  if (s.active) {
    telCard.classList.remove('hidden');
    el('telemetry-heading').textContent = t.telemetryHeading;
    el('lbl-latency').textContent = t.metricLatency;
    el('lbl-rtf').textContent = t.metricRtf;
    el('lbl-infer').textContent = t.metricInfer;
    el('lbl-underruns').textContent = t.metricUnderruns;
    el('lbl-heap').textContent = t.metricHeap;
    el('lbl-mono').textContent = t.metricMono;

    el('val-latency').textContent =
      s.measuredLatencyMs !== null ? `${s.measuredLatencyMs.toFixed(1)} ms` : '—';
    el('val-rtf').textContent = s.telemetry ? s.telemetry.rtf.toFixed(3) : '—';
    el('val-infer').textContent = s.telemetry
      ? `${s.telemetry.avgInferMs.toFixed(2)} / ${s.telemetry.p95InferMs.toFixed(2)} ms`
      : '—';
    el('val-underruns').textContent = String(s.underruns);
    el('val-heap').textContent = s.heapMb !== null ? `${s.heapMb.toFixed(1)} MB` : 'N/A';
    el('val-mono').textContent = s.telemetry
      ? s.telemetry.dualMonoActive
        ? t.activeYes
        : t.activeNo
      : '—';
  } else {
    telCard.classList.add('hidden');
  }

  el('privacy-note').textContent = isMobile ? t.privacyNoteMobile : t.privacyNote;
}

async function onSelectModel(id: ModelId): Promise<void> {
  if (!currentState) return;
  await refreshAvailability();

  if (isOptionalModelId(id)) {
    const needsConsent = id === 'stemgen_rt' && !currentState.stemgenLicenseAccepted;
    const needsWeights = !hasWeightsReady(id);
    if (needsConsent || needsWeights) {
      pendingOptionalModel = id;
      render();
      return;
    }
  }

  pendingOptionalModel = null;
  const resp = await sendBg({ type: 'SET_MODEL', modelId: id });
  if (resp.state) currentState = resp.state;
  render();
}

async function init(): Promise<void> {
  await refreshAvailability();
  const resp = await sendBg<{ state: ExtensionState; currentTab: typeof currentTab }>({ type: 'GET_STATE' });
  currentState = resp.state;
  currentTab = resp.currentTab;
  render();

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type === 'STATE_UPDATE' && msg.state) {
      currentState = msg.state;
      render();
    }
  });

  el('lang-btn').addEventListener('click', async () => {
    if (!currentState) return;
    const next = currentState.language === 'ar' ? 'en' : 'ar';
    const r = await sendBg({ type: 'SET_LANGUAGE', language: next });
    if (r.state) currentState = r.state;
    render();
  });

  el('primary-btn').addEventListener('click', async () => {
    if (!currentState) return;
    const type = currentState.active ? 'STOP_CAPTURE' : 'START_CAPTURE';
    const r = await sendBg({ type });
    if (r.state) currentState = r.state;
    render();
  });

  el('move-btn').addEventListener('click', async () => {
    const r = await sendBg({ type: 'MOVE_CAPTURE' });
    if (r.state) currentState = r.state;
    render();
  });

  el('bypass-btn').addEventListener('click', async () => {
    if (!currentState) return;
    const r = await sendBg({ type: 'SET_BYPASS', bypass: !currentState.bypass });
    if (r.state) currentState = r.state;
    render();
  });

  el('scene-toggle-btn').addEventListener('click', async () => {
    if (!currentState) return;
    const cur = currentState.smartScenes !== false;
    const r = await sendBg({ type: 'SET_SMART_SCENES', enabled: !cur });
    if (r.state) currentState = r.state;
    render();
  });

  el<HTMLInputElement>('wet-slider').addEventListener('input', async (ev) => {
    const val = Number((ev.target as HTMLInputElement).value) / 100;
    const r = await sendBg({ type: 'SET_WET_MIX', wetMix: val });
    if (r.state) currentState = r.state;
    render();
  });

  el('nc-accept-btn').addEventListener('click', async () => {
    const r = await sendBg({ type: 'ACCEPT_STEMGEN_LICENSE' });
    if (r.state) currentState = r.state;
    if (hasWeightsReady('stemgen_rt')) {
      pendingOptionalModel = null;
      const r2 = await sendBg({ type: 'SET_MODEL', modelId: 'stemgen_rt' });
      if (r2.state) currentState = r2.state;
    }
    render();
  });

  el<HTMLInputElement>('nc-file-input').addEventListener('change', async (ev) => {
    const inputEl = ev.target as HTMLInputElement;
    const file = inputEl.files?.[0];
    const targetId = pendingOptionalModel ?? 'stemgen_rt';
    if (!file) return;
    try {
      const buf = await file.arrayBuffer();
      await saveModelWeights(targetId, buf, file.name);
      await refreshAvailability();
      const canActivate = targetId !== 'stemgen_rt' || Boolean(currentState?.stemgenLicenseAccepted);
      if (canActivate) {
        pendingOptionalModel = null;
        const r2 = await sendBg({ type: 'SET_MODEL', modelId: targetId });
        if (r2.state) currentState = r2.state;
      }
      render();
    } catch {
      inputEl.value = '';
      const lang = currentState?.language ?? 'ar';
      el('nc-weights-status').textContent = MESSAGES[lang].ncWeightsInvalid;
    }
  });

  el('nc-remove-btn').addEventListener('click', async () => {
    const targetId = pendingOptionalModel;
    if (!targetId) return;
    await deleteModelWeights(targetId);
    await refreshAvailability();
    if (currentState?.modelId === targetId) {
      const fallback: ModelId = currentState.platform === 'mobile' ? 'fastenhancer' : 'dpdfnet_hr';
      const r = await sendBg({ type: 'SET_MODEL', modelId: fallback });
      if (r.state) currentState = r.state;
    }
    render();
  });

  el('backend-wasm').addEventListener('click', async () => {
    const r = await sendBg({ type: 'SET_BACKEND', backend: 'wasm' satisfies ExecutionBackend });
    if (r.state) currentState = r.state;
    render();
  });

  el('backend-webgpu').addEventListener('click', async () => {
    const r = await sendBg({ type: 'SET_BACKEND', backend: 'webgpu' satisfies ExecutionBackend });
    if (r.state) currentState = r.state;
    render();
  });
}

void init();
