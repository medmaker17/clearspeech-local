import { AudioSceneEngine } from '../dsp/audio-scene';
import type { MusicStrength } from '../dsp/audio-options';
import type { SfxProtectionMode } from '../dsp/sfx-arbiter';
import { AutoLeveler } from '../dsp/auto-leveler';
import { DelayCompensatedMixer } from '../dsp/delay-mix';
import { smoothBidirectionalBlend } from '../dsp/preclean-blend';
import { computeWorkletHopSize, MODEL_CATALOG } from '../worker/model-catalog';
import type { ModelId } from '../worker/engines/types';

const TARGET_SR = 48000;
const PASS2_HOP = 480;
const SUPPORTED_PREPARE_MODELS: ModelId[] = [
  'dpdfnet_hr',
  'dpdfnet8_hr',
  'fastenhancer',
  'fastenhancer_m',
  'gtcrn',
];

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

const dropZone = $<HTMLElement>('drop-zone');
const fileInput = $<HTMLInputElement>('file-input');
const pickFileBtn = $<HTMLButtonElement>('pick-file-btn');
const urlInput = $<HTMLInputElement>('url-input');
const loadUrlBtn = $<HTMLButtonElement>('load-url-btn');
const modelSelect = $<HTMLSelectElement>('model-select');
const strengthSelect = $<HTMLSelectElement>('strength-select');
const sfxModeSelect = $<HTMLSelectElement>('sfx-mode-select');
const voiceClarityChk = $<HTMLInputElement>('voice-clarity-chk');
const langBtn = $<HTMLButtonElement>('lang-btn');
const progressCard = $<HTMLElement>('progress-card');
const progressStage = $<HTMLElement>('progress-stage');
const progressEta = $<HTMLElement>('progress-eta');
const progressFill = $<HTMLElement>('progress-fill');
const reportCard = $<HTMLElement>('report-card');
const valMusicRemoved = $<HTMLElement>('val-music-removed');
const valSfxProtected = $<HTMLElement>('val-sfx-protected');
const valLag = $<HTMLElement>('val-lag');
const playerCard = $<HTMLElement>('player-card');
const videoEl = $<HTMLVideoElement>('video-el');
const playBtn = $<HTMLButtonElement>('play-btn');
const abBtn = $<HTMLButtonElement>('ab-btn');
const seekSlider = $<HTMLInputElement>('seek-slider');
const timeLabel = $<HTMLElement>('time-label');
const rateSelect = $<HTMLSelectElement>('rate-select');
const prepWetSlider = $<HTMLInputElement>('prep-wet-slider');
const prepWetVal = $<HTMLElement>('prep-wet-val');
const downloadWavBtn = $<HTMLButtonElement>('download-wav-btn');
const errorBox = $<HTMLElement>('error-box');

const urlParams = new URLSearchParams(window.location.search);
const parsedSourceTabId = Number(urlParams.get('sourceTabId'));
const sourceTabId = Number.isInteger(parsedSourceTabId) && parsedSourceTabId > 0 ? parsedSourceTabId : undefined;

let lang: 'ar' | 'en' = 'ar';
let audioCtx: AudioContext | null = null;
let dryBuffer: AudioBuffer | null = null;
let cleanBuffer: AudioBuffer | null = null;
let activeDrySource: AudioBufferSourceNode | null = null;
let activeWetSource: AudioBufferSourceNode | null = null;
let dryGainNode: GainNode | null = null;
let wetGainNode: GainNode | null = null;
let isPlaying = false;
let useOriginal = false;
let wetMix = 1.0;
let playStartCtxTime = 0;
let playOffsetSec = 0;
let rafId = 0;
let currentObjectUrl: string | null = null;

