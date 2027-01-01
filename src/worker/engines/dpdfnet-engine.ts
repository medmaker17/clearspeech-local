import * as ort from 'onnxruntime-web';
import { getMusicPostFilterParams, type MusicStrength } from '../../dsp/audio-options';
import { createVorbisWindow, FFT_LEN_960, Fft960, FREQ_BINS_960 } from '../../dsp/fft960';
import { extractDpdfNetMetaFromOnnx, type DpdfNetMeta } from '../../dsp/onnx-meta';
import { SpatialGuide } from '../../dsp/spatial';
import { DualMonoTracker } from '../../dsp/dual-mono';
import type { EngineInitOptions, ExecutionBackend, HopResult, StreamingAudioEngine } from './types';

export type { DpdfNetMeta };
export type DpdfNetVariant = 'dpdfnet_hr' | 'dpdfnet8_hr';

const AGC_TARGET_RMS = 0.09;
const AGC_KNEE_HIGH = 0.06;
const AGC_KNEE_LOW = 0.035;
const AGC_MIN_ENV = 0.012;
const AGC_MAX_GAIN = 6.0;
const AGC_DELAY_HOPS = 5; // Matches algorithmicDelaySamples = 2400 (5 * 480)
const SPEC_RING_LEN = 4;
const SPEC_STRIDE = FREQ_BINS_960 * 2;

class DpdfChannelState {
  state: Float32Array;
  inBuf = new Float32Array(FFT_LEN_960);
  outBuf = new Float32Array(FFT_LEN_960);
  specRing = new Float32Array(SPEC_RING_LEN * SPEC_STRIDE);
  specRingPos = 0;
  framesProcessed = 0;
  pfFrameEma = 0.0;
  pfSpeechEma = 0.0;
  agcEnv = AGC_TARGET_RMS;
  gainRing = new Float32Array(AGC_DELAY_HOPS).fill(1.0);
  gainRingPos = 0;
  prevInGain = 1.0;
  prevInvGain = 1.0;
  quietHops = 0;

  constructor(initState: Float32Array) {
    this.state = new Float32Array(initState);
  }

  reset(initState: Float32Array): void {
    this.state.set(initState);
    this.inBuf.fill(0);
    this.outBuf.fill(0);
    this.specRing.fill(0);
    this.specRingPos = 0;
    this.framesProcessed = 0;
    this.pfFrameEma = 0.0;
    this.pfSpeechEma = 0.0;
    this.agcEnv = AGC_TARGET_RMS;
    this.gainRing.fill(1.0);
    this.gainRingPos = 0;
    this.prevInGain = 1.0;
    this.prevInvGain = 1.0;
    this.quietHops = 0;
  }

  copyFrom(other: DpdfChannelState): void {
    this.state.set(other.state);
    this.inBuf.set(other.inBuf);
    this.outBuf.set(other.outBuf);
    this.specRing.set(other.specRing);
    this.specRingPos = other.specRingPos;
    this.framesProcessed = other.framesProcessed;
    this.pfFrameEma = other.pfFrameEma;
    this.pfSpeechEma = other.pfSpeechEma;
    this.agcEnv = other.agcEnv;
    this.gainRing.set(other.gainRing);
    this.gainRingPos = other.gainRingPos;
    this.prevInGain = other.prevInGain;
    this.prevInvGain = other.prevInvGain;
    this.quietHops = other.quietHops;
  }
}

export class DpdfNetEngine implements StreamingAudioEngine {
  readonly id: DpdfNetVariant;
  readonly sampleRate = 48000;
  readonly hopSize = 480;
  // Measured via scripts/measure_delays.py: 2400 samples (50.00 ms @ 48 kHz)
  readonly algorithmicDelaySamples = 2400;
  readonly isStereoNative = false;

  activeBackend: ExecutionBackend = 'wasm';
  fallbackReason: string | null = null;

  private session: ort.InferenceSession | null = null;
  private initState = new Float32Array(0);
  private chL!: DpdfChannelState;
  private chR!: DpdfChannelState;
  private readonly spatial = new SpatialGuide();
  private readonly dualMono = new DualMonoTracker(48000, 2.5);
  private readonly fft = new Fft960();
  private readonly win = createVorbisWindow(FFT_LEN_960);

