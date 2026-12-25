import type { MusicStrength } from './audio-options';
import { AudioSceneEngine } from './audio-scene';
import { AutoLeveler } from './auto-leveler';
import { CleanSpeechGuard } from './clean-speech-guard';

/**
 * Delay-compensated stereo Dry/Wet mixer with Instant Bypass.
 *
 * CRITICAL DESIGN INVARIANT:
 * Instant Bypass preserves the exact delay-compensation line (`dryDelaySamples`)
 * so toggling Bypass ON/OFF never jumps the playback timeline or causes phase
 * glitches. After a 64-sample (~1.3 ms) anti-click crossfade, Bypass outputs
 * exact unmodified `dryDelayed` samples (no limiter, ducking, HPF, or EQ applied).
 */

function sanitizeF32(x: number): number {
  if (!Number.isFinite(x) || Math.abs(x) < 1.17549435e-38) return 0;
  return x;
}

class StereoBiquad {
  b0 = 1;
  b1 = 0;
  b2 = 0;
  a1 = 0;
  a2 = 0;
  z1L = 0;
  z2L = 0;
  z1R = 0;
  z2R = 0;

  reset(): void {
    this.z1L = 0;
    this.z2L = 0;
    this.z1R = 0;
    this.z2R = 0;
  }

  configureHighpass(sampleRate: number, fc: number, q = Math.SQRT1_2): void {
    const sr = Math.max(8000, sampleRate);
    const w0 = (2 * Math.PI * Math.min(fc, sr * 0.45)) / sr;
    const cosW0 = Math.cos(w0);
    const alpha = Math.sin(w0) / (2 * q);
    const a0 = 1 + alpha;
    this.b0 = (1 + cosW0) * 0.5 / a0;
    this.b1 = -(1 + cosW0) / a0;
    this.b2 = (1 + cosW0) * 0.5 / a0;
    this.a1 = (-2 * cosW0) / a0;
    this.a2 = (1 - alpha) / a0;
  }

  configurePeakingEq(sampleRate: number, fc: number, q: number, gainDb: number): void {
    const sr = Math.max(8000, sampleRate);
    const a = Math.pow(10, gainDb / 40);
    const w0 = (2 * Math.PI * Math.min(fc, sr * 0.45)) / sr;
    const cosW0 = Math.cos(w0);
    const alpha = Math.sin(w0) / (2 * q);
    const a0 = 1 + alpha / a;
    this.b0 = (1 + alpha * a) / a0;
    this.b1 = (-2 * cosW0) / a0;
    this.b2 = (1 - alpha * a) / a0;
    this.a1 = (-2 * cosW0) / a0;
    this.a2 = (1 - alpha / a) / a0;
  }

  stepL(x: number): number {
    const y = this.b0 * x + this.z1L;
    this.z1L = sanitizeF32(this.b1 * x - this.a1 * y + this.z2L);
    this.z2L = sanitizeF32(this.b2 * x - this.a2 * y);
    return sanitizeF32(y);
  }

  stepR(x: number): number {
    const y = this.b0 * x + this.z1R;
    this.z1R = sanitizeF32(this.b1 * x - this.a1 * y + this.z2R);
    this.z2R = sanitizeF32(this.b2 * x - this.a2 * y);
    return sanitizeF32(y);
  }
}

export class StereoDelayLine {
  private readonly capacity: number;
  private readonly bufL: Float32Array;
  private readonly bufR: Float32Array;
  private readonly xfadeLen = 64;
  private writeIdx = 0;
  private activeDelay = -1;
  private prevDelay = 0;
  private xfadePos = 64;

  constructor(maxDelaySamples = 16384) {
    this.capacity = maxDelaySamples;
    this.bufL = new Float32Array(maxDelaySamples);
    this.bufR = new Float32Array(maxDelaySamples);
  }

  reset(): void {
    this.bufL.fill(0);
    this.bufR.fill(0);
    this.writeIdx = 0;
    this.activeDelay = -1;
    this.prevDelay = 0;
    this.xfadePos = this.xfadeLen;
  }

