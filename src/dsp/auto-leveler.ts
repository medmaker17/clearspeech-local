/**
 * Zero-allocation post-mix RMS Auto-Leveler.
 *
 * Tracks 10 ms hop-averaged active speech RMS (`rms > 0.015`, attack `0.008`,
 * release `0.0015`), steers toward target RMS `0.095`, clamps gain to
 * `[0.95, 1.50]`, and limits slew to `<= 3 dB/s`.
 *
 * CRITICAL INVARIANT:
 * Smoothly C1-blends toward unity (`1.0`) across `gEff in [0.0, 0.15]` so
 * transitioning into/out of CleanSpeechPassthrough or Bypass never produces
 * a single-sample amplitude pop, while remaining bit-exact (`1.0`) at `gEff === 0.0`.
 */
export class AutoLeveler {
  private readonly sampleRate: number;
  private readonly hopSamples: number;
  private readonly maxSlewRatioPerSample: number;
  private rmsEnv = 0.095;
  private currentGain = 1.0;
  private targetGain = 1.0;
  private sampleCount = 0;
  private sumSq = 0;

  constructor(sampleRate = 48000) {
    this.sampleRate = Math.max(8000, Math.round(sampleRate));
    this.hopSamples = Math.max(64, Math.round(this.sampleRate * 0.01));
    this.maxSlewRatioPerSample = Math.pow(10, 3.0 / (20.0 * this.sampleRate));
  }

  reset(): void {
    this.rmsEnv = 0.095;
    this.currentGain = 1.0;
    this.targetGain = 1.0;
    this.sampleCount = 0;
    this.sumSq = 0;
  }

  getGain(): number {
    return this.currentGain;
  }

  /**
   * Compute C1-blended per-sample leveling gain.
   * Returns exact `1.0` when `gEff <= 0.0` so ManualBypass / full passthrough
   * outputs bit-exact unmodified `dryDelayed`.
   * When `hold` is true and `gEff > 0.0`, partial tracking sums are discarded
   * and `targetGain` is pinned to `currentGain` while preserving the C1 blend.
   */
  stepSampleGain(sL: number, sR: number, gEff: number, allowTrack = true, hold = false): number {
    const maxUp = this.currentGain * this.maxSlewRatioPerSample;
    const maxDown = this.currentGain / this.maxSlewRatioPerSample;

    if (gEff <= 0.0) {
      this.sampleCount = 0;
      this.sumSq = 0;
      this.targetGain = 1.0;
      if (1.0 > this.currentGain) {
        this.currentGain = Math.min(1.0, maxUp);
      } else if (1.0 < this.currentGain) {
        this.currentGain = Math.max(1.0, maxDown);
      }
      return 1.0;
    }

    const lf = Number.isFinite(sL) ? sL : 0.0;
    const rf = Number.isFinite(sR) ? sR : 0.0;

    if (hold) {
      this.sampleCount = 0;
      this.sumSq = 0;
      this.targetGain = this.currentGain;
    } else {
      this.sumSq += 0.5 * (lf * lf + rf * rf);
      this.sampleCount += 1;

      const trackActive = allowTrack && gEff > 0.15;
      if (this.sampleCount >= this.hopSamples) {
        const rms = Math.sqrt(this.sumSq / this.sampleCount + 1e-12);
        this.sumSq = 0;
        this.sampleCount = 0;

        if (trackActive) {
          if (rms > 0.015) {
            const alpha = rms > this.rmsEnv ? 0.008 : 0.0015;
            this.rmsEnv = (1.0 - alpha) * this.rmsEnv + alpha * rms;
          }
          const rawTarget = 0.095 / Math.max(1e-4, this.rmsEnv);
          this.targetGain = Math.max(0.95, Math.min(1.50, rawTarget));
        } else {
          this.targetGain = 0.92 * this.targetGain + 0.08;
        }
      }

      const target = this.targetGain;
      if (target > this.currentGain) {
        this.currentGain = Math.min(target, maxUp);
      } else if (target < this.currentGain) {
        this.currentGain = Math.max(target, maxDown);
      }
    }

    const t = gEff >= 0.15 ? 1.0 : gEff / 0.15;
    const blend = t * t * (3.0 - 2.0 * t);
    return 1.0 + (this.currentGain - 1.0) * blend;
  }
}
