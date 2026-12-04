/**
 * Dual-mono deduplication helper for mono-channel neural models (DPDFNet-HR, FastEnhancer).
 * When left and right channels are identical within epsilon, we run inference once on L
 * and copy to R, halving CPU usage. When stereo diverges, we signal to clone L's state
 * into R so R resumes without discontinuity.
 */
export class DualMonoTracker {
  private diverged = false;
  private monoSamplesRun = 0;
  private readonly rejoinThresholdSamples: number;

  constructor(sampleRate = 48000, rejoinSeconds = 1.0) {
    this.rejoinThresholdSamples = Math.round(sampleRate * rejoinSeconds);
  }

  reset(): void {
    this.diverged = false;
    this.monoSamplesRun = 0;
  }

  static isHopMono(left: Float32Array, right: Float32Array, eps = 1e-6): boolean {
    const n = left.length;
    for (let i = 0; i < n; i++) {
      if (Math.abs(left[i] - right[i]) > eps) {
        return false;
      }
    }
    return true;
  }

  /**
   * Returns:
   * - `runRight`: false if R can simply copy L's output (dual-mono dedup active)
   * - `syncRightFromLeft`: true when transitioning from deduped mono -> stereo OR rejoining
   */
  step(left: Float32Array, right: Float32Array): { runRight: boolean; syncRightFromLeft: boolean } {
    const mono = DualMonoTracker.isHopMono(left, right);
    if (!this.diverged) {
      if (mono) {
        return { runRight: false, syncRightFromLeft: false };
      }
      // Stereo just started: clone L's state to R before running R
      this.diverged = true;
      this.monoSamplesRun = 0;
      return { runRight: true, syncRightFromLeft: true };
    }

    // Currently diverged (stereo mode)
    if (mono) {
      this.monoSamplesRun += left.length;
      if (this.monoSamplesRun >= this.rejoinThresholdSamples) {
        this.diverged = false;
        this.monoSamplesRun = 0;
        return { runRight: false, syncRightFromLeft: false };
      }
    } else {
      this.monoSamplesRun = 0;
    }
    return { runRight: true, syncRightFromLeft: false };
  }
}
