import { MESSAGES } from '../i18n/messages';
import { loadStemgenWeights, saveStemgenWeights } from '../worker/model-store';
import type { ExtensionState } from '../background/lifecycle';
import type { ExecutionBackend, ModelId } from '../worker/engines/types';

let currentState: ExtensionState | null = null;
let currentTab: { id: number | null; title: string; url?: string } | null = null;
let pendingStemgenSelect = false;
let hasPackagedStemgen = false;
let hasStoredStemgen = false;

const el = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

async function checkStemgenAvailability(): Promise<void> {
  const stored = await loadStemgenWeights();
  hasStoredStemgen = stored !== null;
  try {
    const resp = await fetch(chrome.runtime.getURL('models/non-commercial/stemgen_rt_vocals.onnx'), {
      method: 'HEAD',
    });
    hasPackagedStemgen = resp.ok;
  } catch {
    hasPackagedStemgen = false;
  }
}

async function sendBg<T = { ok: boolean; state?: ExtensionState; error?: string }>(
  msg: Record<string, unknown>
): Promise<T> {
  return chrome.runtime.sendMessage(msg) as Promise<T>;
}

function render(): void {
  if (!currentState) return;
  const s = currentState;
  const lang = s.language;
  const t = MESSAGES[lang];

  document.documentElement.lang = lang;
  document.documentElement.dir = lang === 'ar' ? 'rtl' : 'ltr';

  el('app-name').textContent = t.appName;
  el('app-subtitle').textContent = t.subtitle;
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
    if (s.error === 'RESTRICTED_PAGE') alertBox.textContent = t.errRestricted;
    else if (s.error === 'NC_LICENSE_REQUIRED') alertBox.textContent = t.errNcRequired;
    else if (s.error === 'STEMGEN_WEIGHTS_NOT_FOUND') alertBox.textContent = t.errNoWeights;
    else alertBox.textContent = s.error;
  } else if (!s.active && s.stopReason === 'cross_origin_navigation') {
    alertBox.classList.remove('hidden');
    alertBox.textContent = t.stopCrossOrigin;
  } else {
    alertBox.classList.add('hidden');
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

  // Engine selector cards (pure DOM nodes, zero innerHTML)
  el('engine-heading').textContent = t.engineHeading;
  const list = el('engine-list');
  list.replaceChildren();
  const ids: ModelId[] = ['stemgen_rt', 'dpdfnet_hr', 'fastenhancer'];
  for (const id of ids) {
    const info = t.engines[id];
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'engine-item' + (s.modelId === id ? ' selected' : '');
    btn.dataset.modelId = id;
    btn.setAttribute('role', 'radio');
    btn.setAttribute('aria-checked', String(s.modelId === id));

    const titleEl = document.createElement('span');
    titleEl.className = 'engine-item-title';
    titleEl.textContent = info.name;
    const badgeEl = document.createElement('span');
    badgeEl.className = 'engine-item-badge';
    badgeEl.textContent = info.badge;
    const descEl = document.createElement('span');
    descEl.className = 'engine-item-desc';
    descEl.textContent = info.desc;

    btn.append(titleEl, badgeEl, descEl);
    btn.addEventListener('click', () => onSelectModel(id));
    list.appendChild(btn);
  }

  // CC BY-NC-SA 4.0 Gate
  const showNcGate =
    pendingStemgenSelect ||
    s.modelId === 'stemgen_rt' && (!s.stemgenLicenseAccepted || (!hasPackagedStemgen && !hasStoredStemgen));
  const ncGate = el('nc-gate');
  if (showNcGate && (!s.stemgenLicenseAccepted || (!hasPackagedStemgen && !hasStoredStemgen))) {
    ncGate.classList.remove('hidden');
    el('nc-gate-title').textContent = t.ncGateTitle;
    el('nc-gate-body').textContent = t.ncGateBody;
    const accBtn = el<HTMLButtonElement>('nc-accept-btn');
    accBtn.textContent = t.ncAcceptBtn;
    accBtn.classList.toggle('hidden', s.stemgenLicenseAccepted);

    const impWrap = el('nc-import-wrap');
    if (!hasPackagedStemgen) {
      impWrap.classList.remove('hidden');
      el('nc-import-label').textContent = t.ncImportLabel;
      el('nc-weights-status').textContent = hasStoredStemgen ? t.ncWeightsReady : t.ncWeightsMissing;
    } else {
      impWrap.classList.add('hidden');
    }
  } else {
    ncGate.classList.add('hidden');
  }

  // Backend selector
  el('backend-heading').textContent = t.backendHeading;
  el('backend-wasm').textContent = t.backendWasm;
  const webgpuBtn = el<HTMLButtonElement>('backend-webgpu');
  webgpuBtn.textContent = t.backendWebgpu;
  webgpuBtn.disabled = true;
  el('backend-wasm').classList.toggle('active', true);
  webgpuBtn.classList.toggle('active', false);

  const backendNote = el('backend-note');
  backendNote.classList.remove('hidden');
  backendNote.textContent = s.telemetry?.fallbackReason ?? t.backendWebgpuNote;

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

  el('privacy-note').textContent = t.privacyNote;
}

async function onSelectModel(id: ModelId): Promise<void> {
  if (!currentState) return;
  if (id === 'stemgen_rt') {
    await checkStemgenAvailability();
    if (!currentState.stemgenLicenseAccepted || (!hasPackagedStemgen && !hasStoredStemgen)) {
      pendingStemgenSelect = true;
      render();
      return;
    }
  }
  pendingStemgenSelect = false;
  const resp = await sendBg({ type: 'SET_MODEL', modelId: id });
  if (resp.state) currentState = resp.state;
  render();
}

async function init(): Promise<void> {
  await checkStemgenAvailability();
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

  el<HTMLInputElement>('wet-slider').addEventListener('input', async (ev) => {
    const val = Number((ev.target as HTMLInputElement).value) / 100;
    const r = await sendBg({ type: 'SET_WET_MIX', wetMix: val });
    if (r.state) currentState = r.state;
    render();
  });

  el('nc-accept-btn').addEventListener('click', async () => {
    const r = await sendBg({ type: 'ACCEPT_STEMGEN_LICENSE' });
    if (r.state) currentState = r.state;
    if (hasPackagedStemgen || hasStoredStemgen) {
      pendingStemgenSelect = false;
      const r2 = await sendBg({ type: 'SET_MODEL', modelId: 'stemgen_rt' });
      if (r2.state) currentState = r2.state;
    }
    render();
  });

  el<HTMLInputElement>('nc-file-input').addEventListener('change', async (ev) => {
    const inputEl = ev.target as HTMLInputElement;
    const file = inputEl.files?.[0];
    if (!file) return;
    try {
      const buf = await file.arrayBuffer();
      await saveStemgenWeights(buf, file.name);
      hasStoredStemgen = true;
      if (currentState?.stemgenLicenseAccepted) {
        pendingStemgenSelect = false;
        const r2 = await sendBg({ type: 'SET_MODEL', modelId: 'stemgen_rt' });
        if (r2.state) currentState = r2.state;
      }
      render();
    } catch {
      hasStoredStemgen = false;
      inputEl.value = '';
      const lang = currentState?.language ?? 'ar';
      el('nc-weights-status').textContent = MESSAGES[lang].ncWeightsInvalid;
    }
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
