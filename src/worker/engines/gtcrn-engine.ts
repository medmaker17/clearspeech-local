import * as ort from 'onnxruntime-web';
import { createSqrtHannWindow, FFT_LEN_512, Fft512, FREQ_BINS_512 } from '../../dsp/fft512';
import { DualMonoTracker } from '../../dsp/dual-mono';
import type { EngineInitOptions, ExecutionBackend, HopResult, StreamingAudioEngine } from './types';

const CONV_SHAPE = [2, 1, 16, 16, 33];
const TRA_SHAPE = [2, 3, 1, 1, 16];
const INTER_SHAPE = [2, 1, 33, 16];

const CONV_LEN = 2 * 1 * 16 * 16 * 33;
const TRA_LEN = 2 * 3 * 1 * 1 * 16;
const INTER_LEN = 2 * 1 * 33 * 16;

class GtcrnChannelState {
  convCache: ort.Tensor;
  traCache: ort.Tensor;
  interCache: ort.Tensor;
  inBuf = new Float32Array(FFT_LEN_512);
  outBuf = new Float32Array(FFT_LEN_512);

  constructor() {
    this.convCache = new ort.Tensor('float32', new Float32Array(CONV_LEN), CONV_SHAPE);
    this.traCache = new ort.Tensor('float32', new Float32Array(TRA_LEN), TRA_SHAPE);
    this.interCache = new ort.Tensor('float32', new Float32Array(INTER_LEN), INTER_SHAPE);
  }

  reset(): void {
    this.convCache = new ort.Tensor('float32', new Float32Array(CONV_LEN), CONV_SHAPE);
    this.traCache = new ort.Tensor('float32', new Float32Array(TRA_LEN), TRA_SHAPE);
    this.interCache = new ort.Tensor('float32', new Float32Array(INTER_LEN), INTER_SHAPE);
    this.inBuf.fill(0);
    this.outBuf.fill(0);
  }

  copyFrom(other: GtcrnChannelState): void {
    this.convCache = new ort.Tensor('float32', new Float32Array(other.convCache.data as Float32Array), CONV_SHAPE);
    this.traCache = new ort.Tensor('float32', new Float32Array(other.traCache.data as Float32Array), TRA_SHAPE);
    this.interCache = new ort.Tensor('float32', new Float32Array(other.interCache.data as Float32Array), INTER_SHAPE);
    this.inBuf.set(other.inBuf);
    this.outBuf.set(other.outBuf);
  }
}

export class GtcrnEngine implements StreamingAudioEngine {
  readonly id = 'gtcrn' as const;
  readonly sampleRate = 16000;
  readonly hopSize = 256;
  readonly algorithmicDelaySamples = 256;
  readonly isStereoNative = false;

  activeBackend: ExecutionBackend = 'wasm';
  fallbackReason: string | null = null;

  private session: ort.InferenceSession | null = null;
  private readonly chL = new GtcrnChannelState();
  private readonly chR = new GtcrnChannelState();
  private readonly dualMono = new DualMonoTracker(16000, 2.5);
  private readonly fft = new Fft512();
  private readonly win = createSqrtHannWindow(FFT_LEN_512);

  private readonly windowed = new Float32Array(FFT_LEN_512);
  private readonly specRi = new Float32Array(FREQ_BINS_512 * 2);
  private readonly timeFrame = new Float32Array(FFT_LEN_512);
  private readonly outL = new Float32Array(256);
  private readonly outR = new Float32Array(256);

  async init(opts: EngineInitOptions): Promise<void> {
    ort.env.wasm.wasmPaths = opts.ortBaseUrl;
    ort.env.wasm.numThreads = 1;
    ort.env.wasm.simd = true;
    ort.env.wasm.proxy = false;

    const bytes = new Uint8Array(opts.modelBytes);
    if (opts.backend === 'webgpu') {
      // ORT-Web 1.24.3 WGSL ScatterND fails shader compilation on GTCRN; fall back cleanly to WASM SIMD (RTF ~0.09)
      this.fallbackReason = 'WebGPU ScatterND WGSL shader unsupported in ORT-Web; running WASM SIMD';
    } else {
      this.fallbackReason = null;
    }
    this.session = await ort.InferenceSession.create(bytes, {
      executionProviders: ['wasm'],
      graphOptimizationLevel: 'all',
      enableMemPattern: true,
      enableCpuMemArena: true,
      executionMode: 'sequential',
    });
    this.activeBackend = 'wasm';

    this.reset();
  }

  reset(): void {
    this.chL.reset();
    this.chR.reset();
    this.dualMono.reset();
  }

  private async runChannel(ch: GtcrnChannelState, hopIn: Float32Array, hopOut: Float32Array): Promise<void> {
    ch.inBuf.copyWithin(0, 256, 512);
    ch.inBuf.set(hopIn, 256);

    for (let i = 0; i < FFT_LEN_512; i++) {
      this.windowed[i] = ch.inBuf[i] * this.win[i];
    }
    this.fft.rfft(this.windowed, this.specRi);

    const out = await this.session!.run({
      mix: new ort.Tensor('float32', this.specRi, [1, FREQ_BINS_512, 1, 2]),
      conv_cache: ch.convCache,
      tra_cache: ch.traCache,
      inter_cache: ch.interCache,
    });

    const enh = out['enh'].data as Float32Array;
    ch.convCache = out['conv_cache_out'];
    ch.traCache = out['tra_cache_out'];
    ch.interCache = out['inter_cache_out'];

    this.fft.irfft(enh, this.timeFrame);
    for (let i = 0; i < FFT_LEN_512; i++) {
      ch.outBuf[i] += this.timeFrame[i] * this.win[i];
    }

    hopOut.set(ch.outBuf.subarray(0, 256));
    ch.outBuf.copyWithin(0, 256, 512);
    ch.outBuf.fill(0, 256, 512);
  }

  async processHop(left: Float32Array, right: Float32Array): Promise<HopResult> {
    if (!this.session) throw new Error('GtcrnEngine not initialized');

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