  pushAndRead(inL: number, inR: number, delaySamples: number): [number, number] {
    this.bufL[this.writeIdx] = inL;
    this.bufR[this.writeIdx] = inR;
    const clampedDelay = Math.max(0, Math.min(this.capacity - 1, Math.round(delaySamples)));

    if (this.activeDelay < 0) {
      this.activeDelay = clampedDelay;
      this.prevDelay = clampedDelay;
      this.xfadePos = this.xfadeLen;
    } else if (clampedDelay !== this.activeDelay) {
      this.prevDelay = this.activeDelay;
      this.activeDelay = clampedDelay;
      this.xfadePos = 0;
    }

    const readIdx = (this.writeIdx - this.activeDelay + this.capacity) % this.capacity;
    let outL = this.bufL[readIdx];
    let outR = this.bufR[readIdx];

    if (this.xfadePos < this.xfadeLen) {
      const prevIdx = (this.writeIdx - this.prevDelay + this.capacity) % this.capacity;
      const a = (this.xfadePos + 1) / this.xfadeLen;
      outL = this.bufL[prevIdx] * (1.0 - a) + outL * a;
      outR = this.bufR[prevIdx] * (1.0 - a) + outR * a;
      this.xfadePos += 1;
    }

    this.writeIdx = (this.writeIdx + 1) % this.capacity;
    return [outL, outR];
  }
}

export function safetyPeakLimit(x: number): number {
  const threshold = 0.98;
  const ax = Math.abs(x);
  if (ax <= threshold) return x;
  const excess = ax - threshold;
  const compressed = threshold + (0.02 * excess) / (0.02 + excess);
  return x < 0 ? -compressed : compressed;
}

export interface BlockAudioMetrics {
  sumInSq: number;
  sumOutSq: number;
  sumDiffSq: number;
  sampleCount: number;
  peakLimiterHits?: number;
}

function duckFloorForStrength(strength: MusicStrength): number {
  switch (strength) {
    case 'off':
      return 1.0;
    case 'gentle':
      return 0.78;
    case 'balanced':
      return 0.55;
    case 'ultra':
      return 0.32;
  }
}

export class DelayCompensatedMixer {
  private readonly dryDelay: StereoDelayLine;
  private delaySamples: number;
  private sampleRate = 48000;
  private hopSamples = 480;
  private bypass = false;
  private underrunFade = false;
  private wetMix = 1.0;
  private currentWetGain = 1.0;
  private readonly rampStep = 1 / 64; // ~1.3 ms click-free crossfade for explicit Bypass
  private readonly underrunRampStep = 1 / 128; // ~2.67 ms smooth crossfade on buffer underrun / pre-fade
  private cleanSpeechGuard: CleanSpeechGuard | null = null;
  private audioScene: AudioSceneEngine | null = null;
  private autoLeveler: AutoLeveler | null = null;
  private lastPeakLimiterHits = 0;
  private lastWetL = 0;
  private lastWetR = 0;

  private musicStrength: MusicStrength = 'off';
  private voiceClarity = false;
  private readonly subBassHpf = new StereoBiquad();
  private readonly clarityEq = new StereoBiquad();

  private duckSumDSq = 0;
  private duckSumRSq = 0;
  private duckSumWSq = 0;
  private duckSfxSum = 0;
  private duckCount = 0;
  private duckHoldHops = 0;
  private duckTarget = 1.0;
  private duckGain = 1.0;
  private clarityMix = 0.0;

  private redDrySq = 0;
  private redOutSq = 0;
  private redGEffSum = 0;
  private redCount = 0;
  private redDryEma = 0;
  private redOutEma = 0;
  private musicReductionDb = 0;

  constructor(initialDelaySamples = 0, maxDelaySamples = 16384, sampleRate = 48000) {
    this.dryDelay = new StereoDelayLine(maxDelaySamples);
    this.delaySamples = initialDelaySamples;
    this.setSampleRate(sampleRate);
  }

  setSampleRate(sr: number): void {
    this.sampleRate = Math.max(8000, Math.round(sr));
    this.hopSamples = Math.max(128, Math.round(this.sampleRate * 0.01));
    this.subBassHpf.configureHighpass(this.sampleRate, 75, Math.SQRT1_2);
    this.clarityEq.configurePeakingEq(this.sampleRate, 2800, 0.9, 2.0);
  }

