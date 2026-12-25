/**
 * Zero-allocation, causal, 16-state Audio Scene & Operational State Machine.
 *
 * Exact TypeScript counterpart of `clearspeech-dsp::audio_scene::AudioSceneEngine`:
 * - Clean speech / acapella singing without music -> smooth passthrough (100% original audio)
 *   while keeping neural monitoring active for <10 ms lookahead music wakeup.
 * - Sudden music onset -> 1-hop / sub-hop (<= 7.5 ms) fast attack to full suppression.
 * - Quiet background music (+10/+20 dB) -> QuietBedGuard locks passthrough out.
 * - Speech/voice collapse -> fast 10 ms repair toward dry.
 * - Post-music tail & prolonged silence -> relaxes state cleanly and re-arms wet.
 * - Operational overlay states: ManualBypass, ModelWarmSwitching, UnderrunRecovery,
 *   PeakLimiterActive, AutoFallbackWasm, DualMonoDedup / StereoSceneActive.
 */

import { SfxArbiter, type SfxProtectionMode } from './sfx-arbiter';

const SHELL_GAPS = [57, 23, 10, 4, 1];
const WIN_EX = 150;
const WIN_ER = 40;
const MONO_DEC_CAP = 128;
export const SCENE_HISTORY_CAP = 6;

export type ContentProfile = 'speech' | 'sfx_rich' | 'music_heavy' | 'balanced';

export type AudioSceneStateId =
  | 'warmup_sync'
  | 'silence_standby'
  | 'clean_speech_passthrough'
  | 'singing_or_chant'
  | 'speech_collapse_repair'
  | 'music_onset_fast_attack'
  | 'quiet_bed_guard'
  | 'speech_plus_music'
  | 'music_only_suppress'
  | 'post_music_tail'
  | 'sfx_veto_restore'
  | 'sfx_music_negotiating'
  | 'manual_bypass'
  | 'model_warm_switching'
  | 'underrun_recovery'
  | 'peak_limiter_active'
  | 'auto_fallback_wasm'
  | 'dual_mono_dedup'
  | 'stereo_scene_active';

export const SCENE_LABELS_AR: Record<AudioSceneStateId, string> = {
  warmup_sync: 'تحمية ومزامنة',
  silence_standby: 'صمت / انتظار',
  clean_speech_passthrough: 'كلام نظيف (تجاوز تلقائي)',
  singing_or_chant: 'غناء بشري / ترتيل (محمي)',
  speech_collapse_repair: 'ترميم نبرة الكلام',
  music_onset_fast_attack: 'بداية موسيقى مفاجئة',
  quiet_bed_guard: 'موسيقى هادئة بالخلفية',
  speech_plus_music: 'عزل نشط (كلام + موسيقى)',
  music_only_suppress: 'عزل موسيقى فقط',
  post_music_tail: 'انتهاء الموسيقى (تهدئة)',
  sfx_veto_restore: 'حماية مؤثر صوتي',
  sfx_music_negotiating: 'تفاهم المحركين (موسيقى + مؤثر)',
  manual_bypass: 'تجاوز يدوي (أصلي)',
  model_warm_switching: 'تبديل النموذج بسلاسة',
  underrun_recovery: 'تعافي من التقطع',
  peak_limiter_active: 'حماية الصوت من التشويش',
  auto_fallback_wasm: 'تحويل تلقائي إلى WASM',
  dual_mono_dedup: 'مونو موفّر',
  stereo_scene_active: 'ستيريو كامل',
};

