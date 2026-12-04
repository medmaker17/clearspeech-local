import * as ort from 'onnxruntime-web';
import { DualMonoTracker } from '../../dsp/dual-mono';
import type { EngineInitOptions, ExecutionBackend, HopResult, StreamingAudioEngine } from './types';

interface CacheSpec {
  inName: string;
  outName: string;
  shape: number[];
  size: number;
}

const CACHES: CacheSpec[] = [
  { inName: 'cache_in_0', outName: 'cache_out_0', shape: [1, 512], size: 512 },
  { inName: 'cache_in_1', outName: 'cache_out_1', shape: [1, 512], size: 512 },
  { inName: 'cache_in_2', outName: 'cache_out_2', shape: [1, 48, 48], size: 48 * 48 },
  { inName: 'cache_in_3', outName: 'cache_out_3', shape: [1, 48, 48], size: 48 * 48 },
  { inName: 'cache_in_4', outName: 'cache_out_4', shape: [1, 48, 48], size: 48 * 48 },
];

function createZeroCaches(): ort.Tensor[] {
  return CACHES.map((c) => new ort.Tensor('float32', new Float32Array(c.size), c.shape));
}

function cloneCaches(src: ort.Tensor[]): ort.Tensor[] {
  return src.map((t, idx) => new ort.Tensor('float32', new Float32Array(t.data as Float32Array), CACHES[idx].shape));
}

export class FastEnhancerEngine implements StreamingAudioEngine {
  readonly id = 'fastenhancer' as const;
  readonly sampleRate = 48000;
  readonly hopSize = 512;
  // Measured via scripts/measure_delays.py: n_fft - hop_size = 512 samples @ 48kHz
  readonly algorithmicDelaySamples = 512;
  readonly isStereoNative = false;

  activeBackend: ExecutionBackend = 'wasm';
  fallbackReason: string | null = null;

  private session: ort.InferenceSession | null = null;
  private cachesL: ort.Tensor[] = [];
  private cachesR: ort.Tensor[] = [];
  private readonly dualMono = new DualMonoTracker(48000, 1.0);
  private readonly outL = new Float32Array(512);
  private readonly outR = new Float32Array(512);

  async init(opts: EngineInitOptions): Promise<void> {
    ort.env.wasm.wasmPaths = opts.ortBaseUrl;
    ort.env.wasm.numThreads = 1;
    ort.env.wasm.simd = true;
    ort.env.wasm.proxy = false;

    const bytes = new Uint8Array(opts.modelBytes);
    if (opts.backend === 'webgpu') {
      try {
        this.session = await ort.InferenceSession.create(bytes, {
          executionProviders: ['webgpu'],
          graphOptimizationLevel: 'all',
        });
        this.activeBackend = 'webgpu';
        this.fallbackReason = null;
      } catch (err) {
        this.fallbackReason = `WebGPU init failed: ${err instanceof Error ? err.message : String(err)}`;
        this.session = await ort.InferenceSession.create(bytes, {
          executionProviders: ['wasm'],
          graphOptimizationLevel: 'all',
        });
        this.activeBackend = 'wasm';
      }
    } else {
      this.session = await ort.InferenceSession.create(bytes, {
        executionProviders: ['wasm'],
        graphOptimizationLevel: 'all',
      });
      this.activeBackend = 'wasm';
      this.fallbackReason = null;
    }

    this.reset();
  }

  reset(): void {
    this.cachesL = createZeroCaches();
    this.cachesR = createZeroCaches();
    this.dualMono.reset();
  }

  private async runChannel(caches: ort.Tensor[], hopIn: Float32Array, hopOut: Float32Array): Promise<void> {
    const feeds: Record<string, ort.Tensor> = {
      wav_in: new ort.Tensor('float32', hopIn, [1, 512]),
    };
    for (let i = 0; i < CACHES.length; i++) {
      feeds[CACHES[i].inName] = caches[i];
    }

    const out = await this.session!.run(feeds);
    hopOut.set(out['wav_out'].data as Float32Array);
    for (let i = 0; i < CACHES.length; i++) {
      caches[i] = out[CACHES[i].outName];
    }
  }

  async processHop(left: Float32Array, right: Float32Array): Promise<HopResult> {
    if (!this.session) throw new Error('FastEnhancerEngine not initialized');

    const { runRight, syncRightFromLeft } = this.dualMono.step(left, right);
    if (syncRightFromLeft) {
      this.cachesR = cloneCaches(this.cachesL);
    }

    const t0 = performance.now();
    await this.runChannel(this.cachesL, left, this.outL);
    if (runRight) {
      await this.runChannel(this.cachesR, right, this.outR);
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
    this.cachesL = [];
    this.cachesR = [];
  }
}