  setMusicStrength(strength: MusicStrength): void {
    this.musicStrength = strength;
    if (strength === 'off') {
      this.duckHoldHops = 0;
      this.duckTarget = 1.0;
    }
  }

  getMusicStrength(): MusicStrength {
    return this.musicStrength;
  }

  setVoiceClarity(enabled: boolean): void {
    this.voiceClarity = enabled;
  }

  getVoiceClarity(): boolean {
    return this.voiceClarity;
  }

  getMusicReductionDb(): number {
    return this.musicReductionDb;
  }

  setCleanSpeechGuard(guard: CleanSpeechGuard | null): void {
    this.cleanSpeechGuard = guard;
  }

  setAudioScene(scene: AudioSceneEngine | null): void {
    this.audioScene = scene;
  }

  setAutoLeveler(leveler: AutoLeveler | null): void {
    this.autoLeveler = leveler;
  }

  getLastPeakLimiterHits(): number {
    return this.lastPeakLimiterHits;
  }

  setDelaySamples(samples: number): void {
    this.delaySamples = Math.max(0, Math.round(samples));
  }

  getDelaySamples(): number {
    return this.delaySamples;
  }

  getMeasuredLatencyMs(sampleRate: number): number {
    return (this.delaySamples / sampleRate) * 1000;
  }

  setBypass(enabled: boolean): void {
    this.bypass = enabled;
  }

  setUnderrunFade(active: boolean): void {
    this.underrunFade = active;
  }

  isBypassed(): boolean {
    return this.bypass;
  }

  setWetMix(wet: number): void {
    this.wetMix = Math.max(0, Math.min(1, wet));
  }

  getWetMix(): number {
    return this.wetMix;
  }

  reset(): void {
    this.dryDelay.reset();
    this.currentWetGain = this.bypass || this.underrunFade ? 0 : this.wetMix;
    this.lastPeakLimiterHits = 0;
    this.lastWetL = 0;
    this.lastWetR = 0;
    this.subBassHpf.reset();
    this.clarityEq.reset();
    this.duckSumDSq = 0;
    this.duckSumRSq = 0;
    this.duckSumWSq = 0;
    this.duckSfxSum = 0;
    this.duckCount = 0;
    this.duckHoldHops = 0;
    this.duckTarget = 1.0;
    this.duckGain = 1.0;
    this.clarityMix = 0.0;
    this.redDrySq = 0;
    this.redOutSq = 0;
    this.redGEffSum = 0;
    this.redCount = 0;
    this.redDryEma = 0;
    this.redOutEma = 0;
    this.musicReductionDb = 0;
    this.cleanSpeechGuard?.reset();
    this.audioScene?.reset();
    this.autoLeveler?.reset();
  }