export const SCENE_LABELS_EN: Record<AudioSceneStateId, string> = {
  warmup_sync: 'Warmup & Sync',
  silence_standby: 'Silence Standby',
  clean_speech_passthrough: 'Clean Speech (Auto-Bypass)',
  singing_or_chant: 'Human Singing / Chant (Protected)',
  speech_collapse_repair: 'Speech Collapse Repair',
  music_onset_fast_attack: 'Music Onset (Fast Attack)',
  quiet_bed_guard: 'Quiet Music Bed Guard',
  speech_plus_music: 'Active Separation (Speech + Music)',
  music_only_suppress: 'Music-Only Suppression',
  post_music_tail: 'Post-Music Cooldown',
  sfx_veto_restore: 'SFX Protected (Veto)',
  sfx_music_negotiating: 'Dual-Engine Arbitration',
  manual_bypass: 'Manual Bypass',
  model_warm_switching: 'Model Switching',
  underrun_recovery: 'Underrun Recovery',
  peak_limiter_active: 'Peak Limiter Active',
  auto_fallback_wasm: 'Auto-Fallback to WASM',
  dual_mono_dedup: 'Dual-Mono Saver',
  stereo_scene_active: 'Full Stereo',
};

export interface SceneTransition {
  from: AudioSceneStateId;
  to: AudioSceneStateId;
  elapsedMs: number;
  wetGain: number;
}

export interface SceneTelemetry {
  state: AudioSceneStateId;
  wetGain: number;
  passthrough: number;
  cleanContext: number;
  repair: number;
  activeEx: number;
  p15Ex: number;
  p25Er: number;
  p50Ratio: number;
  smartScenesEnabled: boolean;
  musicActivity: number;
  sfxRestore: number;
  speechActivity: number;
  sfxProtectedCount: number;
  sustainedSfx: boolean;
  sfxBed: number;
  musicReductionDb: number;
  contentProfile: ContentProfile;
  peakLimiterActive?: boolean;
  underrunActive?: boolean;
  history: SceneTransition[];
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function sanitizeF32(x: number): number {
  if (!Number.isFinite(x) || Math.abs(x) < 1.17549435e-38) return 0;
  return x;
}

function computePercentile(
  ring: Float32Array,
  count: number,
  pct: number,
  scratch: Float32Array
): number {
  if (count <= 0) return 0;
  for (let i = 0; i < count; i++) {
    scratch[i] = ring[i];
  }
  for (let g = 0; g < SHELL_GAPS.length; g++) {
    const gap = SHELL_GAPS[g];
    if (gap >= count) continue;
    for (let i = gap; i < count; i++) {
      const tmp = scratch[i];
      let j = i;
      while (j >= gap && scratch[j - gap] > tmp) {
        scratch[j] = scratch[j - gap];
        j -= gap;
      }
      scratch[j] = tmp;
    }
  }
  if (count === 1) return scratch[0];
  const pos = (pct / 100) * (count - 1);
  const lo = Math.floor(pos);
  const hi = Math.min(count - 1, lo + 1);
  const frac = pos - lo;
  return scratch[lo] * (1 - frac) + scratch[hi] * frac;
}

export class AudioSceneEngine {
  private readonly sampleRate: number;
  private readonly hopSamples: number;
  private readonly subHopSamples: number;
  private readonly sfxArbiter: SfxArbiter;
  private smartScenesEnabled = true;

  private readonly exRing = new Float32Array(WIN_EX);
  private readonly exScratch = new Float32Array(WIN_EX);
  private readonly erRing = new Float32Array(WIN_ER);
  private readonly erScratch = new Float32Array(WIN_ER);
  private readonly ratioRing = new Float32Array(WIN_ER);
  private readonly ratioScratch = new Float32Array(WIN_ER);
  private readonly monoDecBuf = new Float32Array(MONO_DEC_CAP);
  private decLen = 0;

  private sampleCount = 0;
  private sumXSq = 0;
  private sumRSq = 0;
  private sumWSq = 0;
  private subCount = 0;
  private subSumXSq = 0;
  private subSumRSq = 0;

  private iEx = 0;
  private fEx = 0;
  private iEr = 0;
  private fEr = 0;

  private activeEx = 0.05;
  private cleanCtx = 0.0;
  private repair = 0.0;
  private passthrough = 0.0;
  private currentGain = 1.0;