  private readonly windowed = new Float32Array(FFT_LEN_960);
  private readonly specRi = new Float32Array(FREQ_BINS_960 * 2);
  private readonly specDel = new Float32Array(FREQ_BINS_960 * 2);
  private readonly specFiltered = new Float32Array(FREQ_BINS_960 * 2);
  private readonly pfMask = new Float64Array(FREQ_BINS_960);
  private readonly pfGBin = new Float64Array(FREQ_BINS_960);
  private readonly pfPOut = new Float64Array(FREQ_BINS_960);
  private readonly pfMagIn = new Float64Array(FREQ_BINS_960);
  private readonly pfMagOut = new Float64Array(FREQ_BINS_960);
  private readonly pfPresenceBell = new Float64Array(FREQ_BINS_960);
  private readonly pfTop6P = new Float64Array(6);
  private readonly pfTop6G = new Float64Array(6);
  private readonly pfTop4P = new Float64Array(4);
  private readonly pfTop4G = new Float64Array(4);
  private readonly timeFrame = new Float32Array(FFT_LEN_960);
  private readonly scaledHop = new Float32Array(480);
  private readonly outL = new Float32Array(480);
  private readonly outR = new Float32Array(480);
  private musicStrength: MusicStrength = 'balanced';

  private inSpecName = 'spec';
  private inStateName = 'state_in';
  private outSpecName = 'spec_e';
  private outStateName = 'state_out';

  constructor(variant: DpdfNetVariant = 'dpdfnet_hr') {
    this.id = variant;
    for (let k = 0; k < FREQ_BINS_960; k++) {
      const z = (k - 56.0) / 32.0;
      this.pfPresenceBell[k] = Math.exp(-0.5 * z * z);
    }
  }

  setMusicStrength(strength: MusicStrength): void {
    this.musicStrength = strength;
  }

  async init(opts: EngineInitOptions): Promise<void> {
    this.musicStrength = opts.musicStrength ?? 'balanced';
    const bytes = new Uint8Array(opts.modelBytes);
    const meta = (opts.meta as DpdfNetMeta | undefined) ?? extractDpdfNetMetaFromOnnx(bytes);
    if (!meta || !meta.state_size) {
      throw new Error('DpdfNetEngine requires metadata (state_size, erb_norm_init, spec_norm_init)');
    }

    this.initState = new Float32Array(meta.state_size);
    this.initState.set(meta.erb_norm_init, 0);
    this.initState.set(meta.spec_norm_init, meta.erb_norm_state_size);
    this.chL = new DpdfChannelState(this.initState);
    this.chR = new DpdfChannelState(this.initState);

    ort.env.wasm.wasmPaths = opts.ortBaseUrl;
    ort.env.wasm.numThreads = 1;
    ort.env.wasm.simd = true;
    ort.env.wasm.proxy = false;

    if (opts.backend === 'webgpu') {
      try {
        this.session = await ort.InferenceSession.create(bytes, {
          executionProviders: [{ name: 'webgpu', preferredLayout: 'NCHW' }, 'wasm'],
          graphOptimizationLevel: 'all',
        });
        this.activeBackend = 'webgpu';
        this.fallbackReason = null;
      } catch (err) {
        this.fallbackReason = `WebGPU init failed: ${err instanceof Error ? err.message : String(err)}`;
        this.session = await ort.InferenceSession.create(bytes, {
          executionProviders: ['wasm'],
          graphOptimizationLevel: 'all',
          enableMemPattern: true,
          enableCpuMemArena: true,
          executionMode: 'sequential',
        });
        this.activeBackend = 'wasm';
      }
    } else {
      this.session = await ort.InferenceSession.create(bytes, {
        executionProviders: ['wasm'],
        graphOptimizationLevel: 'all',
        enableMemPattern: true,
        enableCpuMemArena: true,
        executionMode: 'sequential',
      });
      this.activeBackend = 'wasm';
      this.fallbackReason = null;
    }

    this.inSpecName = this.session.inputNames[0];
    this.inStateName = this.session.inputNames[1];
    this.outSpecName = this.session.outputNames[0];
    this.outStateName = this.session.outputNames[1];
    this.reset();
  }

  reset(): void {
    this.chL?.reset(this.initState);
    this.chR?.reset(this.initState);
    this.dualMono.reset();
    this.spatial.reset();
  }

