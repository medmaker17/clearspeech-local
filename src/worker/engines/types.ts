import type { MusicStrength } from '../../dsp/audio-options';
import type { ModelId, OptionalModelId } from '../model-catalog';

export type { ModelId, OptionalModelId };
export type ExecutionBackend = 'wasm' | 'webgpu';

export interface EngineInitOptions {
  modelBytes: ArrayBuffer;
  meta?: unknown;
  backend: ExecutionBackend;
  ortBaseUrl: string;
  contextSampleRate?: number;
  workletHopSize?: number;
  musicStrength?: MusicStrength;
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
  setMusicStrength?(strength: MusicStrength): void;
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
  effectiveAlgorithmicDelaySamples?: number;
  resampled?: boolean;
  avgInferMs: number;
  p95InferMs: number;
  rtf: number;
  dualMonoActive: boolean;
  totalHops: number;
  wasmProbeRtf?: number | null;
  webgpuProbeRtf?: number | null;
}
