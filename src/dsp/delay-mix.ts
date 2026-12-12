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
 * exact unmodified `dryDelayed` samples (no limiter applied when bypassed).
 */

export class StereoDelayLine {
  private readonly capacity: number;
  private readonly bufL: Float32Array;
  private readonly bufR: Float32Array;
  private writeIdx = 0;

  constructor(maxDelaySamples = 16384) {
    this.capacity = maxDelaySamples;
    this.bufL = new Float32Array(maxDelaySamples);
    this.bufR = new Float32Array(maxDelaySamples);
  }

  reset(): void {
    this.bufL.fill(0);
    this.bufR.fill(0);
    this.writeIdx = 0;
  }

  pushAndRead(inL: number, inR: number, delaySamples: number): [number, number] {
    this.bufL[this.writeIdx] = inL;
    this.bufR[this.writeIdx] = inR;
    const clampedDelay = Math.max(0, Math.min(this.capacity - 1, Math.round(delaySamples)));
    const readIdx = (this.writeIdx - clampedDelay + this.capacity) % this.capacity;
    this.writeIdx = (this.writeIdx + 1) % this.capacity;
    return [this.bufL[readIdx], this.bufR[readIdx]];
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

export class DelayCompensatedMixer {
  private readonly dryDelay: StereoDelayLine;
  private delaySamples: number;
  private bypass = false;
  private wetMix = 1.0;
  private currentWetGain = 1.0;
  private readonly rampStep = 1 / 64; // ~1.3 ms click-free crossfade for explicit Bypass
  private readonly underrunRampStep = 1 / 480; // ~10 ms gentle crossfade on brief buffer underrun
  private cleanSpeechGuard: CleanSpeechGuard | null = null;
  private audioScene: AudioSceneEngine | null = null;
  private autoLeveler: AutoLeveler | null = null;
  private lastPeakLimiterHits = 0;

  constructor(initialDelaySamples = 0, maxDelaySamples = 16384) {
    this.dryDelay = new StereoDelayLine(maxDelaySamples);
    this.delaySamples = initialDelaySamples;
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
    this.currentWetGain = this.bypass ? 0 : this.wetMix;
    this.lastPeakLimiterHits = 0;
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
    const isUnderrun = !this.bypass && (wetL === null || wetR === null);
    const targetWet = this.bypass || isUnderrun ? 0.0 : this.wetMix;
    const step = isUnderrun ? this.underrunRampStep : this.rampStep;
    const n = inL.length;
    let blockLimiterHits = 0;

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
      }
      const g = this.currentWetGain * guardGain;
      const gEff = g * (1.0 - sfxRestore);
      let oL: number;
      let oR: number;
      if (g === 0.0 || gEff === 0.0) {
        // Exact unmodified delayed original signal (no AutoLeveler or limiter in steady-state bypass)
        oL = dL;
        oR = dR;
      } else {
        const wL = wetL ? wetL[i] : dL;
        const wR = wetR ? wetR[i] : dR;
        let rawL = dL * (1.0 - gEff) + wL * gEff;
        let rawR = dR * (1.0 - gEff) + wR * gEff;
        if (this.autoLeveler) {
          const levelGain = this.autoLeveler.stepSampleGain(rawL, rawR, gEff);
          rawL *= levelGain;
          rawR *= levelGain;
        }
        if (Math.abs(rawL) > 0.98 || Math.abs(rawR) > 0.98) {
          blockLimiterHits += 1;
        }
        oL = safetyPeakLimit(rawL);
        oR = safetyPeakLimit(rawR);
      }
      outL[i] = oL;
      outR[i] = oR;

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
