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
  type SceneTelemetry,
} from '../dsp/audio-scene';
import {
  resolveActivePreset,
  type ExtensionState,
  type SmartPresetId,
} from '../background/lifecycle';
import {
  checkForUpdates,
  dismissUpdate,
  sanitizeReleaseUrl,
  type UpdateStatus,
} from '../shared/update-checker';
import type { ExecutionBackend } from '../worker/engines/types';

type SceneTelemetryExt = SceneTelemetry & {
  musicActivity?: number;
  sfxRestore?: number;
  speechActivity?: number;
  sfxProtectedCount?: number;
  contentProfile?: string;
};

type ExtensionStateExt = ExtensionState & {
  rememberedSites?: string[];
};

const EXTRA_SCENE_LABELS_AR: Record<string, string> = {
  sfx_veto_restore: 'حماية مؤثر صوتي',
  sfx_music_negotiating: 'تفاهم المحركين (موسيقى + مؤثر)',
};

const EXTRA_SCENE_LABELS_EN: Record<string, string> = {
  sfx_veto_restore: 'SFX Protected (Veto)',
  sfx_music_negotiating: 'Dual-Engine Arbitration',
};

let currentState: ExtensionStateExt | null = null;
let currentTab: { id: number | null; title: string; url?: string } | null = null;
let pendingOptionalModel: OptionalModelId | null = null;
let hasPackagedStemgen = false;
let storedOptionalIds = new Set<OptionalModelId>();
let experimentalDrawerOpen = false;
let updateStatus: UpdateStatus | null = null;
let checkingUpdate = false;

function getCurrentVersion(): string {
  try {
    return chrome.runtime.getManifest().version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

async function runUpdateCheck(force: boolean): Promise<void> {
  if (checkingUpdate) return;
  checkingUpdate = true;
  render();
  try {
    updateStatus = await checkForUpdates(getCurrentVersion(), { force });
    void sendBg({
      type: 'UPDATE_STATUS_SYNC',
      updateAvailable: updateStatus.updateAvailable,
      dismissed: updateStatus.dismissed,
      latestVersion: updateStatus.latestVersion,
    }).catch(() => {});
  } finally {
    checkingUpdate = false;
    render();
  }
}

const el = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

const BIDI_TOKEN_RE =
  /(<[a-z]+>|[a-z]+:\/\/|\.[a-z0-9]{2,6}\b|[+~><−-]?\d+(?:[.,–-]\d+)?(?:\s*(?:dB|kHz|Hz|ms|MB|KB|%|×))?|[A-Za-z][A-Za-z0-9._/+:-]*(?:\s+[A-Za-z0-9._/+:-]+)*)/g;

/** Safely renders mixed Arabic/Latin text by isolating Latin, unit, extension, and signed-number spans in <bdi dir="ltr">. */
function setBidiText(target: HTMLElement, text: string): void {
  const frag = document.createDocumentFragment();
  let lastIndex = 0;
  BIDI_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = BIDI_TOKEN_RE.exec(text)) !== null) {
    if (match.index > lastIndex) {
      frag.appendChild(document.createTextNode(text.slice(lastIndex, match.index)));
    }
    const bdi = document.createElement('bdi');
    bdi.dir = 'ltr';
    bdi.textContent = match[0];
    frag.appendChild(bdi);
    lastIndex = BIDI_TOKEN_RE.lastIndex;
  }
  if (lastIndex < text.length) {
    frag.appendChild(document.createTextNode(text.slice(lastIndex)));
  }
  target.replaceChildren(frag);
}

function clampPct(v: number | undefined): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(100, Math.round(v * 100)));
}

function extractHost(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return parsed.hostname || null;
  } catch {
    return null;
  }
}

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

