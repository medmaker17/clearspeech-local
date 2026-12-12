/**
 * Zero-allocation post-mix RMS Auto-Leveler.
 *
 * Tracks active speech RMS (`rms > 0.015`, attack `0.008`, release `0.0015`),
 * steers toward target RMS `0.095`, clamps gain to `[0.75, 1.50]`,
 * and limits slew to `<= 3 dB/s`.
 *
 * CRITICAL INVARIANT:
 * Only active when `gEff > 0.15`. Bypassed completely when `gEff === 0.0`
 * so ManualBypass / full passthrough outputs bit-exact unmodified `dryDelayed`.
 */
export class AutoLeveler {
  private readonly sampleRate: number;
  private readonly maxSlewRatioPerSample: number;
  private rmsEnv = 0.095;
  private currentGain = 1.0;

  constructor(sampleRate = 48000) {
    this.sampleRate = Math.max(8000, Math.round(sampleRate));
    this.maxSlewRatioPerSample = Math.pow(10, 3.0 / (20.0 * this.sampleRate));
  }

  reset(): void {
    this.rmsEnv = 0.095;
    this.currentGain = 1.0;
  }

  getGain(): number {
    return this.currentGain;
  }

  /**
   * Compute and apply per-sample leveling gain when `gEff > 0.15`.
   * Returns `[outL, outR]` or mutates nothing when bypassed.
   */
  stepSampleGain(sL: number, sR: number, gEff: number): number {
    if (gEff <= 0.0) {
      return 1.0;
    }

    const instRms = Math.sqrt(0.5 * (sL * sL + sR * sR) + 1e-12);
    let targetGain = 1.0;

    if (gEff > 0.15) {
      if (instRms > 0.015) {
        const alpha = instRms > this.rmsEnv ? 0.008 : 0.0015;
        this.rmsEnv = (1.0 - alpha) * this.rmsEnv + alpha * instRms;
      }
      const rawTarget = 0.095 / Math.max(0.015, this.rmsEnv);
      targetGain = Math.max(0.75, Math.min(1.50, rawTarget));
    }

    const maxUp = this.currentGain * this.maxSlewRatioPerSample;
    const maxDown = this.currentGain / this.maxSlewRatioPerSample;
    if (targetGain > this.currentGain) {
      this.currentGain = Math.min(targetGain, maxUp);
    } else if (targetGain < this.currentGain) {
      this.currentGain = Math.max(targetGain, maxDown);
    }

    return this.currentGain;
  }
}
