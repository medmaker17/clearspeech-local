import * as ort from 'onnxruntime-web';
import type { EngineInitOptions, ExecutionBackend, HopResult, StreamingAudioEngine } from './types';

const STATE_NAMES = [
  'vocals_audio_history',
  'vocals_local_hidden',
  'vocals_global_hidden',
  'vocals_spectral_numerator_tail',
] as const;

const STATE_SHAPES: Record<(typeof STATE_NAMES)[number], number[]> = {
  vocals_audio_history: [1, 2, 896],
  vocals_local_hidden: [2, 20, 96],
  vocals_global_hidden: [2, 1, 192],
  vocals_spectral_numerator_tail: [1, 1, 2, 128],
};

export class StemgenEngine implements StreamingAudioEngine {
  readonly id = 'stemgen_rt' as const;
  readonly sampleRate = 44100;
  readonly hopSize = 128;
  // Measured via scripts/measure_delays.py: output hop k aligns to input hop k-1 (128 samples @ 44.1kHz)
  readonly algorithmicDelaySamples = 128;
  readonly isStereoNative = true;

  activeBackend: ExecutionBackend = 'wasm';
  fallbackReason: string | null = null;

  private session: ort.InferenceSession | null = null;
  private states: Record<string, ort.Tensor> = {};
  private audioChunkBuf = new Float32Array(2 * 128);
  private outL = new Float32Array(128);
  private outR = new Float32Array(128);
  private isFirstHop = true;
  private vocalsOutName = '/vocals/Div_2_output_0';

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

    this.vocalsOutName = this.session.outputNames[0];
    this.reset();
  }

  reset(): void {
    for (const name of STATE_NAMES) {
      const shape = STATE_SHAPES[name];
      const len = shape.reduce((a, b) => a * b, 1);
      this.states[name] = new ort.Tensor('float32', new Float32Array(len), shape);
    }
    this.isFirstHop = true;
  }

  async processHop(left: Float32Array, right: Float32Array): Promise<HopResult> {
    if (!this.session) throw new Error('StemgenEngine not initialized');

    this.audioChunkBuf.set(left, 0);
    this.audioChunkBuf.set(right, 128);

    const feeds: Record<string, ort.Tensor> = {
      audio_chunk: new ort.Tensor('float32', this.audioChunkBuf, [1, 2, 128]),
    };
    for (const name of STATE_NAMES) {
      feeds[name] = this.states[name];
    }

    const t0 = performance.now();
    const out = await this.session.run(feeds);
    const inferenceMs = performance.now() - t0;

    for (const name of STATE_NAMES) {
      this.states[name] = out[`next_${name}`];
    }

    const vocTensor = out[this.vocalsOutName];
    const data = vocTensor.data as Float32Array;
    if (this.isFirstHop) {
      this.isFirstHop = false;
      this.outL.fill(0);
      this.outR.fill(0);
    } else {
      this.outL.set(data.subarray(0, 128));
      this.outR.set(data.subarray(128, 256));
    }

    return {
      left: this.outL,
      right: this.outR,
      inferenceMs,
      dualMonoDeduped: false,
    };
  }

  async dispose(): Promise<void> {
    if (this.session) {
      await this.session.release();
      this.session = null;
    }
    this.states = {};
  }
}