async function sendBg<T = { ok: boolean; state?: ExtensionStateExt; error?: string }>(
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

  setBidiText(el('app-name'), t.appName);
  setBidiText(el('app-subtitle'), isMobile ? t.subtitleMobile : t.subtitle);
  el('lang-btn').textContent = t.langSwitch;

  const pill = el('status-pill');
  pill.className = 'status-tag';
  if (s.status === 'error') {
    setBidiText(pill, t.statusError);
    pill.classList.add('status-error');
  } else if (s.active && s.bypass) {
    setBidiText(pill, t.statusBypassed);
    pill.classList.add('status-bypass');
  } else if (s.active) {
    setBidiText(pill, t.statusActive);
    pill.classList.add('status-active');
  } else if (s.status === 'starting') {
    setBidiText(pill, t.statusStarting);
    pill.classList.add('status-idle');
  } else {
    setBidiText(pill, t.statusIdle);
    pill.classList.add('status-idle');
  }

  const tabInfo = el('tab-info');
  const primaryBtn = el<HTMLButtonElement>('primary-btn');
  const moveBtn = el<HTMLButtonElement>('move-btn');
  const sameTab = s.active && currentTab?.id !== null && currentTab?.id === s.capturedTabId;

  if (s.active) {
    tabInfo.classList.remove('hidden');
    setBidiText(el('tab-info-label'), sameTab ? t.capturingThisTab : t.capturingOtherTab);
    const titleBdi = el('tab-info-title').querySelector('bdi');
    if (titleBdi) {
      titleBdi.textContent = s.capturedTitle || 'Tab';
    } else {
      el('tab-info-title').textContent = s.capturedTitle || 'Tab';
    }
    setBidiText(primaryBtn, t.stopCapture);
    primaryBtn.classList.add('is-stop');
    if (!sameTab && currentTab?.id) {
      setBidiText(moveBtn, t.moveCapture);
      moveBtn.classList.remove('hidden');
    } else {
      moveBtn.classList.add('hidden');
    }
  } else {
    tabInfo.classList.add('hidden');
    setBidiText(primaryBtn, t.startOnTab);
    primaryBtn.classList.remove('is-stop');
    moveBtn.classList.add('hidden');
  }

  // Remembered site hint & forget row
  const tabHost = extractHost(currentTab?.url);
  const rememberedSites = Array.isArray(s.rememberedSites) ? s.rememberedSites : [];
  const isRememberedSite = Boolean(tabHost && rememberedSites.includes(tabHost));
  const remHint = el('remembered-site-hint');
  if (isRememberedSite && !s.active && tabHost) {
    remHint.classList.remove('hidden');
    setBidiText(el('remembered-site-text'), `${t.rememberedSiteHint} ${tabHost}`);
  } else {
    remHint.classList.add('hidden');
  }

  const forgetRow = el('forget-site-row');
  if (isRememberedSite && tabHost) {
    forgetRow.classList.remove('hidden');
    setBidiText(el('forget-site-label'), `${t.forgetSiteLabel}: ${tabHost}`);
    setBidiText(el('forget-site-btn'), t.forgetSiteBtn);
  } else {
    forgetRow.classList.add('hidden');
  }

  const alertBox = el('alert-box');
  if (s.error) {
    alertBox.classList.remove('hidden');
    setBidiText(alertBox, resolveErrorText(s.error, lang));
  } else if (!s.active && s.stopReason === 'cross_origin_navigation') {
    alertBox.classList.remove('hidden');
    setBidiText(alertBox, t.stopCrossOrigin);
  } else {
    alertBox.classList.add('hidden');
  }

  const warningBox = el('warning-box');
  if (s.warning === 'CROSS_ORIGIN_SILENCE') {
    warningBox.classList.remove('hidden');
    setBidiText(warningBox, t.warnCrossOriginSilence);
  } else {
    warningBox.classList.add('hidden');
  }

  const bypassBtn = el<HTMLButtonElement>('bypass-btn');
  bypassBtn.classList.toggle('active', s.bypass);
  bypassBtn.setAttribute('aria-pressed', String(s.bypass));
  setBidiText(el('bypass-label'), t.bypassLabel);
  setBidiText(el('bypass-hint'), t.bypassHint);
  setBidiText(el('prepare-label'), t.prepareBtn);

  // Live Dual-Engine Strip
  setBidiText(el('dual-engine-heading'), t.dualEngineHeading);
  setBidiText(el('lbl-meter-speech'), t.meterSpeech);
  setBidiText(el('lbl-meter-music'), t.meterMusic);
  setBidiText(el('lbl-meter-sfx'), t.meterSfx);

  const scExt = s.sceneTelemetry as SceneTelemetryExt | null | undefined;
  const speechPct = s.active
    ? clampPct(scExt?.speechActivity ?? 0)
    : 0;
  const musicPct = s.active && !s.bypass
    ? clampPct(scExt?.musicActivity ?? scExt?.wetGain ?? 0)
    : 0;
  const sfxPct = s.active && !s.bypass
    ? clampPct(scExt?.sfxRestore ?? 0)
    : 0;

  el('meter-speech-fill').style.width = `${speechPct}%`;
  el('meter-music-fill').style.width = `${musicPct}%`;
  el('meter-sfx-fill').style.width = `${sfxPct}%`;
  el('meter-speech-val').textContent = `${speechPct}%`;
  const redDb = s.active && !s.bypass ? (s.musicReductionDb ?? scExt?.musicReductionDb ?? 0) : 0;
  el('meter-music-val').textContent =
    s.active && !s.bypass && redDb > 0.2 ? `${musicPct}% (-${redDb.toFixed(1)} dB)` : `${musicPct}%`;
  el('meter-sfx-val').textContent = `${sfxPct}%`;

  const longSfxBadge = el('long-sfx-badge');
  const isLongSfx = Boolean(s.active && !s.bypass && scExt?.sustainedSfx);
  longSfxBadge.classList.toggle('hidden', !isLongSfx);
  setBidiText(longSfxBadge, t.longSfxBadge);

  const sfxCount = scExt?.sfxProtectedCount ?? 0;
  setBidiText(el('sfx-protected-count'), `${t.sfxProtectedPrefix} ${sfxCount}`);

  const profileKey = scExt?.contentProfile ?? 'balanced';
  const profileLabel =
    profileKey === 'speech'
      ? t.profileSpeech
      : profileKey === 'sfx_rich'
        ? t.profileSfxRich
        : profileKey === 'music_heavy'
          ? t.profileMusicHeavy
          : t.profileBalanced;
  setBidiText(el('content-profile-tag'), profileLabel);

  // Advanced Settings Summary
  setBidiText(el('advanced-summary-text'), t.advancedSettings);

  setBidiText(el('presets-heading'), t.presetsHeading);
  const pAuto = el<HTMLButtonElement>('preset-auto');
  const pCinema = el<HTMLButtonElement>('preset-cinema');
  const pStrong = el<HTMLButtonElement>('preset-strong');
  const pGentle = el<HTMLButtonElement>('preset-gentle');
  setBidiText(pAuto, t.presetAuto);
  setBidiText(pCinema, t.presetCinema);
  setBidiText(pStrong, t.presetStrong);
  setBidiText(pGentle, t.presetGentle);
  const activePreset = resolveActivePreset(s);
  pAuto.classList.toggle('active', activePreset === 'auto');
  pCinema.classList.toggle('active', activePreset === 'cinema_sfx');
  pStrong.classList.toggle('active', activePreset === 'strong');
  pGentle.classList.toggle('active', activePreset === 'gentle');
  const presetDescText =
    activePreset === 'auto'
      ? t.presetDescAuto
      : activePreset === 'strong'
        ? t.presetDescStrong
        : activePreset === 'cinema_sfx'
          ? t.presetDescCinema
          : activePreset === 'gentle'
            ? t.presetDescGentle
            : t.presetDescCustom;
  setBidiText(el('preset-desc'), presetDescText);

  setBidiText(el('strength-heading'), t.musicStrengthHeading);
  const strengthCur = s.musicStrength ?? 'balanced';
  for (const [btnId, val, label] of [
    ['strength-gentle', 'gentle', t.strengthGentle],
    ['strength-balanced', 'balanced', t.strengthBalanced],
    ['strength-ultra', 'ultra', t.strengthUltra],
  ] as const) {
    const btn = el<HTMLButtonElement>(btnId);
    setBidiText(btn, label);
    btn.classList.toggle('active', strengthCur === val);
  }

  setBidiText(el('sfx-mode-heading'), t.sfxModeHeading);
  const sfxCur = s.sfxMode ?? 'standard';
  for (const [btnId, val, label] of [
    ['sfx-off', 'off', t.sfxOff],
    ['sfx-standard', 'standard', t.sfxStandard],
    ['sfx-extended', 'extended', t.sfxExtended],
  ] as const) {
    const btn = el<HTMLButtonElement>(btnId);
    setBidiText(btn, label);
    btn.classList.toggle('active', sfxCur === val);
  }

  const vcBtn = el<HTMLButtonElement>('voice-clarity-btn');
  const vcOn = Boolean(s.voiceClarity);
  vcBtn.classList.toggle('active', vcOn);
  vcBtn.setAttribute('aria-pressed', String(vcOn));
  setBidiText(el('voice-clarity-label'), t.voiceClarityLabel);
  setBidiText(el('voice-clarity-hint'), t.voiceClarityHint);

  setBidiText(el('mix-label'), t.mixLabel);
  setBidiText(el('mix-orig'), t.originalPct);
  setBidiText(el('mix-proc'), t.processedPct);
  const pct = Math.round(s.wetMix * 100);
  el<HTMLInputElement>('wet-slider').value = String(pct);
  el('mix-readout').textContent = `${pct}%`;

  // Live Smart Scene Card
  setBidiText(el('scene-heading'), t.sceneHeading);
  const smartBtn = el<HTMLButtonElement>('scene-toggle-btn');
  const smartOn = s.smartScenes !== false;
  smartBtn.classList.toggle('active', smartOn);
  smartBtn.setAttribute('aria-pressed', String(smartOn));
  setBidiText(el('smart-scenes-label'), t.smartScenesLabel);

  const sceneLabels: Record<string, string> =
    s.language === 'ar'
      ? { ...SCENE_LABELS_AR, ...EXTRA_SCENE_LABELS_AR }
      : { ...SCENE_LABELS_EN, ...EXTRA_SCENE_LABELS_EN };

  let activeSceneId: string = 'warmup_sync';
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
  scenePill.className = 'status-tag';
  if (!s.active) {
    scenePill.classList.add('status-idle');
    setBidiText(scenePill, t.statusIdle);
  } else {
    if (
      activeSceneId === 'clean_speech_passthrough' ||
      activeSceneId === 'singing_or_chant' ||
      activeSceneId === 'sfx_veto_restore' ||
      activeSceneId === 'sfx_music_negotiating' ||
      activeSceneId === 'speech_plus_music' ||
      activeSceneId === 'music_only_suppress' ||
      activeSceneId === 'quiet_bed_guard' ||
      activeSceneId === 'music_onset_fast_attack'
    ) {
      scenePill.classList.add('status-active');
    } else if (
      activeSceneId === 'manual_bypass' ||
      activeSceneId === 'model_warm_switching' ||
      activeSceneId === 'underrun_recovery' ||
      activeSceneId === 'speech_collapse_repair'
    ) {
      scenePill.classList.add('status-bypass');
    } else {
      scenePill.classList.add('status-idle');
    }
    setBidiText(scenePill, sceneLabels[activeSceneId] ?? activeSceneId);
  }

  const sceneMeta = el('scene-meta');
  if (s.active && s.sceneTelemetry) {
    const sc = s.sceneTelemetry;
    setBidiText(
      sceneMeta,
      s.language === 'ar'
        ? `العزل الفعلي: ${Math.round(sc.wetGain * 100)}% — سياق نظيف: ${Math.round(sc.cleanContext * 100)}% — ترميم: ${Math.round(sc.repair * 100)}%`
        : `Wet: ${Math.round(sc.wetGain * 100)}% — Clean ctx: ${Math.round(sc.cleanContext * 100)}% — Repair: ${Math.round(sc.repair * 100)}%`
    );
  } else {
    setBidiText(sceneMeta, smartOn ? t.sceneIdleNote : t.sceneDisabledNote);
  }

  const chipLim = el('chip-limiter');
  const limOn = Boolean(s.active && s.sceneTelemetry?.peakLimiterActive);
  setBidiText(chipLim, limOn ? t.chipLimiterActive : t.chipLimiterQuiet);
  chipLim.className = limOn ? 'scene-chip active' : 'scene-chip';

  const chipChan = el('chip-channel');
  if (s.active && s.telemetry) {
    setBidiText(chipChan, s.telemetry.dualMonoActive ? t.chipChannelMono : t.chipChannelStereo);
    chipChan.className = 'scene-chip ok';
  } else {
    chipChan.textContent = '—';
    chipChan.className = 'scene-chip';
  }

  const chipSwitch = el('chip-switch');
  setBidiText(chipSwitch, s.modelSwitching ? t.chipSwitchBusy : t.chipSwitchOk);
  chipSwitch.className = s.modelSwitching ? 'scene-chip active' : 'scene-chip';

  const chipWasm = el('chip-wasm');
  const wasmFallback = Boolean(
    s.active && s.backend === 'webgpu' && s.telemetry?.activeBackend === 'wasm' && s.telemetry?.fallbackReason
  );
  chipWasm.classList.toggle('hidden', !wasmFallback);
  if (wasmFallback) {
    setBidiText(chipWasm, t.chipWasmFallback);
    chipWasm.className = 'scene-chip active';
  }

  const histWrap = el('scene-history-wrap');
  const histList = el('scene-history-list');
  const hist = s.sceneTelemetry?.history ?? [];
  if (s.active && hist.length > 0) {
    histWrap.classList.remove('hidden');
    setBidiText(el('scene-history-heading'), t.sceneHistoryHeading);
    histList.replaceChildren();
    for (const item of hist.slice(-5).reverse()) {
      const row = document.createElement('div');
      const fromLabel = sceneLabels[item.from] ?? item.from;
      const toLabel = sceneLabels[item.to] ?? item.to;
      setBidiText(row, `${fromLabel} → ${toLabel} (${Math.round(item.wetGain * 100)}%)`);
      histList.appendChild(row);
    }
  } else {
    histWrap.classList.add('hidden');
  }

  // Engine selector cards (pure DOM nodes, zero innerHTML)
  setBidiText(el('engine-heading'), t.engineHeading);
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
    setBidiText(titleEl, info.name);

    const statusPill = document.createElement('span');
    statusPill.className = 'engine-status-pill' + (ready ? ' ready' : '');
    if (!isOptionalModelId(id)) {
      setBidiText(statusPill, t.pillBundled);
    } else if (ready) {
      setBidiText(statusPill, t.pillLoaded);
    } else {
      setBidiText(statusPill, t.pillImport);
    }
    header.append(titleEl, statusPill);

    const badgeEl = document.createElement('span');
    badgeEl.className = 'engine-item-badge';
    setBidiText(badgeEl, info.badge);

    const descEl = document.createElement('span');
    descEl.className = 'engine-item-desc';
    setBidiText(descEl, info.desc);

    btn.append(header, badgeEl, descEl);
    btn.addEventListener('click', () => void onSelectModel(id));
    return btn;
  };

  const appendGroup = (label: string, ids: ModelId[]) => {
    const grp = document.createElement('div');
    grp.className = 'engine-group-label';
    setBidiText(grp, label);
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
  setBidiText(expSummary, t.experimentalGroupLabel);
  expDetails.appendChild(expSummary);

  const expWarn = document.createElement('p');
  expWarn.className = 'exp-warning';
  setBidiText(expWarn, t.experimentalWarning);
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
    setBidiText(
      el('nc-gate-title'),
      isStemgen ? t.ncGateTitle : `${t.optGateTitlePrefix}${t.engines[drawerModel].name}`
    );
    setBidiText(el('nc-gate-body'), isStemgen ? t.ncGateBody : t.optGateBody);

    const dlLink = el<HTMLAnchorElement>('opt-download-link');
    dlLink.href = spec.officialUrl;
    setBidiText(dlLink, `${t.optDownloadLink} (${spec.fileName} — ${spec.sizeLabel})`);
    dlLink.classList.remove('hidden');

    const shaHint = el('opt-sha-hint');
    setBidiText(shaHint, `${t.optShaHintPrefix}${spec.expectedSha256.slice(0, 16)}…`);
    shaHint.classList.remove('hidden');

    const accBtn = el<HTMLButtonElement>('nc-accept-btn');
    setBidiText(accBtn, t.ncAcceptBtn);
    accBtn.classList.toggle('hidden', !isStemgen || s.stemgenLicenseAccepted);

    const impWrap = el('nc-import-wrap');
    if (isStemgen && hasPackagedStemgen) {
      impWrap.classList.add('hidden');
    } else {
      impWrap.classList.remove('hidden');
      setBidiText(el('nc-import-label'), t.ncImportLabel);
      setBidiText(
        el('nc-weights-status'),
        isReady ? t.ncWeightsReady : isStemgen ? t.ncWeightsMissing : t.optWeightsMissing
      );
      const removeBtn = el<HTMLButtonElement>('nc-remove-btn');
      setBidiText(removeBtn, t.optRemoveBtn);
      removeBtn.classList.toggle('hidden', !isStored);
    }
  } else {
    ncGate.classList.add('hidden');
  }

  // Backend Selector (WASM SIMD + Experimental WebGPU with automatic fallback)
  setBidiText(el('backend-heading'), t.backendHeading);
  const wasmBtn = el<HTMLButtonElement>('backend-wasm');
  const webgpuBtn = el<HTMLButtonElement>('backend-webgpu');
  setBidiText(wasmBtn, t.backendWasm);
  setBidiText(webgpuBtn, t.backendWebgpu);
  webgpuBtn.disabled = false;
  wasmBtn.classList.toggle('active', s.backend === 'wasm');
  webgpuBtn.classList.toggle('active', s.backend === 'webgpu');

  const backendNote = el('backend-note');
  backendNote.classList.remove('hidden', 'backend-fallback-alert');
  if (s.backend === 'webgpu' && s.telemetry?.activeBackend === 'wasm' && s.telemetry?.fallbackReason) {
    backendNote.classList.add('backend-fallback-alert');
    setBidiText(backendNote, `${t.backendFallbackPrefix}${s.telemetry.fallbackReason}`);
  } else if (s.telemetry?.fallbackReason) {
    backendNote.classList.add('backend-fallback-alert');
    setBidiText(backendNote, s.telemetry.fallbackReason);
  } else {
    setBidiText(
      backendNote,
      s.backend === 'webgpu' ? t.backendWebgpuNoteExperimental : t.backendWebgpuNoteWasm
    );
  }

  // Live Telemetry
  const telCard = el('telemetry-card');
  if (s.active) {
    telCard.classList.remove('hidden');
    setBidiText(el('telemetry-heading'), t.telemetryHeading);
    setBidiText(el('lbl-latency'), t.metricLatency);
    setBidiText(el('lbl-rtf'), t.metricRtf);
    setBidiText(el('lbl-infer'), t.metricInfer);
    setBidiText(el('lbl-underruns'), t.metricUnderruns);
    setBidiText(el('lbl-heap'), t.metricHeap);
    setBidiText(el('lbl-mono'), t.metricMono);

    el('val-latency').textContent =
      s.measuredLatencyMs !== null ? `${s.measuredLatencyMs.toFixed(1)} ms` : '—';
    el('val-rtf').textContent = s.telemetry ? s.telemetry.rtf.toFixed(3) : '—';
    el('val-infer').textContent = s.telemetry
      ? `${s.telemetry.avgInferMs.toFixed(2)} / ${s.telemetry.p95InferMs.toFixed(2)} ms`
      : '—';
    el('val-underruns').textContent = String(s.underruns);
    el('val-heap').textContent = s.heapMb !== null ? `${s.heapMb.toFixed(1)} MB` : 'N/A';
    setBidiText(
      el('val-mono'),
      s.telemetry ? (s.telemetry.dualMonoActive ? t.activeYes : t.activeNo) : '—'
    );
  } else {
    telCard.classList.add('hidden');
  }

  setBidiText(el('privacy-note'), isMobile ? t.privacyNoteMobile : t.privacyNote);

  const curVer = getCurrentVersion();
  el('version-badge').textContent = `v${curVer}`;
  const checkBtn = el<HTMLButtonElement>('check-update-btn');
  checkBtn.disabled = checkingUpdate;
  setBidiText(checkBtn, checkingUpdate ? t.updateChecking : t.updateCheckBtn);

  const updStatusEl = el('update-check-status');
  if (checkingUpdate) {
    setBidiText(updStatusEl, t.updateChecking);
  } else if (updateStatus?.status === 'up_to_date') {
    setBidiText(updStatusEl, t.updateUpToDate);
  } else if (updateStatus?.status === 'offline') {
    setBidiText(updStatusEl, t.updateOffline);
  } else {
    updStatusEl.textContent = '';
  }

  const banner = el('update-banner');
  if (updateStatus?.updateAvailable && !updateStatus.dismissed && updateStatus.latestVersion) {
    banner.classList.remove('hidden');
    setBidiText(
      el('update-banner-title'),
      `${t.updateAvailablePrefix} v${updateStatus.latestVersion}`
    );
    setBidiText(el('update-banner-sub'), `${t.updateCurrentPrefix}: v${curVer}`);
    setBidiText(el('update-download-btn'), t.updateDownloadBtn);
    el('update-dismiss-btn').setAttribute('aria-label', t.updateDismissAria);
  } else {
    banner.classList.add('hidden');
  }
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
  const resp = await sendBg<{ state: ExtensionStateExt; currentTab: typeof currentTab }>({
    type: 'GET_STATE',
  });
  currentState = resp.state;
  currentTab = resp.currentTab;
  render();
  void runUpdateCheck(false);

  el('update-download-btn').addEventListener('click', () => {
    const url = sanitizeReleaseUrl(updateStatus?.releaseUrl);
    if (chrome.tabs?.create) {
      void chrome.tabs.create({ url });
    } else {
      window.open(url, '_blank', 'noopener,noreferrer');
    }
  });

  el('update-dismiss-btn').addEventListener('click', async () => {
    if (!updateStatus?.latestVersion) return;
    await dismissUpdate(updateStatus.latestVersion);
    updateStatus = { ...updateStatus, dismissed: true };
    void sendBg({
      type: 'UPDATE_STATUS_SYNC',
      updateAvailable: updateStatus.updateAvailable,
      dismissed: true,
      latestVersion: updateStatus.latestVersion,
    }).catch(() => {});
    render();
  });

  el('check-update-btn').addEventListener('click', () => {
    void runUpdateCheck(true);
  });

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

  el('prepare-btn').addEventListener('click', () => {
    const base = chrome.runtime.getURL('prepare.html');
    const url =
      typeof currentTab?.id === 'number' && currentTab.id > 0
        ? `${base}?sourceTabId=${currentTab.id}`
        : base;
    if (chrome.tabs?.create) {
      void chrome.tabs.create({ url });
    } else {
      window.open(url, '_blank', 'noopener,noreferrer');
    }
  });

  el('forget-site-btn').addEventListener('click', async () => {
    const host = extractHost(currentTab?.url);
    if (!host) return;
    const r = await sendBg({ type: 'FORGET_SITE', hostname: host });
    if (r.state) currentState = r.state;
    render();
  });

  for (const [btnId, preset] of [
    ['preset-auto', 'auto'],
    ['preset-cinema', 'cinema_sfx'],
    ['preset-strong', 'strong'],
    ['preset-gentle', 'gentle'],
  ] as [string, SmartPresetId][]) {
    el(btnId).addEventListener('click', async () => {
      const r = await sendBg({ type: 'SET_PRESET', preset });
      if (r.state) currentState = r.state;
      render();
    });
  }

  for (const [btnId, strength] of [
    ['strength-gentle', 'gentle'],
    ['strength-balanced', 'balanced'],
    ['strength-ultra', 'ultra'],
  ] as const) {
    el(btnId).addEventListener('click', async () => {
      const r = await sendBg({ type: 'SET_MUSIC_STRENGTH', musicStrength: strength });
      if (r.state) currentState = r.state;
      render();
    });
  }

  for (const [btnId, mode] of [
    ['sfx-off', 'off'],
    ['sfx-standard', 'standard'],
    ['sfx-extended', 'extended'],
  ] as const) {
    el(btnId).addEventListener('click', async () => {
      const r = await sendBg({ type: 'SET_SFX_MODE', sfxMode: mode });
      if (r.state) currentState = r.state;
      render();
    });
  }

  el('voice-clarity-btn').addEventListener('click', async () => {
    if (!currentState) return;
    const r = await sendBg({ type: 'SET_VOICE_CLARITY', enabled: !currentState.voiceClarity });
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
      setBidiText(el('nc-weights-status'), MESSAGES[lang].ncWeightsInvalid);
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
