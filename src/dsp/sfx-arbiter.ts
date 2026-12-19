import { FFT_LEN_960, Fft960, FREQ_BINS_960 } from './fft960';

export type ConsensusVerdict =
  | 'music_wins'
  | 'sfx_veto_restore'
  | 'sfx_music_negotiating';

export type SfxProtectionMode = 'off' | 'standard' | 'extended';

export interface SfxArbiterSnapshot {
  verdict: ConsensusVerdict;
  sfxRestore: number;
  musicActivity: number;
  sfxProtectedCount: number;
  sustainedSfx: boolean;
  sfxBed: number;
}

const DUTY_WIN = 80;
const MUS_WIN = 120;
const DEC_CAP = 240;
const DEC_HOP_CAP = 128;
const BINS_END = 241;
const AC_CAP = 96;
const SFM_BANDS: ReadonlyArray<readonly [number, number]> = [
  [2, 11],
  [11, 26],
  [26, 60],
  [60, 120],
  [120, 241],
];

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
  arr: Float64Array,
  start: number,
  end: number,
  scratch: Float64Array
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
 * Dual-Engine Cross-Check Arbiter v2.5 (MusicEngine vs. SfxEngine).
 *
 * Zero-allocation in `stepSample` / `updateHop`. Runs every 10 ms hop
 * using a 20 ms causal sliding 960-pt Hann-windowed FFT (50 Hz/bin) on the
 * residual `r = d - w` with 5-band Wiener spectral flatness, local-peak
 * autocorrelation, 1.0 s harmonic music context, sustained SFX bed, and
 * long-tail decay tracking so both short and sustained SFX are preserved.
 */
export class SfxArbiter {
  private readonly sampleRate: number;
  private readonly hopSamples: number;
  private readonly subHopSamples: number;
  private readonly restoreAttackStep: number;
  private readonly restoreReleaseStep: number;

  private mode: SfxProtectionMode = 'standard';

  private readonly fft = new Fft960();
  private readonly hann960 = new Float32Array(FFT_LEN_960);
  private readonly rHop = new Float32Array(480);
  private readonly rBuf960 = new Float32Array(FFT_LEN_960);
  private readonly rWin = new Float32Array(FFT_LEN_960);
  private readonly specRi = new Float32Array(FREQ_BINS_960 * 2);
  private readonly power = new Float64Array(BINS_END);
  private readonly prevMag = new Float64Array(BINS_END);
  private hasPrevMag = false;
  private readonly medScratch = new Float64Array(8);
  private readonly decHopBuf = new Float32Array(DEC_HOP_CAP);
  private readonly resDecBuf = new Float32Array(DEC_CAP);
  private readonly acVals = new Float64Array(AC_CAP);
  private readonly acLags = new Int32Array(AC_CAP);
  private readonly dutyRing = new Uint8Array(DUTY_WIN);
  private readonly musRing = new Uint8Array(MUS_WIN);

  private sampleCount = 0;
  private decHopLen = 0;
  private decFill = 0;
  private sumXSq = 0;
  private sumRSq = 0;
  private maxAbsR = 0;

  private subCount = 0;
  private subSumXSq = 0;
  private subSumRSq = 0;
  private subMaxAbsR = 0;
  private subZc = 0;
  private prevSubR = 0;
  private sfxHoldSub = 0;
  private warmupHops = 0;

  private dutyIdx = 0;
  private dutyLen = 0;
  private dutySum = 0;
  private musIdx = 0;
  private musLen = 0;
  private musSum = 0;

  private erBgEma = 0.004;
  private acEma = 0;
  private flatEma = 0.5;
  private tonalEma = 0;
  private corrEma = 0;

  private musicBed = 0;
  private sfxBed = 0;
  private sustainedStreak = 0;
  private tailHoldHops = 0;
  private prevEr = 0;
  private isSustained = false;

