import { Fft512 } from './fft512';

export type ConsensusVerdict =
  | 'music_wins'
  | 'sfx_veto_restore'
  | 'sfx_music_negotiating';

export interface SfxArbiterSnapshot {
  verdict: ConsensusVerdict;
  sfxRestore: number;
  musicActivity: number;
  sfxProtectedCount: number;
}

const FFT_SIZE = 512;
const DUTY_WIN = 80;
const DEC_CAP = 128;
const INV_LN_127 = 1 / Math.log(127);

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function clampRange(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function sanitizeF32(x: number): number {
  if (!Number.isFinite(x) || Math.abs(x) < 1.17549435e-38) return 0;
  return x;
}

function medianSlice(
  arr: Float32Array,
  start: number,
  end: number,
  scratch: Float32Array
): number {
  const len = end - start;
  if (len <= 0) return 0;
  for (let i = 0; i < len; i++) {
    scratch[i] = arr[start + i];
  }
  for (let i = 1; i < len; i++) {
    const key = scratch[i];
    let j = i - 1;
    while (j >= 0 && scratch[j] > key) {
      scratch[j + 1] = scratch[j];
      j -= 1;
    }
    scratch[j + 1] = key;
  }
  const mid = len >> 1;
  return len % 2 === 1 ? scratch[mid] : 0.5 * (scratch[mid - 1] + scratch[mid]);
}

/**
 * Dual-Engine Cross-Check Arbiter (MusicEngine vs. SfxEngine).
 *
 * Zero-allocation in `stepSample` / `updateHop`. Runs every 10 ms hop
 * using a 512-pt Hann-windowed zero-padded FFT on the residual `r = d - w`
 * to distinguish harmonic/steady music beds from broadband or impulsive SFX.
 */
export class SfxArbiter {
  private readonly sampleRate: number;
  private readonly hopSamples: number;
  private readonly subHopSamples: number;
  private readonly winLen: number;

  private readonly fft = new Fft512();
  private readonly hannWin: Float32Array;
  private readonly rHop = new Float32Array(FFT_SIZE);
  private readonly rWin = new Float32Array(FFT_SIZE);
  private readonly specRi = new Float32Array(257 * 2);
  private readonly power = new Float32Array(129);
  private readonly prevMag = new Float64Array(129);
  private hasPrevMag = false;
  private readonly medScratch = new Float32Array(8);
  private readonly resDecBuf = new Float32Array(DEC_CAP);
  private readonly dutyRing = new Uint8Array(DUTY_WIN);

  private sampleCount = 0;
  private decLen = 0;
  private sumXSq = 0;
  private sumRSq = 0;
  private maxAbsR = 0;

  private subCount = 0;
  private subSumXSq = 0;
  private subSumRSq = 0;
  private subMaxAbsR = 0;
  private sfxHoldSub = 0;
  private warmupHops = 0;

  private dutyIdx = 0;
  private dutyLen = 0;
  private dutySum = 0;
  private burstHops = 0;

  private erBgEma = 0.004;
  private acEma = 0;
  private entEma = 0.5;
  private tonalEma = 0;

  private musicBed = 0;
  private sfxRestore = 0;
  private verdict: ConsensusVerdict = 'music_wins';
  private prevVerdict: ConsensusVerdict = 'music_wins';
  private sfxProtectedCount = 0;

  constructor(sampleRate = 48000) {
    this.sampleRate = Math.max(8000, Math.round(sampleRate));
    this.hopSamples = Math.max(128, Math.round(this.sampleRate * 0.01));
    this.subHopSamples = Math.max(32, Math.floor(this.hopSamples / 4));
    this.winLen = Math.min(FFT_SIZE, this.hopSamples);
    this.hannWin = new Float32Array(this.winLen);
    for (let i = 0; i < this.winLen; i++) {
      this.hannWin[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / this.winLen);
    }
  }

  reset(): void {
    this.rHop.fill(0);
    this.rWin.fill(0);
    this.specRi.fill(0);
    this.power.fill(0);
    this.prevMag.fill(0);
    this.hasPrevMag = false;
    this.resDecBuf.fill(0);
    this.dutyRing.fill(0);
    this.sampleCount = 0;
    this.decLen = 0;
    this.sumXSq = 0;
    this.sumRSq = 0;
    this.maxAbsR = 0;
    this.subCount = 0;
    this.subSumXSq = 0;
    this.subSumRSq = 0;
    this.subMaxAbsR = 0;
    this.sfxHoldSub = 0;
    this.warmupHops = 0;
    this.dutyIdx = 0;
    this.dutyLen = 0;
    this.dutySum = 0;
    this.burstHops = 0;
    this.erBgEma = 0.004;
    this.acEma = 0;
    this.entEma = 0.5;
    this.tonalEma = 0;
    this.musicBed = 0;
    this.sfxRestore = 0;
    this.verdict = 'music_wins';
    this.prevVerdict = 'music_wins';
    this.sfxProtectedCount = 0;
  }

  getVerdict(): ConsensusVerdict {
    return this.verdict;
  }

  getRestore(): number {
    return this.sfxRestore;
  }

  getMusicActivity(): number {
    return this.musicBed;
  }

  getSfxProtectedCount(): number {
    return this.sfxProtectedCount;
  }

  getSnapshot(): SfxArbiterSnapshot {
    return {
      verdict: this.verdict,
      sfxRestore: this.sfxRestore,
      musicActivity: this.musicBed,
      sfxProtectedCount: this.sfxProtectedCount,
    };
  }

  stepSample(dL: number, dR: number, wL: number, wR: number): void {
    const dl = sanitizeF32(dL);
    const dr = sanitizeF32(dR);
    const wl = sanitizeF32(wL);
    const wr = sanitizeF32(wR);

    const d = 0.5 * (dl + dr);
    const w = 0.5 * (wl + wr);
    const r = d - w;

    this.sumXSq += d * d;
    this.sumRSq += r * r;
    this.subSumXSq += d * d;
    this.subSumRSq += r * r;
    const ar = Math.abs(r);
    if (ar > this.maxAbsR) this.maxAbsR = ar;
    if (ar > this.subMaxAbsR) this.subMaxAbsR = ar;

    if (this.sampleCount < FFT_SIZE) {
      this.rHop[this.sampleCount] = r;
    }
    if (this.sampleCount % 4 === 0 && this.decLen < DEC_CAP) {
      this.resDecBuf[this.decLen] = Math.fround(r);
      this.decLen += 1;
    }

    this.subCount += 1;
    if (this.subCount >= this.subHopSamples) {
      const nSub = this.subCount;
      const sEx = Math.sqrt(this.subSumXSq / nSub + 1e-12);
      const sEr = Math.sqrt(this.subSumRSq / nSub + 1e-12);
      const sRf = sEr / (sEx + 1e-5);
      const sJump = sEr / (this.erBgEma + 0.005);
      const sCrest = this.subMaxAbsR / (sEr + 1e-6);
      this.subSumXSq = 0;
      this.subSumRSq = 0;
      this.subMaxAbsR = 0;
      this.subCount = 0;

      if (
        this.warmupHops >= 3 &&
        sEr >= 0.0055 &&
        sRf >= 0.24 &&
        sCrest >= 2.35 &&
        sJump >= 2.1
      ) {
        if (this.musicBed < 0.55) {
          this.sfxRestore = Math.max(this.sfxRestore, 0.92);
          this.sfxHoldSub = 2;
          if (this.verdict !== 'sfx_veto_restore') {
            this.sfxProtectedCount += 1;
          }
          this.prevVerdict = this.verdict;
          this.verdict = 'sfx_veto_restore';
        } else if (sCrest >= 2.75 && sJump >= 2.4) {
          const excess = clampRange((sEr - this.erBgEma) / (sEr + 1e-6), 0.0, 0.90);
          this.sfxRestore = Math.max(this.sfxRestore, excess);
          this.sfxHoldSub = 2;
          this.prevVerdict = this.verdict;
          this.verdict = 'sfx_music_negotiating';
        }
      }
    }

    this.sampleCount += 1;
    if (this.sampleCount >= this.hopSamples) {
      this.updateHop();
    }
  }

  private computeAutocorr(len: number): number {
    const maxLag = Math.min(96, len - 16);
    if (maxLag <= 12) return 0;
    let bestAc = 0;
    for (let lag = 12; lag < maxLag; lag += 2) {
      const valid = len - lag;
      let num = 0;
      let e1 = 0;
      let e2 = 0;
      for (let i = 0; i < valid; i++) {
        const a = this.resDecBuf[i + lag];
        const b = this.resDecBuf[i];
        num += a * b;
        e1 += a * a;
        e2 += b * b;
      }
      const den = Math.sqrt(e1 * e2) + 1e-12;
      const ac = num / den;
      if (ac > bestAc) bestAc = ac;
    }
    return clamp01(bestAc);
  }

  private updateHop(): void {
    const n = Math.max(1, this.sampleCount);
    const ex = Math.sqrt(this.sumXSq / n + 1e-12);
    const er = Math.sqrt(this.sumRSq / n + 1e-12);
    const rf = er / (ex + 1e-5);
    const crest = this.maxAbsR / (er + 1e-6);
    const decLen = this.decLen;

    this.sumXSq = 0;
    this.sumRSq = 0;
    this.maxAbsR = 0;
    this.sampleCount = 0;
    this.decLen = 0;

    // Quiet hop: decay music bed and release restore
    if (ex <= 1e-4 || er < 0.003) {
      if (ex <= 1e-4) {
        this.warmupHops = 0;
      }
      this.musicBed = Math.max(0, this.musicBed - 0.03);
      this.acEma *= 0.93;
      this.tonalEma *= 0.93;
      this.hasPrevMag = false;
      this.pushDuty(0);
      this.burstHops = 0;
      this.prevVerdict = this.verdict;
      this.verdict = 'music_wins';
      if (this.sfxHoldSub > 0) {
        this.sfxHoldSub -= 1;
      } else {
        this.sfxRestore = Math.max(0, this.sfxRestore - 0.30);
      }
      return;
    }

    // 1. 512-pt Hann-windowed zero-padded FFT on residual
    for (let i = 0; i < this.winLen; i++) {
      this.rWin[i] = this.rHop[i] * this.hannWin[i];
    }
    for (let i = this.winLen; i < FFT_SIZE; i++) {
      this.rWin[i] = 0;
    }
    this.fft.rfft(this.rWin, this.specRi);

    let totE = 0;
    for (let k = 0; k <= 128; k++) {
      const re = this.specRi[k * 2];
      const im = this.specRi[k * 2 + 1];
      const pk = re * re + im * im + 1e-12;
      this.power[k] = pk;
      if (k >= 1 && k <= 127) {
        totE += pk;
      }
    }

    let fluxNum = 0;
    let magSum = 0;
    let dotP = 0;
    let normCur = 0;
    let normPrev = 0;
    for (let k = 1; k <= 127; k++) {
      const m = Math.sqrt(this.power[k]);
      magSum += m;
      normCur += m * m;
      if (this.hasPrevMag) {
        const pm = this.prevMag[k];
        if (m > pm) fluxNum += m - pm;
        dotP += m * pm;
        normPrev += pm * pm;
      }
      this.prevMag[k] = m;
    }
    const flux = this.hasPrevMag ? fluxNum / (magSum + 1e-6) : 0;
    const specCorr = this.hasPrevMag ? dotP / (Math.sqrt(normCur * normPrev) + 1e-9) : 0;
    this.hasPrevMag = true;

    // 2. True Narrowband Tonal Peak Ratio
    let tonalSum = 0;
    for (let k = 1; k <= 126; k++) {
      const pk = this.power[k];
      if (pk < this.power[k - 1] || pk < this.power[k + 1]) continue;
      if (pk <= 0.008 * totE) continue;
      const leftMed = medianSlice(
        this.power,
        Math.max(0, k - 5),
        Math.max(0, k - 1),
        this.medScratch
      );
      const rightMed = medianSlice(
        this.power,
        Math.min(127, k + 2),
        Math.min(127, k + 6),
        this.medScratch
      );
      if (pk > 5.0 * Math.max(leftMed, rightMed)) {
        tonalSum += this.power[k - 1] + pk + this.power[k + 1];
      }
    }
    const tonal = clamp01(tonalSum / (totE + 1e-12));

    // 3. Normalized Spectral Entropy
    let entAccum = 0;
    const invTotE = 1 / (totE + 1e-12);
    for (let k = 1; k <= 127; k++) {
      const q = this.power[k] * invTotE;
      entAccum += q * Math.log(q + 1e-12);
    }
    const ent = clamp01(-entAccum * INV_LN_127);

    // 4. Residual Autocorrelation
    const acR = this.computeAutocorr(decLen);

    // 5. Rolling 80-hop duty, burst_hops, slow er_bg_ema
    const sigRes = er >= 0.0055 && rf >= 0.24;
    this.pushDuty(sigRes ? 1 : 0);
    const duty = this.dutyLen > 0 ? this.dutySum / this.dutyLen : 0;
    if (sigRes) {
      this.burstHops = Math.min(200, this.burstHops + 1);
    } else {
      this.burstHops = 0;
    }

    const jump = er / (this.erBgEma + 0.005);
    if (jump < 1.8) {
      this.erBgEma = 0.90 * this.erBgEma + 0.10 * er;
    } else {
      this.erBgEma = 0.985 * this.erBgEma + 0.015 * er;
    }

    this.acEma = 0.80 * this.acEma + 0.20 * acR;
    this.entEma = 0.80 * this.entEma + 0.20 * ent;
    this.tonalEma = 0.80 * this.tonalEma + 0.20 * tonal;
    this.warmupHops = Math.min(10, this.warmupHops + 1);

    // 6. Engine 1: MusicEngine
    const musicFrame =
      sigRes &&
      rf >= 0.35 &&
      ((acR >= 0.56 && ent <= 0.53 && crest < 3.1) ||
        (tonal >= 0.22 && ent <= 0.56) ||
        (this.acEma >= 0.62 && this.entEma <= 0.50 && duty > 0.55));

    if (musicFrame) {
      const delta = acR >= 0.65 || tonal >= 0.32 ? 0.16 : 0.08;
      this.musicBed = Math.min(1.0, this.musicBed + delta);
    } else {
      this.musicBed = Math.max(0.0, this.musicBed - 0.08);
    }

    // 7. Engine 2: SfxEngine
    const broadbandSfx =
      sigRes &&
      ((ent >= 0.52 && acR <= 0.50 && tonal < 0.22) ||
        (ent >= 0.63 && tonal < 0.25));
    const isolatedResonantTransient =
      this.dutyLen >= 25 && duty < 0.22 && crest >= 2.35 && jump >= 2.0;
    const transientSfx =
      sigRes &&
      (jump >= 1.80 || crest >= 2.35 || flux >= 0.36) &&
      (tonal < 0.28 || specCorr < 0.68 || isolatedResonantTransient) &&
      (!musicFrame || isolatedResonantTransient);
    const unsteadyNonmusic =
      sigRes &&
      !musicFrame &&
      duty < 0.65 &&
      this.tonalEma < 0.18 &&
      this.acEma < 0.54 &&
      ent >= 0.45;

    // 8. Consensus Arbiter
    let nextVerdict: ConsensusVerdict = 'music_wins';
    let targetRestore = 0.0;

    if (
      (broadbandSfx || transientSfx || unsteadyNonmusic) &&
      ((this.musicBed < 0.55 && !musicFrame) ||
        (this.musicBed < 0.75 && isolatedResonantTransient))
    ) {
      nextVerdict = 'sfx_veto_restore';
      targetRestore = 0.94;
    } else if (musicFrame) {
      this.sfxHoldSub = 0;
    } else if (
      this.musicBed >= 0.55 &&
      ((broadbandSfx && crest >= 2.65 && jump >= 2.0) ||
        (jump >= 2.25 && (crest >= 2.75 || flux >= 0.42)))
    ) {
      nextVerdict = 'sfx_music_negotiating';
      targetRestore = clampRange((er - this.erBgEma) / (er + 1e-6), 0.0, 0.90);
    }

    if (nextVerdict === 'sfx_veto_restore' && this.prevVerdict !== 'sfx_veto_restore') {
      this.sfxProtectedCount += 1;
    }
    this.prevVerdict = nextVerdict;
    this.verdict = nextVerdict;

    if (targetRestore > this.sfxRestore) {
      this.sfxRestore = Math.min(targetRestore, this.sfxRestore + 0.85);
    } else if (this.sfxHoldSub > 0) {
      this.sfxHoldSub -= 1;
    } else {
      this.sfxRestore = Math.max(targetRestore, this.sfxRestore - 0.32);
    }
  }

  private pushDuty(val: number): void {
    if (this.dutyLen < DUTY_WIN) {
      this.dutyRing[this.dutyIdx] = val;
      this.dutySum += val;
      this.dutyLen += 1;
    } else {
      this.dutySum -= this.dutyRing[this.dutyIdx];
      this.dutyRing[this.dutyIdx] = val;
      this.dutySum += val;
    }
    this.dutyIdx = (this.dutyIdx + 1) % DUTY_WIN;
  }
}