function setLang(next: 'ar' | 'en', persist = false): void {
  lang = next;
  document.documentElement.lang = next;
  document.documentElement.dir = next === 'ar' ? 'rtl' : 'ltr';
  langBtn.textContent = next === 'ar' ? 'EN' : 'عربي';
  const ar = next === 'ar';
  $<HTMLElement>('page-title').innerHTML = ar
    ? 'تحضير مسبق بدون تأخير (<bdi dir="ltr">0 ms</bdi>)'
    : 'Zero-Lag Pre-Render Player (<bdi dir="ltr">0 ms</bdi>)';
  $<HTMLElement>('page-subtitle').textContent = ar
    ? 'معالجة ثنائية التمرير بالمحركين محلياً بالكامل قبل التشغيل'
    : 'Local 2-pass dual-engine pre-render for zero-lag playback';
  $<HTMLElement>('mse-note-text').innerHTML = ar
    ? 'بثوث <bdi dir="ltr">blob:</bdi> مثل <bdi dir="ltr">YouTube / Twitch</bdi> تعمل بوضع المحركين المباشر من النافذة المنبثقة، بينما تدعم الملفات المحلية وروابط <bdi dir="ltr">CORS</bdi> التحضير المسبق بتأخير <bdi dir="ltr">0.0 ms</bdi>.'
    : 'MSE <bdi dir="ltr">blob:</bdi> streams (<bdi dir="ltr">YouTube / Twitch</bdi>) use live dual-engine mode from the popup, while local files & <bdi dir="ltr">CORS</bdi> videos support <bdi dir="ltr">0.0 ms</bdi> pre-render.';
  $<HTMLElement>('drop-title').innerHTML = ar
    ? 'اسحب ملف فيديو أو صوت هنا (<bdi dir="ltr">MP4 / WebM / MKV / MP3 / WAV</bdi>)'
    : 'Drop a local video or audio file here (<bdi dir="ltr">MP4 / WebM / MKV / MP3 / WAV</bdi>)';
  pickFileBtn.textContent = ar ? 'اختيار ملف محلي' : 'Choose Local File';
  $<HTMLElement>('or-label').textContent = ar ? 'أو' : 'or';
  loadUrlBtn.textContent = ar ? 'تحميل' : 'Load';
  $<HTMLElement>('model-select-label').textContent = ar ? 'المحرك العصبي:' : 'Neural Engine:';
  $<HTMLElement>('prep-wet-label').textContent = ar ? 'العزل:' : 'Mix:';
  $<HTMLElement>('lbl-music-removed').textContent = ar ? 'عزل الموسيقى' : 'Music Removed';
  $<HTMLElement>('lbl-sfx-protected').textContent = ar ? 'مؤثرات محمية' : 'SFX Protected';
  $<HTMLElement>('lbl-lag').textContent = ar ? 'التأخير الفعلي' : 'Effective Lag';
  updatePlayControlsText();
  if (persist && chrome?.storage?.local) {
    void chrome.storage.local.set({ language: next }).catch(() => {});
  }
}

function updatePlayControlsText(): void {
  const ar = lang === 'ar';
  playBtn.textContent = isPlaying ? (ar ? 'إيقاف مؤقت' : 'Pause') : (ar ? 'تشغيل' : 'Play');
  abBtn.innerHTML = useOriginal
    ? ar
      ? 'الوضع: الأصلي (<bdi dir="ltr">A</bdi>)'
      : 'Mode: Original (<bdi dir="ltr">A</bdi>)'
    : ar
      ? 'الوضع: معزول (<bdi dir="ltr">0 ms</bdi>)'
      : 'Mode: Cleaned (<bdi dir="ltr">0 ms</bdi>)';
}

function applyLiveGainMix(immediate = false): void {
  if (!audioCtx || !dryGainNode || !wetGainNode) return;
  const targetWet = useOriginal ? 0 : wetMix;
  const targetDry = 1 - targetWet;
  const now = audioCtx.currentTime;
  if (immediate) {
    dryGainNode.gain.setValueAtTime(targetDry, now);
    wetGainNode.gain.setValueAtTime(targetWet, now);
  } else {
    dryGainNode.gain.setTargetAtTime(targetDry, now, 0.012);
    wetGainNode.gain.setTargetAtTime(targetWet, now, 0.012);
  }
}

function showError(msg: string): void {
  errorBox.textContent = msg;
  errorBox.hidden = false;
}

function clearError(): void {
  errorBox.hidden = true;
  errorBox.textContent = '';
}

