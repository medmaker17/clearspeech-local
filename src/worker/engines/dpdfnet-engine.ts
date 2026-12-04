import * as ort from 'onnxruntime-web';
import { createVorbisWindow, FFT_LEN_960, Fft960, FREQ_BINS_960 } from '../../dsp/fft960';
import { extractDpdfNetMetaFromOnnx, type DpdfNetMeta } from '../../dsp/onnx-meta';
import { DualMonoTracker } from '../../dsp/dual-mono';
import type { EngineInitOptions, ExecutionBackend, HopResult, StreamingAudioEngine } from './types';

export type { DpdfNetMeta };
export type DpdfNetVariant = 'dpdfnet_hr' | 'dpdfnet8_hr';

class DpdfChannelState {
  state: Float32Array;
  inBuf = new Float32Array(FFT_LEN_960);
  outBuf = new Float32Array(FFT_LEN_960);

  constructor(initState: Float32Array) {
    this.state = new Float32Array(initState);
  }

  reset(initState: Float32Array): void {
    this.state.set(initState);
    this.inBuf.fill(0);
    this.outBuf.fill(0);
  }

  copyFrom(other: DpdfChannelState): void {
    this.state.set(other.state);
    this.inBuf.set(other.inBuf);
    this.outBuf.set(other.outBuf);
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
  private readonly dualMono = new DualMonoTracker(48000, 1.0);
  private readonly fft = new Fft960();
  private readonly win = createVorbisWindow(FFT_LEN_960);

  private readonly windowed = new Float32Array(FFT_LEN_960);
  private readonly specRi = new Float32Array(FREQ_BINS_960 * 2);
  private readonly timeFrame = new Float32Array(FFT_LEN_960);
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
    ch.inBuf.copyWithin(0, 480, 960);
    ch.inBuf.set(hopIn, 480);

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

    hopOut.set(ch.outBuf.subarray(0, 480));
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
