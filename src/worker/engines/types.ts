export type ModelId = 'stemgen_rt' | 'dpdfnet_hr' | 'fastenhancer';
export type ExecutionBackend = 'wasm' | 'webgpu';

export interface EngineInitOptions {
  modelBytes: ArrayBuffer;
  meta?: unknown;
  backend: ExecutionBackend;
  ortBaseUrl: string;
}

export interface HopResult {
  left: Float32Array;
  right: Float32Array;
  inferenceMs: number;
  dualMonoDeduped: boolean;
}

export interface StreamingAudioEngine {
  readonly id: ModelId;
  readonly sampleRate: number;
  readonly hopSize: number;
  readonly algorithmicDelaySamples: number;
  readonly isStereoNative: boolean;
  readonly activeBackend: ExecutionBackend;
  readonly fallbackReason: string | null;

  init(opts: EngineInitOptions): Promise<void>;
  processHop(left: Float32Array, right: Float32Array): Promise<HopResult>;
  reset(): void;
  dispose(): Promise<void>;
}

export interface WorkerTelemetry {
  modelId: ModelId;
  requestedBackend: ExecutionBackend;
  activeBackend: ExecutionBackend;
  fallbackReason: string | null;
  sampleRate: number;
  hopSize: number;
  algorithmicDelaySamples: number;
  avgInferMs: number;
  p95InferMs: number;
  rtf: number;
  dualMonoActive: boolean;
  totalHops: number;
}