function setProgress(pct: number, stage: string, etaSec?: number): void {
  progressCard.hidden = false;
  const clamped = Math.max(0, Math.min(100, pct));
  progressFill.style.width = `${clamped.toFixed(1)}%`;
  progressStage.textContent = stage;
  const etaStr =
    typeof etaSec === 'number' && Number.isFinite(etaSec) && etaSec > 0
      ? ` — ${Math.ceil(etaSec)}s`
      : '';
  progressEta.innerHTML = `<bdi dir="ltr">${clamped.toFixed(0)}%${etaStr}</bdi>`;
}

function formatTime(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

async function resampleTo48k(decoded: AudioBuffer): Promise<AudioBuffer> {
  const targetLen = Math.max(1, Math.ceil(decoded.duration * TARGET_SR));
  if (decoded.sampleRate === TARGET_SR && decoded.numberOfChannels >= 2) {
    return decoded;
  }
  const offline = new OfflineAudioContext(2, targetLen, TARGET_SR);
  const src = offline.createBufferSource();
  src.buffer = decoded;
  src.connect(offline.destination);
  src.start(0);
  return await offline.startRendering();
}

function resolveSelectedModel(): ModelId {
  const val = modelSelect.value as ModelId;
  return SUPPORTED_PREPARE_MODELS.includes(val) ? val : 'dpdfnet_hr';
}

async function runNeuralPass1(
  dryL: Float32Array,
  dryR: Float32Array,
  modelId: ModelId
): Promise<{ wetL: Float32Array; wetR: Float32Array; delaySamples: number }> {
  const spec = MODEL_CATALOG[modelId];
  const hopSize = computeWorkletHopSize(modelId, TARGET_SR, 'wasm');
  const modelUrl = chrome.runtime.getURL(spec.bundledUrl!);
  const ortBaseUrl = chrome.runtime.getURL('ort/');
  const workerUrl = chrome.runtime.getURL('worker/inference-worker.js');

  const modelResp = await fetch(modelUrl);
  if (!modelResp.ok) throw new Error(`Failed to load ${spec.fileName} model`);
  const modelBytes = await modelResp.arrayBuffer();

  let meta: unknown = {};
  if (spec.bundledMetaUrl) {
    const metaResp = await fetch(chrome.runtime.getURL(spec.bundledMetaUrl));
    if (metaResp.ok) {
      meta = await metaResp.json();
    }
  }

  const worker = new Worker(workerUrl, { type: 'module' });
  const channel = new MessageChannel();

  try {
    const delaySamples = await new Promise<number>((resolve, reject) => {
      worker.onmessage = (ev: MessageEvent) => {
        if (ev.data?.type === 'READY') {
          const d = ev.data.telemetry?.effectiveAlgorithmicDelaySamples ?? spec.algorithmicDelaySamples;
          resolve(Number(d) || 0);
        } else if (ev.data?.type === 'ERROR') {
          reject(new Error(String(ev.data.error || 'Worker init failed')));
        }
      };
      worker.onerror = (e) => reject(new Error(e.message || 'Worker error'));
      worker.postMessage(
        {
          type: 'INIT',
          modelId,
          backend: 'wasm',
          disableAutoFallback: true,
          contextSampleRate: TARGET_SR,
          workletHopSize: hopSize,
          musicStrength: (strengthSelect.value as MusicStrength) || 'balanced',
          ortBaseUrl,
          modelBytes,
          meta,
          audioPort: channel.port2,
        },
        [modelBytes, channel.port2]
      );
    });

    const totalSamples = dryL.length;
    const totalHops = Math.ceil((totalSamples + delaySamples) / hopSize);
    const rawWetL = new Float32Array(totalHops * hopSize);
    const rawWetR = new Float32Array(totalHops * hopSize);

    const tStart = performance.now();
    await new Promise<void>((resolve, reject) => {
      let nextSend = 0;
      let received = 0;

      const sendOne = () => {
        if (nextSend >= totalHops) return;
        const idx = nextSend++;
        const offset = idx * hopSize;
        const hopL = new Float32Array(hopSize);
        const hopR = new Float32Array(hopSize);
        if (offset < totalSamples) {
          const copyLen = Math.min(hopSize, totalSamples - offset);
          hopL.set(dryL.subarray(offset, offset + copyLen));
          hopR.set(dryR.subarray(offset, offset + copyLen));
        }
        channel.port1.postMessage(
          { type: 'HOP', seq: idx, startSample: offset, left: hopL, right: hopR },
          [hopL.buffer, hopR.buffer]
        );
      };

      channel.port1.onmessage = (ev: MessageEvent) => {
        const msg = ev.data;
        if (!msg || msg.type !== 'HOP_OUT') return;
        const seq = Number(msg.seq);
        const outOffset = seq * hopSize;
        rawWetL.set(msg.left as Float32Array, outOffset);
        rawWetR.set(msg.right as Float32Array, outOffset);
        received += 1;

        if (received % 25 === 0 || received === totalHops) {
          const frac = received / totalHops;
          const elapsedSec = (performance.now() - tStart) / 1000;
          const eta = frac > 0.02 ? (elapsedSec / frac) * (1 - frac) : 0;
          setProgress(
            10 + frac * 75,
            lang === 'ar' ? 'التمرير 1: عزل الموسيقى بالمحرك العصبي...' : 'Pass 1: Neural separation...',
            eta
          );
        }

        if (received >= totalHops) {
          resolve();
        } else {
          sendOne();
        }
      };

      worker.onerror = (e) => reject(new Error(e.message || 'Inference error'));
      // Keep 2 hops in flight (< MAX_PENDING_HOPS=4)
      sendOne();
      sendOne();
    });

    // Align wet output to exact 0-sample lag
    const wetL = new Float32Array(totalSamples);
    const wetR = new Float32Array(totalSamples);
    const available = Math.max(0, Math.min(totalSamples, rawWetL.length - delaySamples));
    if (available > 0) {
      wetL.set(rawWetL.subarray(delaySamples, delaySamples + available));
      wetR.set(rawWetR.subarray(delaySamples, delaySamples + available));
    }
    return { wetL, wetR, delaySamples };
  } finally {
    channel.port1.close();
    worker.postMessage({ type: 'DISPOSE' });
    worker.terminate();
  }
}

function runPass2DualEngine(
  dryL: Float32Array,
  dryR: Float32Array,
  wetL: Float32Array,
  wetR: Float32Array
): {
  outL: Float32Array;
  outR: Float32Array;
  musicRemovedDb: number;
  sfxProtectedCount: number;
} {
  const n = dryL.length;
  const sfxMode = (sfxModeSelect.value as SfxProtectionMode) || 'standard';
  const musicStrength = (strengthSelect.value as MusicStrength) || 'balanced';
  const voiceClarity = Boolean(voiceClarityChk.checked);

  // Reverse pass warms up SfxArbiter + AudioSceneEngine non-causally
  const revScene = new AudioSceneEngine(TARGET_SR);
  revScene.setSfxMode(sfxMode);
  const revRestore = new Float32Array(n);
  for (let i = n - 1; i >= 0; i--) {
    revScene.stepSample(dryL[i], dryR[i], wetL[i], wetR[i]);
    revRestore[i] = revScene.getSfxRestore();
  }

  // Forward pass with 0-sample delay mixer + AutoLeveler
  const scene = new AudioSceneEngine(TARGET_SR);
  scene.setSfxMode(sfxMode);
  const leveler = new AutoLeveler(TARGET_SR);
  const mixer = new DelayCompensatedMixer(0, 1024);
  mixer.setSampleRate(TARGET_SR);
  mixer.setMusicStrength(musicStrength);
  mixer.setVoiceClarity(voiceClarity);
  mixer.setAudioScene(scene);
  mixer.setAutoLeveler(leveler);

  const outL = new Float32Array(n);
  const outR = new Float32Array(n);
  const blockDryL = new Float32Array(PASS2_HOP);
  const blockDryR = new Float32Array(PASS2_HOP);
  const blockWetL = new Float32Array(PASS2_HOP);
  const blockWetR = new Float32Array(PASS2_HOP);
  const blockOutL = new Float32Array(PASS2_HOP);
  const blockOutR = new Float32Array(PASS2_HOP);

  for (let off = 0; off < n; off += PASS2_HOP) {
    const len = Math.min(PASS2_HOP, n - off);
    if (len === PASS2_HOP) {
      mixer.processBlock(
        dryL.subarray(off, off + len),
        dryR.subarray(off, off + len),
        wetL.subarray(off, off + len),
        wetR.subarray(off, off + len),
        blockOutL,
        blockOutR
      );
    } else {
      blockDryL.fill(0);
      blockDryR.fill(0);
      blockWetL.fill(0);
      blockWetR.fill(0);
      blockDryL.set(dryL.subarray(off, off + len));
      blockDryR.set(dryR.subarray(off, off + len));
      blockWetL.set(wetL.subarray(off, off + len));
      blockWetR.set(wetR.subarray(off, off + len));
      mixer.processBlock(blockDryL, blockDryR, blockWetL, blockWetR, blockOutL, blockOutR);
    }
    for (let i = 0; i < len; i++) {
      const idx = off + i;
      const bRestore = revRestore[idx];
      outL[idx] = smoothBidirectionalBlend(blockOutL[i], dryL[idx], bRestore);
      outR[idx] = smoothBidirectionalBlend(blockOutR[i], dryR[idx], bRestore);
    }
  }

  let sumDrySq = 0;
  let sumOutSq = 0;
  for (let i = 0; i < n; i++) {
    sumDrySq += 0.5 * (dryL[i] * dryL[i] + dryR[i] * dryR[i]);
    sumOutSq += 0.5 * (outL[i] * outL[i] + outR[i] * outR[i]);
  }
  const musicRemovedDb = Math.max(0, 10 * Math.log10((sumDrySq + 1e-12) / (sumOutSq + 1e-12)));
  const telemetry = scene.getTelemetry();
  return {
    outL,
    outR,
    musicRemovedDb,
    sfxProtectedCount: telemetry.sfxProtectedCount,
  };
}

function stopSource(src: AudioBufferSourceNode | null): void {
  if (!src) return;
  try {
    src.onended = null;
    src.stop();
    src.disconnect();
  } catch {
    // ignore
  }
}

function stopPlayback(): void {
  stopSource(activeDrySource);
  stopSource(activeWetSource);
  activeDrySource = null;
  activeWetSource = null;
  if (dryGainNode) {
    try {
      dryGainNode.disconnect();
    } catch {}
    dryGainNode = null;
  }
  if (wetGainNode) {
    try {
      wetGainNode.disconnect();
    } catch {}
    wetGainNode = null;
  }
  videoEl.pause();
  isPlaying = false;
  cancelAnimationFrame(rafId);
  updatePlayControlsText();
}

function startPlaybackAt(offsetSec: number): void {
  if (!audioCtx || !dryBuffer || !cleanBuffer) return;
  stopPlayback();

  const clampedOffset = Math.max(0, Math.min(dryBuffer.duration - 0.01, offsetSec));
  const rate = Number(rateSelect.value) || 1.0;

  const drySrc = audioCtx.createBufferSource();
  drySrc.buffer = dryBuffer;
  drySrc.playbackRate.value = rate;

  const wetSrc = audioCtx.createBufferSource();
  wetSrc.buffer = cleanBuffer;
  wetSrc.playbackRate.value = rate;

  dryGainNode = audioCtx.createGain();
  wetGainNode = audioCtx.createGain();

  drySrc.connect(dryGainNode);
  dryGainNode.connect(audioCtx.destination);
  wetSrc.connect(wetGainNode);
  wetGainNode.connect(audioCtx.destination);

  applyLiveGainMix(true);

  wetSrc.onended = () => {
    if (activeWetSource === wetSrc) {
      isPlaying = false;
      playOffsetSec = 0;
      videoEl.pause();
      updatePlayControlsText();
    }
  };

  videoEl.playbackRate = rate;
  videoEl.currentTime = clampedOffset;
  void videoEl.play().catch(() => {});

  const startTime = audioCtx.currentTime + 0.01;
  playOffsetSec = clampedOffset;
  playStartCtxTime = startTime;
  drySrc.start(startTime, clampedOffset);
  wetSrc.start(startTime, clampedOffset);
  activeDrySource = drySrc;
  activeWetSource = wetSrc;
  isPlaying = true;
  updatePlayControlsText();

  const tick = () => {
    if (!isPlaying || !audioCtx || !dryBuffer) return;
    const elapsed = Math.max(0, audioCtx.currentTime - playStartCtxTime) * (Number(rateSelect.value) || 1);
    const cur = Math.min(dryBuffer.duration, playOffsetSec + elapsed);
    seekSlider.value = String((cur / dryBuffer.duration) * 100);
    timeLabel.innerHTML = `<bdi dir="ltr">${formatTime(cur)} / ${formatTime(dryBuffer.duration)}</bdi>`;
    rafId = requestAnimationFrame(tick);
  };
  rafId = requestAnimationFrame(tick);
}

async function processMediaSource(srcUrl: string, arrayBuf: ArrayBuffer): Promise<void> {
  clearError();
  stopPlayback();
  playerCard.hidden = true;
  reportCard.hidden = true;

  if (!audioCtx) {
    audioCtx = new AudioContext({ sampleRate: TARGET_SR });
  }
  if (audioCtx.state === 'suspended') {
    await audioCtx.resume();
  }

  setProgress(5, lang === 'ar' ? 'جاري فك ترميز الصوت...' : 'Decoding audio...');
  const decoded = await audioCtx.decodeAudioData(arrayBuf.slice(0));
  const buf48 = await resampleTo48k(decoded);

  const dryL = new Float32Array(buf48.getChannelData(0));
  const dryR = new Float32Array(buf48.numberOfChannels > 1 ? buf48.getChannelData(1) : buf48.getChannelData(0));
  dryBuffer = buf48;

  const modelId = resolveSelectedModel();
  const { wetL, wetR } = await runNeuralPass1(dryL, dryR, modelId);

  setProgress(90, lang === 'ar' ? 'التمرير 2: موازنة المحركين بدون تأخير...' : 'Pass 2: Bidirectional dual-engine verification...');
  const pass2 = runPass2DualEngine(dryL, dryR, wetL, wetR);

  const outBuf = audioCtx.createBuffer(2, dryL.length, TARGET_SR);
  outBuf.getChannelData(0).set(pass2.outL);
  outBuf.getChannelData(1).set(pass2.outR);
  cleanBuffer = outBuf;

  setProgress(100, lang === 'ar' ? 'جاهز للتشغيل (0.0 ms)' : 'Ready for 0.0 ms playback');
  valMusicRemoved.innerHTML = `<bdi dir="ltr">${pass2.musicRemovedDb.toFixed(1)} dB</bdi>`;
  valSfxProtected.innerHTML = `<bdi dir="ltr">${pass2.sfxProtectedCount}</bdi>`;
  valLag.innerHTML = `<bdi dir="ltr">0.0 ms</bdi>`;
  reportCard.hidden = false;

  videoEl.src = srcUrl;
  videoEl.muted = true;
  playOffsetSec = 0;
  seekSlider.value = '0';
  timeLabel.innerHTML = `<bdi dir="ltr">00:00 / ${formatTime(outBuf.duration)}</bdi>`;
  playerCard.hidden = false;
}

function encodeWav(buf: AudioBuffer): Blob {
  const numCh = 2;
  const len = buf.length;
  const dataBytes = len * numCh * 2;
  const out = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(out);
  const writeStr = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, numCh, true);
  view.setUint32(24, buf.sampleRate, true);
  view.setUint32(28, buf.sampleRate * numCh * 2, true);
  view.setUint16(32, numCh * 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataBytes, true);

  const l = buf.getChannelData(0);
  const r = buf.numberOfChannels > 1 ? buf.getChannelData(1) : l;
  let pos = 44;
  for (let i = 0; i < len; i++) {
    const sl = Math.max(-1, Math.min(1, l[i]));
    const sr = Math.max(-1, Math.min(1, r[i]));
    view.setInt16(pos, sl < 0 ? sl * 0x8000 : sl * 0x7fff, true);
    view.setInt16(pos + 2, sr < 0 ? sr * 0x8000 : sr * 0x7fff, true);
    pos += 4;
  }
  return new Blob([out], { type: 'audio/wav' });
}