  private speechActivity = 0.0;
  private musicActivityAvg = 0.0;
  private speechActivityAvg = 0.0;
  private sfxActivityAvg = 0.0;

  private hopsSinceQuiet = 0;
  private consecMusic = 0;
  private consecStrong = 0;
  private silenceHops = 0;
  private cleanHold = 0;
  private onsetHops = 0;
  private postMusicHops = 0;
  private vocalHops = 0;
  private subStrong = 0;
  private prevPitchLag = -1;
  private wasMusic = false;
  private fastSubAttack = false;

  private lastP15Ex = 0;
  private lastP25Er = 0;
  private lastP50Ratio = 0;

  private state: AudioSceneStateId = 'warmup_sync';
  private elapsedMs = 0;
  private readonly history: Array<SceneTransition | null> = new Array(SCENE_HISTORY_CAP).fill(null);
  private historyHead = 0;
  private historyLen = 0;

  constructor(sampleRate = 48000) {
    this.sampleRate = Math.max(8000, Math.round(sampleRate));
    this.hopSamples = Math.max(128, Math.round(this.sampleRate * 0.01));
    this.subHopSamples = Math.max(32, Math.floor(this.hopSamples / 4));
    this.sfxArbiter = new SfxArbiter(this.sampleRate);
  }

  setEnabled(enabled: boolean): void {
    this.smartScenesEnabled = enabled;
    if (!enabled) {
      this.passthrough = 0.0;
      this.repair = 0.0;
      this.cleanHold = 0;
    }
  }

  setSfxMode(mode: SfxProtectionMode): void {
    this.sfxArbiter.setMode(mode);
  }

  getSfxMode(): SfxProtectionMode {
    return this.sfxArbiter.getMode();
  }

  isSustainedSfx(): boolean {
    return this.smartScenesEnabled && this.sfxArbiter.isSustainedSfx();
  }

  getSfxBed(): number {
    return this.smartScenesEnabled ? this.sfxArbiter.getSfxBed() : 0.0;
  }

  isEnabled(): boolean {
    return this.smartScenesEnabled;
  }

  reset(): void {
    this.exRing.fill(0);
    this.erRing.fill(0);
    this.ratioRing.fill(0);
    this.monoDecBuf.fill(0);
    this.decLen = 0;
    this.sampleCount = 0;
    this.sumXSq = 0;
    this.sumRSq = 0;
    this.sumWSq = 0;
    this.subCount = 0;
    this.subSumXSq = 0;
    this.subSumRSq = 0;
    this.iEx = 0;
    this.fEx = 0;
    this.iEr = 0;
    this.fEr = 0;
    this.activeEx = 0.05;
    this.cleanCtx = 0.0;
    this.repair = 0.0;
    this.passthrough = 0.0;
    this.currentGain = 1.0;
    this.speechActivity = 0.0;
    this.musicActivityAvg = 0.0;
    this.speechActivityAvg = 0.0;
    this.sfxActivityAvg = 0.0;
    this.sfxArbiter.reset();
    this.hopsSinceQuiet = 0;
    this.consecMusic = 0;
    this.consecStrong = 0;
    this.silenceHops = 0;
    this.cleanHold = 0;
    this.onsetHops = 0;
    this.postMusicHops = 0;
    this.vocalHops = 0;
    this.subStrong = 0;
    this.prevPitchLag = -1;
    this.wasMusic = false;
    this.fastSubAttack = false;
    this.lastP15Ex = 0;
    this.lastP25Er = 0;
    this.lastP50Ratio = 0;
    this.state = 'warmup_sync';
    this.elapsedMs = 0;
    this.history.fill(null);
    this.historyHead = 0;
    this.historyLen = 0;
  }

  getGate(): number {
    return this.currentGain;
  }

  getSfxRestore(): number {
    return this.smartScenesEnabled ? this.sfxArbiter.getRestore() : 0.0;
  }

  getState(): AudioSceneStateId {
    return this.state;
  }