  private sfxRestore = 0;
  private sfxRestoreTarget = 0;
  private verdict: ConsensusVerdict = 'music_wins';
  private prevVerdict: ConsensusVerdict = 'music_wins';
  private sfxProtectedCount = 0;

  constructor(sampleRate = 48000) {
    this.sampleRate = Math.max(8000, Math.round(sampleRate));
    this.hopSamples = Math.max(128, Math.min(480, Math.round(this.sampleRate * 0.01)));
    this.subHopSamples = Math.max(32, Math.floor(this.hopSamples / 4));
    this.restoreAttackStep = 1.0 / Math.max(32, Math.round(this.sampleRate * 0.002));
    this.restoreReleaseStep = 1.0 / Math.max(128, Math.round(this.sampleRate * 0.020));
    for (let i = 0; i < FFT_LEN_960; i++) {
      this.hann960[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / FFT_LEN_960);
    }
  }

  setMode(mode: SfxProtectionMode): void {
    this.mode = mode;
    if (mode === 'off') {
      this.sfxRestore = 0;
      this.sfxRestoreTarget = 0;
      this.sfxBed = 0;
      this.sustainedStreak = 0;
      this.tailHoldHops = 0;
      this.isSustained = false;
      this.verdict = 'music_wins';
    }
  }

  getMode(): SfxProtectionMode {
    return this.mode;
  }