async function handleFile(file: File): Promise<void> {
  try {
    if (currentObjectUrl) URL.revokeObjectURL(currentObjectUrl);
    currentObjectUrl = URL.createObjectURL(file);
    const buf = await file.arrayBuffer();
    await processMediaSource(currentObjectUrl, buf);
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  }
}

pickFileBtn.addEventListener('click', () => fileInput.click());
fileInput.addEventListener('change', () => {
  const f = fileInput.files?.[0];
  if (f) void handleFile(f);
});

dropZone.addEventListener('dragover', (e) => {
  e.preventDefault();
  dropZone.classList.add('dragover');
});
dropZone.addEventListener('dragleave', () => dropZone.classList.remove('dragover'));
dropZone.addEventListener('drop', (e) => {
  e.preventDefault();
  dropZone.classList.remove('dragover');
  const f = e.dataTransfer?.files?.[0];
  if (f) void handleFile(f);
});

const STREAMING_PAGE_HOSTS = [
  'youtube.com',
  'youtu.be',
  'twitch.tv',
  'vimeo.com',
  'tiktok.com',
  'x.com',
  'twitter.com',
  'facebook.com',
  'instagram.com',
  'kick.com',
];

function isStreamingPageUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    const isDirectMedia = /\.(mp4|webm|mkv|mp3|wav|m4a|ogg)(\?|$)/i.test(parsed.pathname);
    if (isDirectMedia) return false;
    return STREAMING_PAGE_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
  } catch {
    return false;
  }
}