  /**
   * Process a stereo block. `wetL`/`wetR` may be null if an underrun occurred
   * (in which case we smoothly fall back to `dryDelayed`).
   */
  processBlock(
    inL: Float32Array,
    inR: Float32Array,
    wetL: Float32Array | null,
    wetR: Float32Array | null,
    outL: Float32Array,
    outR: Float32Array,
    metrics?: BlockAudioMetrics
  ): void {
    const isHardUnderrun = !this.bypass && (wetL === null || wetR === null);
    const isUnderrun = isHardUnderrun || (!this.bypass && this.underrunFade);
    const targetWet = this.bypass || isUnderrun ? 0.0 : this.wetMix;
    const step = isUnderrun ? this.underrunRampStep : this.rampStep;
    const n = inL.length;
    let blockLimiterHits = 0;
    const duckFloor = duckFloorForStrength(this.musicStrength);

    for (let i = 0; i < n; i++) {
      const [dL, dR] = this.dryDelay.pushAndRead(inL[i], inR[i], this.delaySamples);

      if (this.currentWetGain < targetWet) {
        this.currentWetGain = Math.min(targetWet, this.currentWetGain + step);
      } else if (this.currentWetGain > targetWet) {
        this.currentWetGain = Math.max(targetWet, this.currentWetGain - step);
      }

      let guardGain = 1.0;
      let sfxRestore = 0.0;
      if (wetL && wetR) {
        if (this.audioScene) {
          guardGain = this.audioScene.stepSample(dL, dR, wetL[i], wetR[i]);
          sfxRestore = this.audioScene.getSfxRestore();
        } else if (this.cleanSpeechGuard) {
          guardGain = this.cleanSpeechGuard.stepSample(dL, dR, wetL[i], wetR[i]);
        }
        this.lastWetL = wetL[i];
        this.lastWetR = wetR[i];
      }
      const g = this.currentWetGain * guardGain;
      const gEff = g * (1.0 - sfxRestore);

      // Stage A: Speech-safe music-only residual ducking (10 ms HPF-weighted detector + 2-hop hold + smooth per-sample slew)
      const wRawL = wetL ? wetL[i] : this.lastWetL;
      const wRawR = wetR ? wetR[i] : this.lastWetR;
      let hpfL = wRawL;
      let hpfR = wRawR;
      if (this.musicStrength !== 'off' && duckFloor < 1.0 && !this.bypass) {
        hpfL = this.subBassHpf.stepL(wRawL);
        hpfR = this.subBassHpf.stepR(wRawR);
      }
      const dMono = 0.5 * (dL + dR);
      const wMono = 0.5 * (wRawL + wRawR);
      const wHpMono = 0.5 * (hpfL + hpfR);
      const rMono = dMono - wMono;
      this.duckSumDSq += dMono * dMono;
      this.duckSumRSq += rMono * rMono;
      this.duckSumWSq += wHpMono * wHpMono;
      this.duckSfxSum += sfxRestore;
      this.duckCount += 1;
      if (this.duckCount >= this.hopSamples) {
        const cnt = this.duckCount;
        const ex = Math.sqrt(this.duckSumDSq / cnt + 1e-12);
        const er = Math.sqrt(this.duckSumRSq / cnt + 1e-12);
        const ewHp = Math.sqrt(this.duckSumWSq / cnt + 1e-12);
        const avgSfx = this.duckSfxSum / cnt;
        const rf = er / (ex + 1e-5);
        const wantDuck =
          duckFloor < 1.0 &&
          avgSfx < 0.05 &&
          er > 0.006 &&
          rf > 0.84 &&
          ewHp < 0.14 * er &&
          ewHp < 0.028;
        if (wantDuck) {
          this.duckHoldHops = Math.min(10, this.duckHoldHops + 1);
          this.duckTarget = this.duckHoldHops >= 2 ? duckFloor : 1.0;
        } else {
          this.duckHoldHops = 0;
          this.duckTarget = 1.0;
        }
        this.duckSumDSq = 0;
        this.duckSumRSq = 0;
        this.duckSumWSq = 0;
        this.duckSfxSum = 0;
        this.duckCount = 0;
      }
      const duckEffTarget = this.bypass || sfxRestore >= 0.05 ? 1.0 : this.duckTarget;
      if (duckEffTarget > this.duckGain) {
        this.duckGain = Math.min(duckEffTarget, this.duckGain + 1.0 / 240.0);
      } else if (duckEffTarget < this.duckGain) {
        this.duckGain = Math.max(duckEffTarget, this.duckGain - 1.0 / 1440.0);
      }

      // Stage C slew target for Voice Clarity EQ
      const clarityTarget = this.voiceClarity && !this.bypass ? gEff * (1.0 - sfxRestore) : 0.0;
      if (clarityTarget > this.clarityMix) {
        this.clarityMix = Math.min(clarityTarget, this.clarityMix + 1.0 / 480.0);
      } else if (clarityTarget < this.clarityMix) {
        this.clarityMix = Math.max(clarityTarget, this.clarityMix - 1.0 / 480.0);
      }

      let oL: number;
      let oR: number;
      if (g === 0.0 || gEff === 0.0) {
        // Exact unmodified delayed original signal (no AutoLeveler, HPF, EQ, or limiter in steady-state bypass)
        this.autoLeveler?.stepSampleGain(dL, dR, 0.0, false);
        oL = dL;
        oR = dR;
      } else {
        let wL = wRawL * this.duckGain;
        let wR = wRawR * this.duckGain;

        // Stage B: 75 Hz sub-bass music rumble HPF (engages strictly during music ducking, never on active speech/SFX)
        if (this.musicStrength !== 'off' && duckFloor < 1.0) {
          const duckFrac = Math.max(0.0, Math.min(1.0, (1.0 - this.duckGain) / (1.0 - duckFloor)));
          const hpfMix = gEff * (1.0 - sfxRestore) * duckFrac;
          wL = (wRawL * (1.0 - hpfMix) + hpfL * hpfMix) * this.duckGain;
          wR = (wRawR * (1.0 - hpfMix) + hpfR * hpfMix) * this.duckGain;
        }

        let rawL = dL * (1.0 - gEff) + wL * gEff;
        let rawR = dR * (1.0 - gEff) + wR * gEff;
        if (this.autoLeveler) {
          const sceneState = this.audioScene?.getState();
          const allowTrack =
            sceneState !== 'music_only_suppress' &&
            sceneState !== 'post_music_tail' &&
            sceneState !== 'silence_standby' &&
            sceneState !== 'warmup_sync';
          const levelGain = this.autoLeveler.stepSampleGain(rawL, rawR, gEff, allowTrack);
          rawL *= levelGain;
          rawR *= levelGain;
        }

        // Stage C: Optional Voice Clarity Presence Boost (+2 dB @ 2.8 kHz)
        if (this.clarityMix > 1e-4) {
          const clL = this.clarityEq.stepL(rawL);
          const clR = this.clarityEq.stepR(rawR);
          rawL = rawL * (1.0 - this.clarityMix) + clL * this.clarityMix;
          rawR = rawR * (1.0 - this.clarityMix) + clR * this.clarityMix;
        }

        if (Math.abs(rawL) > 0.98 || Math.abs(rawR) > 0.98) {
          blockLimiterHits += 1;
        }
        oL = safetyPeakLimit(rawL);
        oR = safetyPeakLimit(rawR);
      }
      outL[i] = oL;
      outR[i] = oR;

      // Live musicReductionDb measurement
      this.redDrySq += 0.5 * (dL * dL + dR * dR);
      this.redOutSq += 0.5 * (oL * oL + oR * oR);
      this.redGEffSum += gEff;
      this.redCount += 1;
      if (this.redCount >= this.hopSamples) {
        const cnt = this.redCount;
        const meanDry = this.redDrySq / cnt;
        const meanOut = this.redOutSq / cnt;
        const meanG = this.redGEffSum / cnt;
        this.redDryEma = 0.82 * this.redDryEma + 0.18 * meanDry;
        this.redOutEma = 0.82 * this.redOutEma + 0.18 * meanOut;
        if (this.bypass || meanG < 0.05 || Math.sqrt(meanDry) < 0.003) {
          this.musicReductionDb = Math.max(0.0, this.musicReductionDb * 0.75);
        } else {
          const instDb = Math.max(
            0.0,
            Math.min(45.0, 10.0 * Math.log10((this.redDryEma + 1e-12) / (this.redOutEma + 1e-12)))
          );
          this.musicReductionDb = 0.75 * this.musicReductionDb + 0.25 * instDb;
        }
        this.redDrySq = 0;
        this.redOutSq = 0;
        this.redGEffSum = 0;
        this.redCount = 0;
      }

      if (metrics) {
        metrics.sumInSq += 0.5 * (inL[i] * inL[i] + inR[i] * inR[i]);
        metrics.sumOutSq += 0.5 * (oL * oL + oR * oR);
        const diffL = oL - dL;
        const diffR = oR - dR;
        metrics.sumDiffSq += 0.5 * (diffL * diffL + diffR * diffR);
        metrics.sampleCount += 1;
      }
    }
    this.lastPeakLimiterHits = blockLimiterHits;
    if (metrics) {
      metrics.peakLimiterHits = (metrics.peakLimiterHits ?? 0) + blockLimiterHits;
    }
  }
}