  private async runChannel(ch: DpdfChannelState, hopIn: Float32Array, hopOut: Float32Array): Promise<void> {
    let sumSq = 0;
    for (let i = 0; i < 480; i++) {
      const s = hopIn[i];
      sumSq += s * s;
    }
    const rms = Math.sqrt(sumSq / 480 + 1e-12);
    if (rms > 0.002) {
      const alpha = rms > ch.agcEnv ? 0.08 : 0.005;
      ch.agcEnv = (1 - alpha) * ch.agcEnv + alpha * rms;
    }
    if (rms < Math.max(0.004, ch.agcEnv * 0.05)) {
      ch.quietHops += 1;
      if (ch.quietHops >= 8) {
        const len = ch.state.length;
        for (let i = 0; i < len; i++) {
          ch.state[i] = 0.85 * ch.state[i] + 0.15 * this.initState[i];
        }
      }
    } else {
      ch.quietHops = 0;
    }

    let g = 1.0;
    if (ch.agcEnv < AGC_KNEE_HIGH) {
      const rawG = Math.max(1.0, Math.min(AGC_MAX_GAIN, AGC_TARGET_RMS / Math.max(ch.agcEnv, AGC_MIN_ENV)));
      const t = Math.max(0.0, Math.min(1.0, (AGC_KNEE_HIGH - ch.agcEnv) / (AGC_KNEE_HIGH - AGC_KNEE_LOW)));
      const knee = t * t * (3.0 - 2.0 * t);
      g = 1.0 + (rawG - 1.0) * knee;
    }
    const startIn = ch.prevInGain;
    const inStep = (g - startIn) / 480;
    for (let i = 0; i < 480; i++) {
      this.scaledHop[i] = hopIn[i] * (startIn + inStep * (i + 1));
    }
    ch.prevInGain = g;
    const gOut = ch.gainRing[ch.gainRingPos];
    ch.gainRing[ch.gainRingPos] = g;
    ch.gainRingPos = (ch.gainRingPos + 1) % AGC_DELAY_HOPS;

    ch.inBuf.copyWithin(0, 480, 960);
    ch.inBuf.set(this.scaledHop, 480);

    for (let i = 0; i < FFT_LEN_960; i++) {
      this.windowed[i] = ch.inBuf[i] * this.win[i];
    }
    this.fft.rfft(this.windowed, this.specRi);

    const ringOff = ch.specRingPos * SPEC_STRIDE;
    this.specDel.set(ch.specRing.subarray(ringOff, ringOff + SPEC_STRIDE));
    ch.specRing.set(this.specRi, ringOff);
    ch.specRingPos = (ch.specRingPos + 1) % SPEC_RING_LEN;

    const out = await this.session!.run({
      [this.inSpecName]: new ort.Tensor('float32', this.specRi, [1, 1, FREQ_BINS_960, 2]),
      [this.inStateName]: new ort.Tensor('float32', ch.state, [ch.state.length]),
    });

    const specOut = out[this.outSpecName].data as Float32Array;
    ch.state.set(out[this.outStateName].data as Float32Array);

    let specForIrfft = specOut;
    const pf = getMusicPostFilterParams(this.musicStrength);
    if (pf.pfStrength > 0 && ch.framesProcessed >= SPEC_RING_LEN) {
      this.specFiltered.set(specOut);
      let eInTot = 1e-12;
      let eOutTot = 0;
      for (let k = 0; k < FREQ_BINS_960; k++) {
        const iRe = this.specDel[k * 2];
        const iIm = this.specDel[k * 2 + 1];
        const oRe = this.specFiltered[k * 2];
        const oIm = this.specFiltered[k * 2 + 1];
        const pIn = iRe * iRe + iIm * iIm + 1e-12;
        const pOut = oRe * oRe + oIm * oIm;
        const magIn = Math.sqrt(pIn);
        const magOut = Math.sqrt(pOut + 1e-12);
        this.pfPOut[k] = pOut;
        this.pfMagIn[k] = magIn;
        this.pfMagOut[k] = magOut;
        this.pfGBin[k] = Math.min(1.0, magOut / (magIn + 1e-6));
        if (k >= 2 && k < 240) {
          eInTot += pIn;
          eOutTot += pOut;
        }
      }
      const frameSup = 1.0 - Math.min(1.0, Math.sqrt(eOutTot / eInTot));
      ch.pfFrameEma = 0.70 * ch.pfFrameEma + 0.30 * frameSup;
      const frameGate = Math.max(0, Math.min(1, (ch.pfFrameEma - 0.12) / 0.25));

      // Zero-allocation speech-presence detector distinguishing speech formants/harmonics
      // from sub-bass 808s and broadband music residuals.
      const poSub = this.pfPOut[1] + 0.35 * this.pfPOut[2];
      const subRms = Math.sqrt(poSub / (960.0 * 480.0) + 1e-12);
      let poSp = 0;
      for (let j = 0; j < 6; j++) {
        this.pfTop6P[j] = -1.0;
        this.pfTop6G[j] = 0.0;
      }
      for (let k = 4; k < 80; k++) {
        const p = this.pfPOut[k];
        poSp += p;
        let minIdx = 0;
        for (let j = 1; j < 6; j++) {
          if (this.pfTop6P[j] < this.pfTop6P[minIdx]) minIdx = j;
        }
        if (p > this.pfTop6P[minIdx]) {
          this.pfTop6P[minIdx] = p;
          this.pfTop6G[minIdx] = this.pfGBin[k];
        }
      }
      const spRms = Math.sqrt(poSp / (960.0 * 480.0) + 1e-12);
      let gTop6Sum = 0;
      for (let j = 0; j < 6; j++) gTop6Sum += this.pfTop6G[j];
      const gTop6 = gTop6Sum / 6.0;

      let logSum = 0;
      let linSum = 0;
      for (let k = 6; k < 80; k++) {
        const pp = this.pfPOut[k] + 1e-18;
        logSum += Math.log(pp);
        linSum += pp;
      }
      const gm = Math.exp(logSum / 74.0);
      const am = linSum / 74.0 + 1e-18;
      const sfmSp = Math.min(1.0, gm / am);
      const harmW = Math.max(0, Math.min(1, (0.42 - sfmSp) / 0.24));
      const notSub = Math.max(0, Math.min(1, (1.10 - subRms / (spRms + 1e-6)) / 0.40));
      const gEv = Math.max(0, Math.min(1, (gTop6 - 0.20) / 0.26));
      const eEv = Math.max(0, Math.min(1, (spRms - 0.009) / 0.016));
      const voicedSp = harmW * notSub * Math.max(gEv * (0.30 + 0.70 * eEv), eEv * 0.92);

      let hiEv = 0;
      if (ch.pfSpeechEma > 0.12) {
        let poHi = 0;
        for (let j = 0; j < 4; j++) {
          this.pfTop4P[j] = -1.0;
          this.pfTop4G[j] = 0.0;
        }
        for (let k = 60; k < 180; k++) {
          const p = this.pfPOut[k];
          poHi += p;
          let minIdx = 0;
          for (let j = 1; j < 4; j++) {
            if (this.pfTop4P[j] < this.pfTop4P[minIdx]) minIdx = j;
          }
          if (p > this.pfTop4P[minIdx]) {
            this.pfTop4P[minIdx] = p;
            this.pfTop4G[minIdx] = this.pfGBin[k];
          }
        }
        const hiRms = Math.sqrt(poHi / (960.0 * 480.0) + 1e-12);
        let gTop4Sum = 0;
        for (let j = 0; j < 4; j++) gTop4Sum += this.pfTop4G[j];
        const gTop4Hi = gTop4Sum / 4.0;
        hiEv =
          Math.max(0, Math.min(1, (gTop4Hi - 0.25) / 0.28)) *
          Math.max(0, Math.min(1, (hiRms - 0.002) / 0.005)) *
          0.85;
      }
      const instSp = Math.max(voicedSp, hiEv);
      if (instSp > ch.pfSpeechEma) {
        ch.pfSpeechEma = 0.25 * ch.pfSpeechEma + 0.75 * instSp;
      } else {
        ch.pfSpeechEma = 0.84 * ch.pfSpeechEma + 0.16 * instSp;
      }

      if (frameGate > 0) {
        const sp = ch.pfSpeechEma;
        const effThresh = pf.pfThresh * (1.0 - 0.65 * sp);
        const effStrength = pf.pfStrength * (1.0 - 0.68 * sp);
        const effHiBoost = 1.0 + (pf.pfHiBoost - 1.0) * (1.0 - sp);
        const spFloor = this.musicStrength === 'ultra' ? 0.24 : 0.34;
        const effFloor = pf.pfFloor + (spFloor - pf.pfFloor) * sp;
        const effGate = frameGate * (1.0 - 0.58 * sp);

        this.pfMask.fill(1.0);
        if (effGate > 1e-4 && effThresh > 1e-4) {
          for (let k = 0; k < FREQ_BINS_960; k++) {
            const gb = this.pfGBin[k];
            if (gb < effThresh) {
              const iRe = this.specDel[k * 2];
              const iIm = this.specDel[k * 2 + 1];
              const oRe = this.specFiltered[k * 2];
              const oIm = this.specFiltered[k * 2 + 1];
              const coh = (oRe * iRe + oIm * iIm) / (this.pfMagOut[k] * this.pfMagIn[k] + 1e-9);
              const cohPos = coh < 0 ? 0 : coh > 1 ? 1 : coh;
              const normG = Math.max(1e-4, Math.min(1.0, gb / effThresh));
              const bandW = k >= 12 && k < 65 ? effHiBoost : 1.0;
              const effExp = effStrength * (0.35 + 0.65 * cohPos) * bandW;
              const mPf = Math.max(effFloor, Math.pow(normG, effExp));
              this.pfMask[k] = 1.0 - effGate * (1.0 - mPf);
            }
          }
        }
        const doLift = sp > 0.05 && frameGate > 0.15;
        const liftAmt = doLift ? 0.15 * sp * frameGate * (1 + 0.25 * this.spatial.confidence) : 0.0;
        for (let k = 0; k < FREQ_BINS_960; k++) {
          const prev = k > 0 ? this.pfMask[k - 1] : this.pfMask[k];
          const cur = this.pfMask[k];
          const next = k + 1 < FREQ_BINS_960 ? this.pfMask[k + 1] : this.pfMask[k];
          const avg = 0.25 * prev + 0.5 * cur + 0.25 * next;
          let smoothM = sp > 0.05 ? avg + sp * (Math.max(avg, cur) - avg) : avg;
          if (doLift) {
            const binSp = Math.max(0, Math.min(1, (this.pfGBin[k] - effThresh) / 0.20));
            smoothM *= 1.0 + liftAmt * this.pfPresenceBell[k] * binSp;
          }
          this.specFiltered[k * 2] *= smoothM;
          this.specFiltered[k * 2 + 1] *= smoothM;
        }
        this.spatial.refine(this.specDel, this.specFiltered, this.pfPOut, this.pfGBin, sp, frameGate);
      }
      specForIrfft = this.specFiltered;
    }
    ch.framesProcessed += 1;

    this.fft.irfft(specForIrfft, this.timeFrame);
    for (let i = 0; i < FFT_LEN_960; i++) {
      ch.outBuf[i] += this.timeFrame[i] * this.win[i];
    }

    const invGain = 1.0 / gOut;
    const startInv = ch.prevInvGain;
    const invStep = (invGain - startInv) / 480;
    for (let i = 0; i < 480; i++) {
      hopOut[i] = ch.outBuf[i] * (startInv + invStep * (i + 1));
    }
    ch.prevInvGain = invGain;
    ch.outBuf.copyWithin(0, 480, 960);
    ch.outBuf.fill(0, 480, 960);
  }

