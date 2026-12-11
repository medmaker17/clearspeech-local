/**
 * Zero-allocation, causal, scale-invariant Repair-Only Clean-Speech Guard.
 *
 * Unlike whole-output gating, this guard keeps the output wet (music removed)
 * by default (`guardGain = 1.0`) and ONLY restores time-aligned dry audio in
 * loud, speech-active frames where the neural model has falsely collapsed the
 * voice (`relEx > 0.10 && frameRatio > 0.50`) inside a verified clean-speech
 * context (`!continuousMusicOnset && !steadyMusicBed && noBed`).
 *
 * Pauses and quiet frames are never repaired, so quiet background music beds
 * remain removed while clean-speech syllable dropouts are restored.
 *
 * All buffers are pre-allocated for real-time AudioWorklet execution.
 */

const SHELL_GAPS = [57, 23, 10, 4, 1];
const WIN_EX = 150; // 1.5 s @ 10 ms hops
const WIN_ER = 40; // 400 ms @ 10 ms hops

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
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

export class CleanSpeechGuard {
  private readonly hopSamples: number;

  private readonly exRing = new Float32Array(WIN_EX);
  private readonly exScratch = new Float32Array(WIN_EX);
  private readonly erRing = new Float32Array(WIN_ER);
  private readonly erScratch = new Float32Array(WIN_ER);
  private readonly ratioRing = new Float32Array(WIN_ER);
  private readonly ratioScratch = new Float32Array(WIN_ER);

  private sampleCount = 0;
  private sumXSq = 0;
  private sumRSq = 0;

  private iEx = 0;
  private fEx = 0;
  private iEr = 0;
  private fEr = 0;

  private activeEx = 0.05;
  private cleanContext = 0.0;
  private repair = 0.0;
  private currentGuardGain = 1.0;
  private guardStep = 0.0;

  private hopsSinceQuiet = 0;
  private consecMusic = 0;
  private consecStrong = 0;

  constructor(sampleRate = 48000) {
    this.hopSamples = Math.max(128, Math.round(sampleRate * 0.01));
  }

  reset(): void {
    this.exRing.fill(0);
    this.erRing.fill(0);
    this.ratioRing.fill(0);
    this.sampleCount = 0;
    this.sumXSq = 0;
    this.sumRSq = 0;
    this.iEx = 0;
    this.fEx = 0;
    this.iEr = 0;
    this.fEr = 0;
    this.activeEx = 0.05;
    this.cleanContext = 0.0;
    this.repair = 0.0;
    this.currentGuardGain = 1.0;
    this.guardStep = 0.0;
    this.hopsSinceQuiet = 0;
    this.consecMusic = 0;
    this.consecStrong = 0;
  }

  /**
   * Returns the guard's wet fraction in [0, 1] (`1.0` = fully wet/processing,
   * `< 1.0` = repairing a collapsed speech frame toward dry).
   */
  getGate(): number {
    return 1.0 - this.repair;
  }

  stepSample(dL: number, dR: number, wL: number, wR: number): number {
    this.sumXSq += 0.5 * (dL * dL + dR * dR);
    const rL = dL - wL;
    const rR = dR - wR;
    this.sumRSq += 0.5 * (rL * rL + rR * rR);

    this.currentGuardGain = clamp01(this.currentGuardGain + this.guardStep);
    this.sampleCount += 1;
    if (this.sampleCount >= this.hopSamples) {
      this.updateHop();
    }
    return this.currentGuardGain;
  }

  private updateHop(): void {
    const n = this.sampleCount;
    const ex = Math.sqrt(this.sumXSq / n + 1e-12);
    const er = Math.sqrt(this.sumRSq / n + 1e-12);
    this.sumXSq = 0;
    this.sumRSq = 0;
    this.sampleCount = 0;

    if (ex <= 1e-4) {
      // Digital silence / delay-line warmup: keep context neutral so music onset isn't leaked
      this.repair = Math.max(0.0, this.repair - 1.0 / 6.0);
      this.guardStep = (1.0 - this.repair - this.currentGuardGain) / this.hopSamples;
      return;
    }

    const a = ex > this.activeEx ? 0.10 : 0.008;
    this.activeEx = (1 - a) * this.activeEx + a * ex;

    const relEx = ex / (this.activeEx + 1e-5);
    const relEr = er / (this.activeEx + 1e-5);
    const frameRatio = er / (ex + 1e-5);

    this.exRing[this.iEx] = relEx;
    this.iEx = (this.iEx + 1) % WIN_EX;
    if (this.fEx < WIN_EX) this.fEx += 1;

    this.erRing[this.iEr] = relEr;
    this.ratioRing[this.iEr] = frameRatio;
    this.iEr = (this.iEr + 1) % WIN_ER;
    if (this.fEr < WIN_ER) this.fEr += 1;

    if (relEx < 0.085) {
      this.hopsSinceQuiet = 0;
      this.consecMusic = 0;
      this.consecStrong = 0;
    } else {
      this.hopsSinceQuiet += 1;
      if ((frameRatio > 0.60 && relEr > 0.12) || (frameRatio > 0.35 && relEr > 0.18)) {
        this.consecMusic = Math.min(30, this.consecMusic + 1);
      } else {
        this.consecMusic = Math.max(0, this.consecMusic - 3);
      }
      if (frameRatio > 0.78 && relEr > 0.25) {
        this.consecStrong = Math.min(20, this.consecStrong + 1);
      } else {
        this.consecStrong = Math.max(0, this.consecStrong - 3);
      }
    }

    const p15Ex = computePercentile(this.exRing, this.fEx, 15, this.exScratch);
    const p25Er = computePercentile(this.erRing, this.fEr, 25, this.erScratch);
    const p50Ratio = computePercentile(this.ratioRing, this.fEr, 50, this.ratioScratch);

    const strongOnset = this.hopsSinceQuiet >= 12 && this.consecStrong >= 10;
    const continuousMusicOnset =
      strongOnset || (this.hopsSinceQuiet >= 20 && this.consecMusic >= 16 && p25Er > 0.08);
    const steadyMusicBed = p15Ex >= 0.095 && (p25Er > 0.10 || p50Ratio > 0.42);
    const noBed = p15Ex < 0.075 || (p25Er < 0.07 && p50Ratio < 0.35);

    const isClean = !continuousMusicOnset && !steadyMusicBed && noBed;
    if (isClean) {
      this.cleanContext = Math.min(1.0, this.cleanContext + 0.10);
    } else {
      this.cleanContext = Math.max(0.0, this.cleanContext - 0.10);
    }

    const isCollapse = relEx > 0.10 && frameRatio > 0.50;
    const targetRepair = isCollapse ? this.cleanContext : 0.0;
    if (targetRepair > this.repair) {
      this.repair = targetRepair; // fast 1-hop (10 ms) attack
    } else {
      this.repair = Math.max(targetRepair, this.repair - 1.0 / 6.0); // ~60 ms release
    }

    const targetGuardGain = 1.0 - this.repair;
    this.guardStep = (targetGuardGain - this.currentGuardGain) / this.hopSamples;
  }
}