function showWebpageStreamHelp(): void {
  errorBox.innerHTML = '';
  const txt = document.createElement('div');
  txt.textContent =
    lang === 'ar'
      ? 'روابط صفحات البث (مثل YouTube وTwitch) تستخدم بثاً مجزّأً (blob:) يمنع المتصفح تحميله من الرابط. استخدم المعالجة المباشرة على التبويب المفتوح أو اسحب ملف فيديو محلياً هنا:'
      : 'Streaming page URLs (YouTube, Twitch, etc.) use MSE blob: streams that cannot be fetched by URL. Start live dual-engine processing on the active tab or drop a local video file here:';
  const btn = document.createElement('button');
  btn.id = 'start-live-from-prepare-btn';
  btn.type = 'button';
  btn.textContent =
    lang === 'ar' ? 'تشغيل المعالجة الحية على التبويب المفتوح' : 'Start Live Processing on Video Tab';
  btn.style.cssText =
    'margin-top:8px;background:#e2a03f;color:#1a1308;border:none;border-radius:8px;padding:8px 12px;font-weight:700;cursor:pointer;';
  const statusEl = document.createElement('div');
  statusEl.style.cssText = 'margin-top:6px;font-size:12px;';
  btn.onclick = () => {
    void chrome.runtime
      .sendMessage({ type: 'START_CAPTURE_TAB', tabId: sourceTabId })
      .then((resp: { ok?: boolean; error?: string } | undefined) => {
        if (resp?.ok) {
          statusEl.textContent =
            lang === 'ar'
              ? 'تم تشغيل المعالجة الحية على تبويب الفيديو بنجاح.'
              : 'Live processing started on the video tab.';
        } else {
          statusEl.textContent =
            lang === 'ar'
              ? `تعذر بدء الالتقاط: ${resp?.error || 'افتح تبويب الفيديو ثم اضغط أيقونة الإضافة'}`
              : `Could not start capture: ${resp?.error || 'open the video tab and click the extension icon'}`;
        }
      })
      .catch(() => {
        statusEl.textContent =
          lang === 'ar'
            ? 'افتح تبويب الفيديو واضغط Alt+Shift+C أو أيقونة الإضافة.'
            : 'Open the video tab and press Alt+Shift+C or click the extension icon.';
      });
  };
  errorBox.appendChild(txt);
  errorBox.appendChild(btn);
  errorBox.appendChild(statusEl);
  errorBox.hidden = false;
}