  async processHop(left: Float32Array, right: Float32Array): Promise<HopResult> {
    if (!this.session) throw new Error(`${this.id} not initialized`);

    const { runRight, syncRightFromLeft } = this.dualMono.step(left, right);
    if (syncRightFromLeft) {
      this.chR.copyFrom(this.chL);
    }

    const t0 = performance.now();
    // Both delayed spectra must be read before runChannel overwrites either slot.
    if (runRight && this.musicStrength === 'balanced' &&
        this.chL.framesProcessed >= SPEC_RING_LEN && this.chR.framesProcessed >= SPEC_RING_LEN) {
      this.spatial.analyze(
        this.chL.specRing, this.chR.specRing,
        this.chL.specRingPos * SPEC_STRIDE, this.chR.specRingPos * SPEC_STRIDE
      );
    } else {
      this.spatial.reset();
    }
    await this.runChannel(this.chL, left, this.outL);
    if (runRight) {
      await this.runChannel(this.chR, right, this.outR);
    } else {
      this.outR.set(this.outL);
    }
    const inferenceMs = performance.now() - t0;

    return {
      left: this.outL,
      right: this.outR,
      inferenceMs,
      dualMonoDeduped: !runRight,
    };
  }

  async dispose(): Promise<void> {
    if (this.session) {
      await this.session.release();
      this.session = null;
    }
  }
}
