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

const MAX_PIPELINE_HOPS = 4;
const GPU_BUF_MAP_READ = 0x0001;
const GPU_BUF_COPY_SRC = 0x0004;
const GPU_BUF_COPY_DST = 0x0008;
const GPU_BUF_STORAGE = 0x0080;

interface WebGpuBuffer {
  readonly size: number;
  readonly mapState: 'unmapped' | 'pending' | 'mapped';
  destroy(): void;
  mapAsync(mode: number, offset?: number, size?: number): Promise<void>;
  getMappedRange(offset?: number, size?: number): ArrayBuffer;
  unmap(): void;
}

interface WebGpuEncoder {
  copyBufferToBuffer(
    src: WebGpuBuffer,
    srcOffset: number,
    dst: WebGpuBuffer,
    dstOffset: number,
    size: number
  ): void;
  finish(): unknown;
}

interface WebGpuDevice {
  createBuffer(desc: { size: number; usage: number }): WebGpuBuffer;
  createCommandEncoder(): WebGpuEncoder;
  queue: {
    writeBuffer(buf: WebGpuBuffer, offset: number, data: BufferSource): void;
    submit(cmds: unknown[]): void;
  };
}

interface GpuGraphState {
  device: WebGpuDevice;
  inBufs: Record<string, WebGpuBuffer>;
  outBufs: Record<string, WebGpuBuffer>;
  readBuf: WebGpuBuffer;
  feeds: Record<string, ort.Tensor>;
  fetches: Record<string, ort.Tensor>;
  stateByteSizes: Record<string, number>;
}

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
  private gpuState: GpuGraphState | null = null;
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
        // Primary fast WebGPU path: GraphCapture + persistent GPU-resident state buffers
        this.session = await ort.InferenceSession.create(bytes, {
          executionProviders: ['webgpu'],
          graphOptimizationLevel: 'all',
          preferredOutputLocation: 'gpu-buffer',
          enableGraphCapture: true,
        });
        this.vocalsOutName = this.session.outputNames[0];
        this.gpuState = this.createGpuGraphState(this.vocalsOutName);
        this.activeBackend = 'webgpu';
        this.fallbackReason = null;
      } catch (graphCapErr) {
        try {
          if (this.session) {
            await this.session.release();
            this.session = null;
          }
          this.destroyGpuGraphState();
          // Secondary WebGPU path without GraphCapture
          this.session = await ort.InferenceSession.create(bytes, {
            executionProviders: ['webgpu'],
            graphOptimizationLevel: 'all',
          });
          this.vocalsOutName = this.session.outputNames[0];
          this.activeBackend = 'webgpu';
          this.fallbackReason = `WebGPU GraphCapture unavailable: ${
            graphCapErr instanceof Error ? graphCapErr.message : String(graphCapErr)
          }`;
        } catch (err) {
          this.destroyGpuGraphState();
          this.fallbackReason = `WebGPU init failed: ${err instanceof Error ? err.message : String(err)}`;
          this.session = await ort.InferenceSession.create(bytes, {
            executionProviders: ['wasm'],
            graphOptimizationLevel: 'all',
            enableMemPattern: true,
            enableCpuMemArena: true,
            executionMode: 'sequential',
          });
          this.vocalsOutName = this.session.outputNames[0];
          this.activeBackend = 'wasm';
        }
      }
    } else {
      this.session = await ort.InferenceSession.create(bytes, {
        executionProviders: ['wasm'],
        graphOptimizationLevel: 'all',
        enableMemPattern: true,
        enableCpuMemArena: true,
        executionMode: 'sequential',
      });
      this.vocalsOutName = this.session.outputNames[0];
      this.activeBackend = 'wasm';
      this.fallbackReason = null;
    }

    this.reset();
  }

  private createGpuGraphState(vocalsOutName: string): GpuGraphState {
    const device = (ort.env as unknown as { webgpu?: { device?: WebGpuDevice } }).webgpu?.device;
    if (!device) {
      throw new Error('ORT WebGPU device handle unavailable');
    }

    const mkStorageBuf = (nFloats: number) =>
      device.createBuffer({
        size: Math.ceil((nFloats * 4) / 16) * 16,
        usage: GPU_BUF_STORAGE | GPU_BUF_COPY_SRC | GPU_BUF_COPY_DST,
      });

    const inBufs: Record<string, WebGpuBuffer> = { audio_chunk: mkStorageBuf(256) };
    const outBufs: Record<string, WebGpuBuffer> = { [vocalsOutName]: mkStorageBuf(256) };
    const feeds: Record<string, ort.Tensor> = {
      audio_chunk: ort.Tensor.fromGpuBuffer(inBufs.audio_chunk, {
        dataType: 'float32',
        dims: [1, 2, 128],
      }),
    };
    const fetches: Record<string, ort.Tensor> = {
      [vocalsOutName]: ort.Tensor.fromGpuBuffer(outBufs[vocalsOutName], {
        dataType: 'float32',
        dims: [1, 1, 2, 128],
      }),
    };
    const stateByteSizes: Record<string, number> = {};

    for (const name of STATE_NAMES) {
      const shape = STATE_SHAPES[name];
      const len = shape.reduce((a, b) => a * b, 1);
      stateByteSizes[name] = len * 4;
      inBufs[name] = mkStorageBuf(len);
      outBufs[`next_${name}`] = mkStorageBuf(len);
      feeds[name] = ort.Tensor.fromGpuBuffer(inBufs[name], { dataType: 'float32', dims: shape });
      fetches[`next_${name}`] = ort.Tensor.fromGpuBuffer(outBufs[`next_${name}`], {
        dataType: 'float32',
        dims: shape,
      });
    }

    const readBuf = device.createBuffer({
      size: MAX_PIPELINE_HOPS * 256 * 4,
      usage: GPU_BUF_MAP_READ | GPU_BUF_COPY_DST,
    });

    return { device, inBufs, outBufs, readBuf, feeds, fetches, stateByteSizes };
  }

  private destroyGpuGraphState(): void {
    if (!this.gpuState) return;
    const gs = this.gpuState;
    this.gpuState = null;
    for (const b of Object.values(gs.inBufs)) {
      try {
        b.destroy();
      } catch {}
    }
    for (const b of Object.values(gs.outBufs)) {
      try {
        b.destroy();
      } catch {}
    }
    try {
      gs.readBuf.destroy();
    } catch {}
  }

  reset(): void {
    if (this.gpuState) {
      const { device, inBufs, stateByteSizes } = this.gpuState;
      for (const name of STATE_NAMES) {
        const zeros = new Uint8Array(stateByteSizes[name]);
        device.queue.writeBuffer(inBufs[name], 0, zeros);
      }
    }
    for (const name of STATE_NAMES) {
      const shape = STATE_SHAPES[name];
      const len = shape.reduce((a, b) => a * b, 1);
      this.states[name] = new ort.Tensor('float32', new Float32Array(len), shape);
    }
    this.isFirstHop = true;
  }

  async processHop(left: Float32Array, right: Float32Array): Promise<HopResult> {
    if (!this.session) throw new Error('StemgenEngine not initialized');

    const totalSamples = left.length;
    const subHops = Math.max(1, Math.floor(totalSamples / 128));
    if (this.outL.length !== totalSamples) {
      this.outL = new Float32Array(totalSamples);
      this.outR = new Float32Array(totalSamples);
    }

    const t0 = performance.now();

    if (this.gpuState && subHops <= MAX_PIPELINE_HOPS) {
      const gs = this.gpuState;
      for (let k = 0; k < subHops; k++) {
        const off = k * 128;
        this.audioChunkBuf.set(left.subarray(off, off + 128), 0);
        this.audioChunkBuf.set(right.subarray(off, off + 128), 128);
        gs.device.queue.writeBuffer(gs.inBufs.audio_chunk, 0, this.audioChunkBuf);

        await this.session.run(gs.feeds, gs.fetches);

        const enc = gs.device.createCommandEncoder();
        for (const name of STATE_NAMES) {
          enc.copyBufferToBuffer(
            gs.outBufs[`next_${name}`],
            0,
            gs.inBufs[name],
            0,
            gs.stateByteSizes[name]
          );
        }
        enc.copyBufferToBuffer(gs.outBufs[this.vocalsOutName], 0, gs.readBuf, k * 256 * 4, 256 * 4);
        gs.device.queue.submit([enc.finish()]);
      }

      await gs.readBuf.mapAsync(GPU_BUF_MAP_READ, 0, subHops * 256 * 4);
      const mapped = new Float32Array(gs.readBuf.getMappedRange(0, subHops * 256 * 4));
      for (let k = 0; k < subHops; k++) {
        const dstOff = k * 128;
        if (this.isFirstHop) {
          this.isFirstHop = false;
          this.outL.fill(0, dstOff, dstOff + 128);
          this.outR.fill(0, dstOff, dstOff + 128);
        } else {
          const srcOff = k * 256;
          this.outL.set(mapped.subarray(srcOff, srcOff + 128), dstOff);
          this.outR.set(mapped.subarray(srcOff + 128, srcOff + 256), dstOff);
        }
      }
      gs.readBuf.unmap();
    } else {
      for (let k = 0; k < subHops; k++) {
        const off = k * 128;
        this.audioChunkBuf.set(left.subarray(off, off + 128), 0);
        this.audioChunkBuf.set(right.subarray(off, off + 128), 128);

        const feeds: Record<string, ort.Tensor> = {
          audio_chunk: new ort.Tensor('float32', this.audioChunkBuf, [1, 2, 128]),
        };
        for (const name of STATE_NAMES) {
          feeds[name] = this.states[name];
        }

        const out = await this.session.run(feeds);
        for (const name of STATE_NAMES) {
          this.states[name] = out[`next_${name}`];
        }

        const data = out[this.vocalsOutName].data as Float32Array;
        if (this.isFirstHop) {
          this.isFirstHop = false;
          this.outL.fill(0, off, off + 128);
          this.outR.fill(0, off, off + 128);
        } else {
          this.outL.set(data.subarray(0, 128), off);
          this.outR.set(data.subarray(128, 256), off);
        }
      }
    }

    const inferenceMs = performance.now() - t0;

    return {
      left: this.outL,
      right: this.outR,
      inferenceMs,
      dualMonoDeduped: false,
    };
  }

  async dispose(): Promise<void> {
    this.destroyGpuGraphState();
    if (this.session) {
      await this.session.release();
      this.session = null;
    }
    this.states = {};
  }
}