async function loadFromUrl(u: string): Promise<void> {
  clearError();
  if (isStreamingPageUrl(u)) {
    showWebpageStreamHelp();
    return;
  }
  try {
    const resp = await fetch(u);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const ct = (resp.headers.get('content-type') || '').toLowerCase();
    if (ct.includes('text/html') || ct.includes('application/xhtml')) {
      showWebpageStreamHelp();
      return;
    }
    const buf = await resp.arrayBuffer();
    await processMediaSource(u, buf);
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  }
}

loadUrlBtn.addEventListener('click', () => {
  const u = urlInput.value.trim();
  if (!u) return;
  void loadFromUrl(u);
});

function togglePlayPause(): void {
  if (!audioCtx || !dryBuffer) return;
  if (isPlaying) {
    const elapsed = Math.max(0, audioCtx.currentTime - playStartCtxTime) * (Number(rateSelect.value) || 1);
    playOffsetSec = Math.min(dryBuffer.duration, playOffsetSec + elapsed);
    stopPlayback();
  } else {
    startPlaybackAt(playOffsetSec);
  }
}

function toggleAbMode(): void {
  useOriginal = !useOriginal;
  applyLiveGainMix();
  updatePlayControlsText();
}

playBtn.addEventListener('click', togglePlayPause);
abBtn.addEventListener('click', toggleAbMode);