  private getContentProfile(): ContentProfile {
    if (this.sfxActivityAvg > 0.12 || this.sfxArbiter.getSfxProtectedCount() >= 2 && this.musicActivityAvg < 0.35) {
      return 'sfx_rich';
    }
    if (this.musicActivityAvg > 0.45) {
      return 'music_heavy';
    }
    if (this.speechActivityAvg > 0.35 && this.musicActivityAvg < 0.20) {
      return 'speech';
    }
    return 'balanced';
  }

  getTelemetry(): SceneTelemetry {
    const ordered: SceneTransition[] = [];
    if (this.historyLen > 0) {
      const start = this.historyLen < SCENE_HISTORY_CAP ? 0 : this.historyHead;
      for (let i = 0; i < this.historyLen; i++) {
        const item = this.history[(start + i) % SCENE_HISTORY_CAP];
        if (item) ordered.push(item);
      }
    }
    return {
      state: this.state,
      wetGain: this.currentGain,
      passthrough: this.passthrough,
      cleanContext: this.cleanCtx,
      repair: this.repair,
      activeEx: this.activeEx,
      p15Ex: this.lastP15Ex,
      p25Er: this.lastP25Er,
      p50Ratio: this.lastP50Ratio,
      smartScenesEnabled: this.smartScenesEnabled,
      musicActivity: this.sfxArbiter.getMusicActivity(),
      sfxRestore: this.getSfxRestore(),
      speechActivity: this.speechActivity,
      sfxProtectedCount: this.sfxArbiter.getSfxProtectedCount(),
      sustainedSfx: this.isSustainedSfx(),
      sfxBed: this.getSfxBed(),
      musicReductionDb: 0,
      contentProfile: this.getContentProfile(),
      history: ordered,
    };
  }

  private recordTransition(next: AudioSceneStateId): void {
    if (next === this.state) return;
    this.history[this.historyHead] = {
      from: this.state,
      to: next,
      elapsedMs: this.elapsedMs,
      wetGain: this.currentGain,
    };
    this.historyHead = (this.historyHead + 1) % SCENE_HISTORY_CAP;
    if (this.historyLen < SCENE_HISTORY_CAP) {
      this.historyLen += 1;
    }
    this.state = next;
  }

  stepSample(dL: number, dR: number, wL: number, wR: number): number {
    const dl = sanitizeF32(dL);
    const dr = sanitizeF32(dR);
    const wl = sanitizeF32(wL);
    const wr = sanitizeF32(wR);

    const xSq = 0.5 * (dl * dl + dr * dr);
    const wSq = 0.5 * (wl * wl + wr * wr);
    const rl = dl - wl;
    const rr = dr - wr;
    const rSq = 0.5 * (rl * rl + rr * rr);

    this.sumXSq += xSq;
    this.sumRSq += rSq;
    this.sumWSq += wSq;
    this.subSumXSq += xSq;
    this.subSumRSq += rSq;

    this.sfxArbiter.stepSample(dl, dr, wl, wr);
    const verdictNow = this.sfxArbiter.getVerdict();
    const isSfxVeto =
      this.smartScenesEnabled &&
      (verdictNow === 'sfx_veto_restore' || verdictNow === 'sfx_music_negotiating');

    if (this.sampleCount % 4 === 0 && this.decLen < MONO_DEC_CAP) {
      this.monoDecBuf[this.decLen] = Math.fround(0.5 * (dl + dr));
      this.decLen += 1;
    }

    this.subCount += 1;
    if (this.subCount >= this.subHopSamples) {
      const nSub = this.subCount;
      const sEx = Math.sqrt(this.subSumXSq / nSub + 1e-12);
      const sEr = Math.sqrt(this.subSumRSq / nSub + 1e-12);
      this.subSumXSq = 0;
      this.subSumRSq = 0;
      this.subCount = 0;

      if (this.smartScenesEnabled && this.passthrough > 0.05 && !isSfxVeto) {
        const sRf = sEr / (sEx + 1e-5);
        const sRr = sEr / (this.activeEx + 1e-5);
        if (sEx > 0.008 && sRf > 0.85 && sRr > 0.30) {
          this.subStrong += 1;
          if (this.subStrong >= 3) {
            this.fastSubAttack = true;
            this.passthrough = 0.0;
            this.cleanHold = 0;
            this.cleanCtx = 0.0;
            this.repair = 0.0;
          }
        } else {
          this.subStrong = 0;
        }
      } else {
        this.subStrong = 0;
      }
    }

    const targetGain = this.smartScenesEnabled
      ? clamp01((1.0 - this.repair) * (1.0 - this.passthrough))
      : 1.0;
    if (targetGain > this.currentGain) {
      this.currentGain = Math.min(targetGain, this.currentGain + 1.0 / 64.0);
    } else if (targetGain < this.currentGain) {
      this.currentGain = Math.max(targetGain, this.currentGain - 1.0 / 240.0);
    }

    this.sampleCount += 1;
    if (this.sampleCount >= this.hopSamples) {
      this.updateHop();
    }
    return this.currentGain;
  }