  reset(): void {
    this.rHop.fill(0);
    this.rBuf960.fill(0);
    this.rWin.fill(0);
    this.specRi.fill(0);
    this.power.fill(0);
    this.prevMag.fill(0);
    this.hasPrevMag = false;
    this.decHopBuf.fill(0);
    this.resDecBuf.fill(0);
    this.dutyRing.fill(0);
    this.musRing.fill(0);
    this.sampleCount = 0;
    this.decHopLen = 0;
    this.decFill = 0;
    this.sumXSq = 0;
    this.sumRSq = 0;
    this.maxAbsR = 0;
    this.subCount = 0;
    this.subSumXSq = 0;
    this.subSumRSq = 0;
    this.subMaxAbsR = 0;
    this.subZc = 0;
    this.prevSubR = 0;
    this.sfxHoldSub = 0;
    this.warmupHops = 0;
    this.dutyIdx = 0;
    this.dutyLen = 0;
    this.dutySum = 0;
    this.musIdx = 0;
    this.musLen = 0;
    this.musSum = 0;
    this.erBgEma = 0.004;
    this.acEma = 0;
    this.flatEma = 0.5;
    this.tonalEma = 0;
    this.corrEma = 0;
    this.musicBed = 0;
    this.sfxBed = 0;
    this.sustainedStreak = 0;
    this.tailHoldHops = 0;
    this.prevEr = 0;
    this.isSustained = false;
    this.sfxRestore = 0;
    this.sfxRestoreTarget = 0;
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

  isSustainedSfx(): boolean {
    return this.isSustained;
  }

  getSfxBed(): number {
    return this.sfxBed;
  }

  getSnapshot(): SfxArbiterSnapshot {
    return {
      verdict: this.verdict,
      sfxRestore: this.sfxRestore,
      musicActivity: this.musicBed,
      sfxProtectedCount: this.sfxProtectedCount,
      sustainedSfx: this.isSustained,
      sfxBed: this.sfxBed,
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

    if (this.sampleCount < this.hopSamples) {
      this.rHop[this.sampleCount] = r;
    }
    if (this.sampleCount % 4 === 0 && this.decHopLen < DEC_HOP_CAP) {
      this.decHopBuf[this.decHopLen] = Math.fround(r);
      this.decHopLen += 1;
    }

    if (this.subCount > 0 && (r >= 0) !== (this.prevSubR >= 0)) {
      this.subZc += 1;
    }
    this.prevSubR = r;
    this.subCount += 1;
    if (this.subCount >= this.subHopSamples) {
      const nSub = this.subCount;
      const sEx = Math.sqrt(this.subSumXSq / nSub + 1e-12);
      const sEr = Math.sqrt(this.subSumRSq / nSub + 1e-12);
      const sRf = sEr / (sEx + 1e-5);
      const sJump = sEr / (this.erBgEma + 0.005);
      const sCrest = this.subMaxAbsR / (sEr + 1e-6);
      const sZc = this.subZc;
      this.subSumXSq = 0;
      this.subSumRSq = 0;
      this.subMaxAbsR = 0;
      this.subZc = 0;
      this.prevSubR = 0;
      this.subCount = 0;

      const mCtx = this.getMusCtx();
      const normalSub =
        this.warmupHops >= 3 &&
        this.musicBed < 0.45 &&
        mCtx < 0.22 &&
        sEr >= 0.0055 &&
        sRf >= 0.24 &&
        sCrest >= 2.35 &&
        sJump >= 2.1;
      const silenceBurst =
        this.musicBed < 0.15 &&
        mCtx < 0.10 &&
        sEr >= 0.012 &&
        sRf >= 0.35 &&
        sCrest >= 2.45 &&
        sJump >= 3.0 &&
        sZc >= 7;
      if (this.mode !== 'off' && (normalSub || silenceBurst)) {
        this.sfxRestoreTarget = Math.max(this.sfxRestoreTarget, 0.92);
        this.sfxHoldSub = 2;
        if (this.verdict !== 'sfx_veto_restore') {
          this.sfxProtectedCount += 1;
        }
        this.prevVerdict = this.verdict;
        this.verdict = 'sfx_veto_restore';
      }
    }

    this.sampleCount += 1;
    if (this.sampleCount >= this.hopSamples) {
      this.updateHop();
    }

    if (this.mode === 'off') {
      this.sfxRestore = 0.0;
    } else if (this.sfxRestore < this.sfxRestoreTarget) {
      this.sfxRestore = Math.min(this.sfxRestoreTarget, this.sfxRestore + this.restoreAttackStep);
    } else if (this.sfxRestore > this.sfxRestoreTarget) {
      this.sfxRestore = Math.max(this.sfxRestoreTarget, this.sfxRestore - this.restoreReleaseStep);
    }
  }

  private computeLocalPeakAutocorr(): number {
    const len = this.decFill;
    if (len < 48) return 0;
    const maxLag = Math.min(168, len - 24);
    if (maxLag <= 14) return 0;
    const startOff = DEC_CAP - len;
    let count = 0;
    for (let lag = 6; lag < maxLag && count < AC_CAP; lag += 2) {
      const valid = len - lag;
      let num = 0;
      let e1 = 0;
      let e2 = 0;
      for (let i = 0; i < valid; i++) {
        const a = this.resDecBuf[startOff + i + lag];
        const b = this.resDecBuf[startOff + i];
        num += a * b;
        e1 += a * a;
        e2 += b * b;
      }
      const den = Math.sqrt(e1 * e2) + 1e-12;
      this.acVals[count] = num / den;
      this.acLags[count] = lag;
      count += 1;
    }
    if (count < 3) return 0;

    let startIdx = -1;
    for (let i = 1; i < count - 1; i++) {
      const v = this.acVals[i];
      if (v <= 0.0 || (v <= this.acVals[i - 1] && v < this.acVals[i + 1])) {
        startIdx = i;
        break;
      }
    }
    if (startIdx < 0) return 0;

    let best = 0;
    for (let i = startIdx + 1; i < count - 1; i++) {
      const v = this.acVals[i];
      if (
        this.acLags[i] >= 12 &&
        v >= this.acVals[i - 1] &&
        v >= this.acVals[i + 1] &&
        v > best
      ) {
        best = v;
      }
    }
    return clamp01(best);
  }

  private updateHop(): void {
    const n = Math.max(1, this.sampleCount);
    const ex = Math.sqrt(this.sumXSq / n + 1e-12);
    const er = Math.sqrt(this.sumRSq / n + 1e-12);
    const rf = er / (ex + 1e-5);
    const crest = this.maxAbsR / (er + 1e-6);
    const hopLen = Math.min(this.hopSamples, n);
    const decNewLen = this.decHopLen;

    this.sumXSq = 0;
    this.sumRSq = 0;
    this.maxAbsR = 0;
    this.sampleCount = 0;
    this.decHopLen = 0;

    // Slide 20 ms residual and decimated buffers
    if (hopLen > 0) {
      this.rBuf960.copyWithin(0, hopLen, FFT_LEN_960);
      this.rBuf960.set(this.rHop.subarray(0, hopLen), FFT_LEN_960 - hopLen);
    }
    if (decNewLen > 0) {
      this.resDecBuf.copyWithin(0, decNewLen, DEC_CAP);
      this.resDecBuf.set(this.decHopBuf.subarray(0, decNewLen), DEC_CAP - decNewLen);
      this.decFill = Math.min(DEC_CAP, this.decFill + decNewLen);
    }

    const sigRes = er >= 0.0055 && rf >= 0.24;
    this.pushDuty(sigRes ? 1 : 0);
    const duty = this.dutyLen > 0 ? this.dutySum / this.dutyLen : 0;

    const jump = er / (this.erBgEma + 0.005);
    if (jump < 1.8) {
      this.erBgEma = 0.90 * this.erBgEma + 0.10 * er;
    } else {
      this.erBgEma = 0.985 * this.erBgEma + 0.015 * er;
    }

    // Quiet hop: decay beds and release restore smoothly
    if (ex <= 1e-4 || er < 0.003) {
      if (ex <= 1e-4) {
        this.warmupHops = 0;
        this.pushMus(0);
      }
      this.musicBed = Math.max(0, this.musicBed - 0.03);
      this.sfxBed = Math.max(0, this.sfxBed - 0.08);
      this.sustainedStreak = 0;
      this.tailHoldHops = Math.max(0, this.tailHoldHops - 2);
      this.acEma *= 0.93;
      this.tonalEma *= 0.93;
      this.corrEma *= 0.90;
      this.hasPrevMag = false;
      this.prevVerdict = this.verdict;
      this.verdict = 'music_wins';
      this.isSustained = false;
      if (this.sfxHoldSub > 0) {
        this.sfxHoldSub -= 1;
      } else {
        this.sfxRestoreTarget = 0.0;
      }
      this.prevEr = er;
      return;
    }

    // 1. 20 ms Hann-windowed 960-pt FFT on sliding residual (50 Hz/bin)
    for (let i = 0; i < FFT_LEN_960; i++) {
      this.rWin[i] = this.rBuf960[i] * this.hann960[i];
    }
    this.fft.rfft(this.rWin, this.specRi);

    let totE = 0;
    for (let k = 0; k < BINS_END; k++) {
      const re = this.specRi[k * 2];
      const im = this.specRi[k * 2 + 1];
      const pk = re * re + im * im + 1e-12;
      this.power[k] = pk;
      if (k >= 2) {
        totE += pk;
      }
    }
    totE += 1e-12;
    const totEAll = totE + this.power[1];

    let fluxNum = 0;
    let magSum = 0;
    let dotP = 0;
    let normCur = 0;
    let normPrev = 0;
    for (let k = 2; k < BINS_END; k++) {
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

    // 2. 5-band energy-weighted Wiener spectral flatness + low-mid band floor + bass tonal peak
    let wSfm = 0;
    let wSum = 0;
    let bSfm0 = 0;
    let bSfm1 = 0;
    let bE0 = 0;
    let bE1 = 0;
    for (let b = 0; b < SFM_BANDS.length; b++) {
      const lo = SFM_BANDS[b][0];
      const hi = SFM_BANDS[b][1];
      let be = 0;
      let logSum = 0;
      for (let k = lo; k < hi; k++) {
        const pk = this.power[k];
        be += pk;
        logSum += Math.log(pk + 1e-18);
      }
      if (be > 1e-12) {
        const cnt = hi - lo;
        const gm = Math.exp(logSum / cnt);
        const am = be / cnt + 1e-18;
        const sfm = Math.min(1.0, gm / am);
        if (b === 0) {
          bSfm0 = sfm;
          bE0 = be;
        } else if (b === 1) {
          bSfm1 = sfm;
          bE1 = be;
        }
        wSfm += be * sfm;
        wSum += be;
      }
    }
    const inbandFlat = clamp01(wSfm / (wSum + 1e-18));
    const lmThr = 0.03 * (wSum + 1e-18);
    const lowMidFlat =
      bE0 >= lmThr && bE1 >= lmThr
        ? Math.min(bSfm0, bSfm1)
        : bE0 >= lmThr
          ? bSfm0
          : bE1 >= lmThr
            ? bSfm1
            : Math.max(inbandFlat, 0.50);
    const totDc = totEAll + this.power[0];
    const dcRumble = this.power[0] > 0.70 * this.power[1] && this.power[0] > 0.25 * totDc;
    const bassPeak = Math.max(this.power[1], this.power[2]);
    const bassAdj = Math.max(this.power[3], this.power[4]);
    const bassTonal =
      !dcRumble &&
      er >= 0.020 &&
      this.power[2] >= 0.15 * this.power[1] &&
      bassPeak > 4.0 * bassAdj &&
      this.power[1] + this.power[2] > 0.16 * totEAll &&
      lowMidFlat < 0.25 &&
      specCorr >= 0.86;

    // 3. Narrowband tonal peak ratio (k >= 3 so left slice is non-empty)
    let tonalSum = 0;
    for (let k = 3; k <= 238; k++) {
      const pk = this.power[k];
      if (pk < this.power[k - 1] || pk < this.power[k + 1]) continue;
      if (pk <= 0.008 * totE) continue;
      const leftMed = medianSlice(
        this.power,
        Math.max(1, k - 6),
        k - 1,
        this.medScratch
      );
      const rightMed = medianSlice(
        this.power,
        k + 2,
        Math.min(241, k + 7),
        this.medScratch
      );
      if (pk > 5.5 * Math.max(leftMed, rightMed)) {
        tonalSum += this.power[k - 1] + pk + this.power[k + 1];
      }
    }
    const tonal = clamp01(tonalSum / totE);

    // 4. Local-peak periodicity autocorrelation on 20 ms decimated residual
    const acR = this.computeLocalPeakAutocorr();

    this.acEma = 0.80 * this.acEma + 0.20 * acR;
    this.flatEma = 0.80 * this.flatEma + 0.20 * inbandFlat;
    this.tonalEma = 0.80 * this.tonalEma + 0.20 * tonal;
    if (specCorr > 0.0) {
      this.corrEma = 0.75 * this.corrEma + 0.25 * specCorr;
    }
    this.warmupHops = Math.min(10, this.warmupHops + 1);

    // 5. Engine 1: MusicEngine with 1.6 s rolling harmonic context
    const subMusOk = !dcRumble && rf >= 0.52 && (this.dutyLen < 25 || duty >= 0.40);
    const broadMusOk = subMusOk && totE > 0.35 * totDc;
    const musicFrame =
      sigRes &&
      !dcRumble &&
      rf >= 0.32 &&
      (this.dutyLen < 25 || duty >= 0.22) &&
      ((tonal >= 0.22 && inbandFlat < 0.42) ||
        (acR >= 0.56 && inbandFlat < 0.42 && specCorr >= 0.84 && crest < 3.2) ||
        (acR >= 0.48 && tonal >= 0.15 && inbandFlat < 0.45) ||
        (broadMusOk && lowMidFlat < 0.24 && specCorr >= 0.84 && crest < 3.2) ||
        (subMusOk && bassTonal && crest < 3.0) ||
        (broadMusOk &&
          this.corrEma >= 0.885 &&
          specCorr >= 0.88 &&
          this.warmupHops >= 4 &&
          crest < 2.9 &&
          jump < 1.8) ||
        (this.acEma >= 0.56 &&
          this.flatEma < 0.42 &&
          this.corrEma >= 0.84 &&
          duty > 0.45 &&
          crest < 2.6 &&
          jump < 1.8));

    if (sigRes) {
      this.pushMus(musicFrame ? 1 : 0);
    }
    const mCtx = this.getMusCtx();

    if (musicFrame) {
      const delta =
        tonal >= 0.30 || acR >= 0.62 || lowMidFlat < 0.16 || bassTonal || this.corrEma >= 0.89
          ? 0.22
          : 0.12;
      this.musicBed = Math.min(1.0, this.musicBed + delta);
    } else if (mCtx >= 0.26) {
      this.musicBed = Math.max(0.65, this.musicBed - 0.015);
    } else {
      this.musicBed = Math.max(0.0, this.musicBed - 0.07);
    }

    if (this.mode === 'off') {
      this.sfxBed = 0;
      this.sustainedStreak = 0;
      this.tailHoldHops = 0;
      this.isSustained = false;
      this.sfxHoldSub = 0;
      this.sfxRestoreTarget = 0.0;
      this.prevVerdict = this.verdict;
      this.verdict = 'music_wins';
      this.prevEr = er;
      return;
    }

    const musicContextLocked = this.musicBed >= 0.55 || mCtx >= 0.26;

    // 6. Engine 2: SfxEngine (Short + Resonant + Sustained Long-SFX + Long-Tail)
    const flatThr = this.mode === 'extended' ? 0.45 : 0.46;
    const acCap = lowMidFlat >= 0.36 && this.corrEma < 0.86 ? 0.60 : 0.50;
    const broadbandSfx =
      sigRes &&
      this.warmupHops >= 2 &&
      lowMidFlat >= 0.33 &&
      this.corrEma < 0.875 &&
      ((inbandFlat >= flatThr && acR < acCap && tonal < 0.22) ||
        (inbandFlat >= flatThr + 0.08 && tonal < 0.28));
    const isolatedResonant =
      this.dutyLen >= 25 && duty < 0.22 && crest >= 2.35 && jump >= 2.0;
    const isoTail = this.dutyLen >= 25 && duty < 0.22;
    const nonMusicOnset =
      (crest >= 2.35 && lowMidFlat >= 0.33) ||
      (inbandFlat >= flatThr && lowMidFlat >= 0.33 && acR < acCap);
    const transientSfx =
      sigRes &&
      this.warmupHops >= 2 &&
      (jump >= 1.80 || crest >= 2.35 || flux >= 0.36) &&
      (tonal < 0.24 || specCorr < 0.68 || isolatedResonant) &&
      (nonMusicOnset || isolatedResonant) &&
      (!musicFrame || isolatedResonant);

    const sustainedFrame =
      sigRes &&
      !musicFrame &&
      !musicContextLocked &&
      this.warmupHops >= 3 &&
      lowMidFlat >= 0.34 &&
      this.corrEma < 0.87 &&
      (broadbandSfx ||
        (inbandFlat >= flatThr - 0.04 &&
          this.flatEma >= flatThr - 0.02 &&
          this.tonalEma < 0.16 &&
          this.acEma < 0.55));

    if (sustainedFrame) {
      this.sustainedStreak = Math.min(50, this.sustainedStreak + 1);
      if (this.sustainedStreak >= 2) {
        this.sfxBed = Math.min(1.0, this.sfxBed + 0.18);
      }
    } else if (musicFrame || musicContextLocked || lowMidFlat < 0.25 || this.corrEma >= 0.89) {
      this.sustainedStreak = 0;
      this.sfxBed = Math.max(0.0, this.sfxBed - 0.35);
    } else {
      this.sustainedStreak = 0;
      this.sfxBed = Math.max(0.0, this.sfxBed - 0.05);
    }

    const maxTail = this.mode === 'extended' ? 100 : 45;
    if (transientSfx && !musicContextLocked) {
      this.tailHoldHops = Math.max(this.tailHoldHops, maxTail);
    } else if (this.tailHoldHops > 0) {
      if (musicFrame || musicContextLocked || lowMidFlat < 0.25 || this.corrEma >= 0.89) {
        this.tailHoldHops = 0;
      } else if (
        er >= 0.0035 &&
        rf >= 0.22 &&
        (lowMidFlat >= 0.33 || isoTail) &&
        (inbandFlat >= 0.38 || er <= this.prevEr * 1.18)
      ) {
        if (
          this.mode === 'extended' &&
          inbandFlat >= 0.42 &&
          lowMidFlat >= 0.35 &&
          this.corrEma < 0.86
        ) {
          this.tailHoldHops = Math.max(this.tailHoldHops - 1, 20);
        } else {
          this.tailHoldHops -= 1;
        }
      } else {
        this.tailHoldHops = Math.max(0, this.tailHoldHops - 4);
      }
    }

    const sustainedActive =
      this.sfxBed >= (this.mode === 'extended' ? 0.30 : 0.50) &&
      !musicContextLocked &&
      !musicFrame &&
      er >= 0.0035 &&
      rf >= 0.22;
    const tailActive =
      this.tailHoldHops > 0 &&
      !musicContextLocked &&
      !musicFrame &&
      er >= 0.0035 &&
      rf >= 0.22 &&
      (lowMidFlat >= 0.32 || isoTail);

    // 7. Consensus Arbiter
    let nextVerdict: ConsensusVerdict = 'music_wins';
    let targetRestore = 0.0;
    this.isSustained = false;

    if (
      (sustainedActive || tailActive || broadbandSfx || transientSfx) &&
      ((!musicContextLocked && !musicFrame) || (this.musicBed < 0.70 && isolatedResonant))
    ) {
      nextVerdict = 'sfx_veto_restore';
      targetRestore = 0.92;
      if (sustainedActive || tailActive) {
        this.isSustained = true;
      }
    } else if (musicFrame) {
      this.sfxHoldSub = 0;
    } else if (
      musicContextLocked &&
      broadbandSfx &&
      lowMidFlat >= 0.42 &&
      crest >= 3.4 &&
      jump >= 3.6 &&
      flux >= 0.45
    ) {
      nextVerdict = 'sfx_music_negotiating';
      targetRestore = clampRange((er - this.erBgEma) / (er + 1e-6), 0.0, 0.55);
    }

    if (nextVerdict === 'sfx_veto_restore' && this.prevVerdict !== 'sfx_veto_restore') {
      this.sfxProtectedCount += 1;
    }
    this.prevVerdict = nextVerdict;
    this.verdict = nextVerdict;

    if (targetRestore > this.sfxRestoreTarget) {
      this.sfxRestoreTarget = targetRestore;
    } else if (this.sfxHoldSub > 0) {
      this.sfxHoldSub -= 1;
    } else {
      this.sfxRestoreTarget = targetRestore;
    }
    this.prevEr = er;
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

  private pushMus(val: number): void {
    if (this.musLen < MUS_WIN) {
      this.musRing[this.musIdx] = val;
      this.musSum += val;
      this.musLen += 1;
    } else {
      this.musSum -= this.musRing[this.musIdx];
      this.musRing[this.musIdx] = val;
      this.musSum += val;
    }
    this.musIdx = (this.musIdx + 1) % MUS_WIN;
  }

  private getMusCtx(): number {
    return this.musSum / Math.max(20, this.musLen);
  }
}