prepWetSlider.addEventListener('input', () => {
  const pct = Math.max(0, Math.min(100, Number(prepWetSlider.value) || 0));
  wetMix = pct / 100;
  prepWetVal.innerHTML = `<bdi dir="ltr">${Math.round(pct)}%</bdi>`;
  if (useOriginal && pct > 0) {
    useOriginal = false;
    updatePlayControlsText();
  }
  applyLiveGainMix();
});

seekSlider.addEventListener('input', () => {
  if (!dryBuffer) return;
  const targetSec = (Number(seekSlider.value) / 100) * dryBuffer.duration;
  playOffsetSec = targetSec;
  if (isPlaying) {
    startPlaybackAt(targetSec);
  } else {
    videoEl.currentTime = targetSec;
    timeLabel.innerHTML = `<bdi dir="ltr">${formatTime(targetSec)} / ${formatTime(dryBuffer.duration)}</bdi>`;
  }
});

rateSelect.addEventListener('change', () => {
  if (isPlaying && audioCtx && dryBuffer) {
    const elapsed = Math.max(0, audioCtx.currentTime - playStartCtxTime) * (Number(rateSelect.value) || 1);
    startPlaybackAt(Math.min(dryBuffer.duration, playOffsetSec + elapsed));
  }
});

downloadWavBtn.addEventListener('click', () => {
  if (!cleanBuffer) return;
  const blob = encodeWav(cleanBuffer);
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'clearspeech-0ms-cleaned.wav';
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
});

