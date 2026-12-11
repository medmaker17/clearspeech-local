import * as ort from 'onnxruntime-web';
import { createVorbisWindow, FFT_LEN_960, Fft960, FREQ_BINS_960 } from '../../dsp/fft960';
import { extractDpdfNetMetaFromOnnx, type DpdfNetMeta } from '../../dsp/onnx-meta';
import { DualMonoTracker } from '../../dsp/dual-mono';
import type { EngineInitOptions, ExecutionBackend, HopResult, StreamingAudioEngine } from './types';

export type { DpdfNetMeta };
export type DpdfNetVariant = 'dpdfnet_hr' | 'dpdfnet8_hr';

const AGC_TARGET_RMS = 0.09;
const AGC_ACTIVATE_ENV = 0.05;
const AGC_MIN_ENV = 0.012;
const AGC_MAX_GAIN = 6.0;
const AGC_DELAY_HOPS = 5; // Matches algorithmicDelaySamples = 2400 (5 * 480)

class DpdfChannelState {
  state: Float32Array;
  inBuf = new Float32Array(FFT_LEN_960);
  outBuf = new Float32Array(FFT_LEN_960);
  agcEnv = AGC_TARGET_RMS;
  gainRing = new Float32Array(AGC_DELAY_HOPS).fill(1.0);
  gainRingPos = 0;
  prevInvGain = 1.0;
  quietHops = 0;

  constructor(initState: Float32Array) {
    this.state = new Float32Array(initState);
  }

  reset(initState: Float32Array): void {
    this.state.set(initState);
    this.inBuf.fill(0);
    this.outBuf.fill(0);
    this.agcEnv = AGC_TARGET_RMS;
    this.gainRing.fill(1.0);
    this.gainRingPos = 0;
    this.prevInvGain = 1.0;
    this.quietHops = 0;
  }

  copyFrom(other: DpdfChannelState): void {
    this.state.set(other.state);
    this.inBuf.set(other.inBuf);
    this.outBuf.set(other.outBuf);
    this.agcEnv = other.agcEnv;
    this.gainRing.set(other.gainRing);
    this.gainRingPos = other.gainRingPos;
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
  private readonly dualMono = new DualMonoTracker(48000, 2.5);
  private readonly fft = new Fft960();
  private readonly win = createVorbisWindow(FFT_LEN_960);

  private readonly windowed = new Float32Array(FFT_LEN_960);
  private readonly specRi = new Float32Array(FREQ_BINS_960 * 2);
  private readonly timeFrame = new Float32Array(FFT_LEN_960);
  private readonly scaledHop = new Float32Array(480);
  private readonly outL = new Float32Array(480);
  private readonly outR = new Float32Array(480);

  private inSpecName = 'spec';
  private inStateName = 'state_in';
  private outSpecName = 'spec_e';
  private outStateName = 'state_out';

  constructor(variant: DpdfNetVariant = 'dpdfnet_hr') {
    this.id = variant;
  }

  async init(opts: EngineInitOptions): Promise<void> {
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

    const g =
      ch.agcEnv < AGC_ACTIVATE_ENV
        ? Math.max(1.0, Math.min(AGC_MAX_GAIN, AGC_TARGET_RMS / Math.max(ch.agcEnv, AGC_MIN_ENV)))
        : 1.0;
    for (let i = 0; i < 480; i++) {
      this.scaledHop[i] = hopIn[i] * g;
    }
    const gOut = ch.gainRing[ch.gainRingPos];
    ch.gainRing[ch.gainRingPos] = g;
    ch.gainRingPos = (ch.gainRingPos + 1) % AGC_DELAY_HOPS;

    ch.inBuf.copyWithin(0, 480, 960);
    ch.inBuf.set(this.scaledHop, 480);

    for (let i = 0; i < FFT_LEN_960; i++) {
      this.windowed[i] = ch.inBuf[i] * this.win[i];
    }
    this.fft.rfft(this.windowed, this.specRi);

    const out = await this.session!.run({
      [this.inSpecName]: new ort.Tensor('float32', this.specRi, [1, 1, FREQ_BINS_960, 2]),
      [this.inStateName]: new ort.Tensor('float32', ch.state, [ch.state.length]),
    });

    const specOut = out[this.outSpecName].data as Float32Array;
    ch.state.set(out[this.outStateName].data as Float32Array);

    this.fft.irfft(specOut, this.timeFrame);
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