  private detectPitchPeriodicity(len: number): [number, number] {
    if (len < 96) return [0, -1];
    let bestAc = 0;
    let bestLag = -1;
    for (let lag = 24; lag < 96 && lag + 16 < len; lag += 3) {
      const valid = len - lag;
      let num = 0;
      let e1 = 0;
      let e2 = 0;
      for (let i = 0; i < valid; i++) {
        const a = this.monoDecBuf[i + lag];
        const b = this.monoDecBuf[i];
        num += a * b;
        e1 += a * a;
        e2 += b * b;
      }
      const den = Math.sqrt(e1 * e2) + 1e-12;
      const ac = num / den;
      if (ac > bestAc) {
        bestAc = ac;
        bestLag = lag;
      }
    }
    return [bestAc, bestLag];
  }

  private updateHop(): void {
    const n = Math.max(1, this.sampleCount);
    const ex = Math.sqrt(this.sumXSq / n + 1e-12);
    const er = Math.sqrt(this.sumRSq / n + 1e-12);
    const ew = Math.sqrt(this.sumWSq / n + 1e-12);
    this.elapsedMs += Math.floor((n * 1000) / this.sampleRate);
    this.sumXSq = 0;
    this.sumRSq = 0;
    this.sumWSq = 0;
    this.sampleCount = 0;
    const decLen = this.decLen;
    this.decLen = 0;

    const verdict = this.sfxArbiter.getVerdict();
    const sfxVeto = this.smartScenesEnabled && verdict === 'sfx_veto_restore';
    const sfxNegotiating = this.smartScenesEnabled && verdict === 'sfx_music_negotiating';
    const musicBed = this.sfxArbiter.getMusicActivity();
    const sfxRestore = this.getSfxRestore();

    const instSpeech = clamp01((ew - 0.005) / 0.08);
    this.speechActivity = 0.85 * this.speechActivity + 0.15 * instSpeech;
    this.speechActivityAvg = 0.9983 * this.speechActivityAvg + 0.0017 * this.speechActivity;
    this.musicActivityAvg = 0.9983 * this.musicActivityAvg + 0.0017 * musicBed;
    this.sfxActivityAvg = 0.9983 * this.sfxActivityAvg + 0.0017 * sfxRestore;

    if (ex <= 1e-4) {
      this.silenceHops = Math.min(1000, this.silenceHops + 1);
      this.repair = Math.max(0.0, this.repair - 1.0 / 6.0);
      this.vocalHops = Math.max(0, this.vocalHops - 3);
      if (this.silenceHops >= 30) {
        this.passthrough = Math.max(0.0, this.passthrough - 0.15);
        this.cleanHold = 0;
      }
      let nextState: AudioSceneStateId;
      if (this.fEx === 0) {
        nextState = 'warmup_sync';
      } else if (this.wasMusic && this.silenceHops < 35) {
        nextState = 'post_music_tail';
      } else {
        if (this.silenceHops >= 35) this.wasMusic = false;
        nextState = 'silence_standby';
      }
      this.recordTransition(nextState);
      this.fastSubAttack = false;
      return;
    }

    this.silenceHops = 0;
    const a = ex > this.activeEx ? 0.10 : 0.008;
    this.activeEx = (1 - a) * this.activeEx + a * ex;

    const rx = ex / (this.activeEx + 1e-5);
    const rr = er / (this.activeEx + 1e-5);
    const rf = er / (ex + 1e-5);

    this.exRing[this.iEx] = rx;
    this.iEx = (this.iEx + 1) % WIN_EX;
    if (this.fEx < WIN_EX) this.fEx += 1;

    this.erRing[this.iEr] = rr;
    this.ratioRing[this.iEr] = rf;
    this.iEr = (this.iEr + 1) % WIN_ER;
    if (this.fEr < WIN_ER) this.fEr += 1;

    if (rx < 0.085) {
      this.hopsSinceQuiet = 0;
      this.consecMusic = 0;
      this.consecStrong = 0;
    } else {
      this.hopsSinceQuiet += 1;
      if (!sfxVeto) {
        if ((rf > 0.60 && rr > 0.12) || (rf > 0.35 && rr > 0.18)) {
          this.consecMusic = Math.min(30, this.consecMusic + 1);
        } else {
          this.consecMusic = Math.max(0, this.consecMusic - 3);
        }
        if (rf > 0.78 && rr > 0.25) {
          this.consecStrong = Math.min(20, this.consecStrong + 1);
        } else {
          this.consecStrong = Math.max(0, this.consecStrong - 3);
        }
      }
    }

    const p15Ex = computePercentile(this.exRing, this.fEx, 15, this.exScratch);
    const p25Er = computePercentile(this.erRing, this.fEr, 25, this.erScratch);
    const p50Ratio = computePercentile(this.ratioRing, this.fEr, 50, this.ratioScratch);
    this.lastP15Ex = p15Ex;
    this.lastP25Er = p25Er;
    this.lastP50Ratio = p50Ratio;

    const strongOnset = this.hopsSinceQuiet >= 12 && this.consecStrong >= 10;
    const contMusic =
      strongOnset || (this.hopsSinceQuiet >= 20 && this.consecMusic >= 16 && p25Er > 0.08);
    const steadyBed = p15Ex >= 0.095 && (p25Er > 0.10 || p50Ratio > 0.42);
    const quietBed = this.fEx >= 40 && p15Ex >= 0.095 && p25Er >= 0.044 && p50Ratio >= 0.22;
    const noBed = p15Ex < 0.075 || (p25Er < 0.07 && p50Ratio < 0.35);

    if (!sfxVeto) {
      if (ex > 0.005 && rf > 0.75 && rr > 0.22) {
        this.onsetHops = Math.min(20, this.onsetHops + 1);
      } else {
        this.onsetHops = Math.max(0, this.onsetHops - 2);
      }
    }

    const isClean = !contMusic && !steadyBed && noBed;
    if (this.fastSubAttack || this.onsetHops >= 3) {
      this.cleanCtx = 0.0;
    } else if (isClean && this.onsetHops === 0) {
      this.cleanCtx = Math.min(1.0, this.cleanCtx + 0.10);
    } else if (!isClean && !sfxVeto) {
      this.cleanCtx = Math.max(0.0, this.cleanCtx - 0.10);
    }

    if (isClean && !quietBed && rx > 0.22 && rf < 0.50 && decLen >= 96) {
      const [bestAc, bestLag] = this.detectPitchPeriodicity(decLen);
      if (
        bestAc > 0.84 &&
        this.prevPitchLag > 0 &&
        Math.abs(bestLag - this.prevPitchLag) <= 5
      ) {
        this.vocalHops = Math.min(60, this.vocalHops + 1);
      } else {
        this.vocalHops = Math.max(0, this.vocalHops - 3);
      }
      this.prevPitchLag = bestAc > 0.72 ? bestLag : -1;
    } else {
      this.vocalHops = Math.max(0, this.vocalHops - 3);
      this.prevPitchLag = -1;
    }

    const instantMusic =
      !sfxVeto &&
      (this.fastSubAttack || this.onsetHops >= 6 || contMusic || steadyBed || quietBed);
    const wasPass = this.passthrough > 0.25 || this.fastSubAttack;

    if (this.smartScenesEnabled) {
      if (instantMusic) {
        this.cleanHold = 0;
        this.passthrough = 0.0;
        if (this.onsetHops >= 6) {
          this.cleanCtx = 0.0;
          this.repair = 0.0;
        }
      } else if (this.passthrough > 0.05 && isClean && p25Er < 0.044 && p50Ratio < 0.22 && musicBed < 0.25) {
        this.passthrough = Math.min(1.0, this.passthrough + 0.08);
      } else if (
        isClean &&
        !quietBed &&
        musicBed < 0.25 &&
        this.cleanCtx >= 0.85 &&
        this.fEx >= 45 &&
        p25Er < 0.044 &&
        p50Ratio < 0.22
      ) {
        this.cleanHold = Math.min(200, this.cleanHold + 1);
        if (this.cleanHold >= 18) {
          this.passthrough = Math.min(1.0, this.passthrough + 0.08);
        }
      } else if (!sfxVeto) {
        this.cleanHold = Math.max(0, this.cleanHold - 2);
        this.passthrough = Math.max(0.0, this.passthrough - 0.10);
      }

      const isCollapse = !sfxVeto && rx > 0.10 && rf > 0.50 && this.onsetHops < 6;
      const targetRepair = isCollapse ? this.cleanCtx : 0.0;
      if (targetRepair > this.repair) {
        this.repair = targetRepair;
      } else {
        this.repair = Math.max(targetRepair, this.repair - 1.0 / 6.0);
      }
    } else {
      this.passthrough = 0.0;
      this.repair = 0.0;
      this.cleanHold = 0;
    }

    const hasActiveSpeech = ew > 0.018 && ew > 0.14 * er;
    let nextState: AudioSceneStateId;
    if (sfxVeto) {
      nextState = 'sfx_veto_restore';
    } else if (sfxNegotiating) {
      this.wasMusic = true;
      this.postMusicHops = 0;
      nextState = 'sfx_music_negotiating';
    } else if (instantMusic && wasPass) {
      this.wasMusic = true;
      this.postMusicHops = 0;
      nextState = 'music_onset_fast_attack';
    } else if (!hasActiveSpeech && (contMusic || (ex > 0.005 && rf > 0.75 && rr > 0.25 && !isClean))) {
      this.wasMusic = true;
      this.postMusicHops = 0;
      nextState = 'music_only_suppress';
    } else if (quietBed && !steadyBed) {
      this.wasMusic = true;
      this.postMusicHops = 0;
      nextState = 'quiet_bed_guard';
    } else if (steadyBed || !isClean) {
      this.wasMusic = true;
      this.postMusicHops = 0;
      nextState = 'speech_plus_music';
    } else if (this.wasMusic && this.postMusicHops < 30) {
      this.postMusicHops += 1;
      if (this.postMusicHops >= 30) this.wasMusic = false;
      nextState = 'post_music_tail';
    } else if (this.vocalHops >= 30) {
      nextState = 'singing_or_chant';
    } else if (this.passthrough >= 0.50) {
      nextState = 'clean_speech_passthrough';
    } else if (this.repair > 0.15) {
      nextState = 'speech_collapse_repair';
    } else if (isClean && this.cleanCtx >= 0.80) {
      nextState = 'clean_speech_passthrough';
    } else {
      nextState = 'speech_plus_music';
    }

    this.recordTransition(nextState);
    this.fastSubAttack = false;
  }
}