window.addEventListener('keydown', (ev) => {
  const tag = (ev.target as HTMLElement | null)?.tagName;
  if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
  if (!dryBuffer || !cleanBuffer) return;
  if (ev.code === 'Space') {
    ev.preventDefault();
    togglePlayPause();
  } else if (ev.code === 'KeyB') {
    ev.preventDefault();
    toggleAbMode();
  } else if (ev.code === 'ArrowLeft' || ev.code === 'ArrowRight') {
    ev.preventDefault();
    const delta = ev.code === 'ArrowRight' ? 5 : -5;
    const cur =
      isPlaying && audioCtx
        ? playOffsetSec + Math.max(0, audioCtx.currentTime - playStartCtxTime) * (Number(rateSelect.value) || 1)
        : playOffsetSec;
    const targetSec = Math.max(0, Math.min(dryBuffer.duration - 0.05, cur + delta));
    playOffsetSec = targetSec;
    seekSlider.value = String((targetSec / dryBuffer.duration) * 100);
    if (isPlaying) {
      startPlaybackAt(targetSec);
    } else {
      videoEl.currentTime = targetSec;
      timeLabel.innerHTML = `<bdi dir="ltr">${formatTime(targetSec)} / ${formatTime(dryBuffer.duration)}</bdi>`;
    }
  }
});

langBtn.addEventListener('click', () => setLang(lang === 'ar' ? 'en' : 'ar', true));

void (async () => {
  try {
    const stored = await chrome?.storage?.local?.get(['language']);
    if (stored?.language === 'en' || stored?.language === 'ar') {
      setLang(stored.language);
    } else {
      setLang('ar');
    }
  } catch {
    setLang('ar');
  }

  const initialUrl = urlParams.get('url');
  if (initialUrl) {
    urlInput.value = initialUrl;
    void loadFromUrl(initialUrl);
  }
})();
