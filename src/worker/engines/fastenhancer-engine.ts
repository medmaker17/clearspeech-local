import * as ort from 'onnxruntime-web';
import { DualMonoTracker } from '../../dsp/dual-mono';
import type { EngineInitOptions, ExecutionBackend, HopResult, StreamingAudioEngine } from './types';

export type FastEnhancerVariant = 'fastenhancer' | 'fastenhancer_t' | 'fastenhancer_m';

interface CacheSpec {
  inName: string;
  outName: string;
  shape: number[];
  size: number;
}

interface VariantConfig {
  hopSize: number;
  algorithmicDelaySamples: number;
  caches: CacheSpec[];
}

const VARIANT_CONFIGS: Record<FastEnhancerVariant, VariantConfig> = {
  fastenhancer: {
    hopSize: 512,
    algorithmicDelaySamples: 512,
    caches: [
      { inName: 'cache_in_0', outName: 'cache_out_0', shape: [1, 512], size: 512 },
      { inName: 'cache_in_1', outName: 'cache_out_1', shape: [1, 512], size: 512 },
      { inName: 'cache_in_2', outName: 'cache_out_2', shape: [1, 48, 48], size: 48 * 48 },
      { inName: 'cache_in_3', outName: 'cache_out_3', shape: [1, 48, 48], size: 48 * 48 },
      { inName: 'cache_in_4', outName: 'cache_out_4', shape: [1, 48, 48], size: 48 * 48 },
    ],
  },
  fastenhancer_t: {
    hopSize: 512,
    algorithmicDelaySamples: 512,
    caches: [
      { inName: 'cache_in_0', outName: 'cache_out_0', shape: [1, 512], size: 512 },
      { inName: 'cache_in_1', outName: 'cache_out_1', shape: [1, 512], size: 512 },
      { inName: 'cache_in_2', outName: 'cache_out_2', shape: [1, 24, 20], size: 24 * 20 },
      { inName: 'cache_in_3', outName: 'cache_out_3', shape: [1, 24, 20], size: 24 * 20 },
    ],
  },
  fastenhancer_m: {
    hopSize: 320,
    algorithmicDelaySamples: 704,
    caches: [
      { inName: 'cache_in_0', outName: 'cache_out_0', shape: [1, 704], size: 704 },
      { inName: 'cache_in_1', outName: 'cache_out_1', shape: [1, 704], size: 704 },
      { inName: 'cache_in_2', outName: 'cache_out_2', shape: [1, 72, 72], size: 72 * 72 },
      { inName: 'cache_in_3', outName: 'cache_out_3', shape: [1, 72, 72], size: 72 * 72 },
      { inName: 'cache_in_4', outName: 'cache_out_4', shape: [1, 72, 72], size: 72 * 72 },
      { inName: 'cache_in_5', outName: 'cache_out_5', shape: [1, 72, 72], size: 72 * 72 },
    ],
  },
};

export class FastEnhancerEngine implements StreamingAudioEngine {
  readonly id: FastEnhancerVariant;
  readonly sampleRate = 48000;
  readonly hopSize: number;
  readonly algorithmicDelaySamples: number;
  readonly isStereoNative = false;

  activeBackend: ExecutionBackend = 'wasm';
  fallbackReason: string | null = null;

  private readonly cacheSpecs: CacheSpec[];
  private session: ort.InferenceSession | null = null;
  private cachesL: ort.Tensor[] = [];
  private cachesR: ort.Tensor[] = [];
  private readonly dualMono = new DualMonoTracker(48000, 2.5);
  private readonly outL: Float32Array;
  private readonly outR: Float32Array;

  constructor(variant: FastEnhancerVariant = 'fastenhancer') {
    const cfg = VARIANT_CONFIGS[variant];
    this.id = variant;
    this.hopSize = cfg.hopSize;
    this.algorithmicDelaySamples = cfg.algorithmicDelaySamples;
    this.cacheSpecs = cfg.caches;
    this.outL = new Float32Array(this.hopSize);
    this.outR = new Float32Array(this.hopSize);
  }

  private createZeroCaches(): ort.Tensor[] {
    return this.cacheSpecs.map((c) => new ort.Tensor('float32', new Float32Array(c.size), c.shape));
  }

  private cloneCaches(src: ort.Tensor[]): ort.Tensor[] {
    return src.map(
      (t, idx) => new ort.Tensor('float32', new Float32Array(t.data as Float32Array), this.cacheSpecs[idx].shape)
    );
  }

  async init(opts: EngineInitOptions): Promise<void> {
    ort.env.wasm.wasmPaths = opts.ortBaseUrl;
    ort.env.wasm.numThreads = 1;
    ort.env.wasm.simd = true;
    ort.env.wasm.proxy = false;

    const bytes = new Uint8Array(opts.modelBytes);
    if (opts.backend === 'webgpu') {
      try {
        this.session = await ort.InferenceSession.create(bytes, {
          executionProviders: [{ name: 'webgpu', preferredLayout: 'NHWC' }, 'wasm'],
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

    this.reset();
  }

  reset(): void {
    this.cachesL = this.createZeroCaches();
    this.cachesR = this.createZeroCaches();
    this.dualMono.reset();
  }

  private async runChannel(caches: ort.Tensor[], hopIn: Float32Array, hopOut: Float32Array): Promise<void> {
    const feeds: Record<string, ort.Tensor> = {
      wav_in: new ort.Tensor('float32', hopIn, [1, this.hopSize]),
    };
    for (let i = 0; i < this.cacheSpecs.length; i++) {
      feeds[this.cacheSpecs[i].inName] = caches[i];
    }

    const out = await this.session!.run(feeds);
    hopOut.set(out['wav_out'].data as Float32Array);
    for (let i = 0; i < this.cacheSpecs.length; i++) {
      caches[i] = out[this.cacheSpecs[i].outName];
    }
  }

  async processHop(left: Float32Array, right: Float32Array): Promise<HopResult> {
    if (!this.session) throw new Error(`${this.id} not initialized`);

    const { runRight, syncRightFromLeft } = this.dualMono.step(left, right);
    if (syncRightFromLeft) {
      this.cachesR = this.cloneCaches(this.cachesL);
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
