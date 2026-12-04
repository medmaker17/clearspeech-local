export type ModelId =
  | 'stemgen_rt'
  | 'dpdfnet_hr'
  | 'dpdfnet8_hr'
  | 'fastenhancer'
  | 'fastenhancer_t'
  | 'fastenhancer_m'
  | 'gtcrn';

export type OptionalModelId = 'stemgen_rt' | 'fastenhancer_t' | 'fastenhancer_m' | 'gtcrn' | 'dpdfnet8_hr';

export interface ModelCatalogEntry {
  id: ModelId;
  bundled: boolean;
  requiresNcConsent: boolean;
  sampleRate: number;
  hopSize: number;
  algorithmicDelaySamples: number;
  bundledUrl?: string;
  bundledMetaUrl?: string;
  fileName: string;
  expectedSha256: string;
  maxBytes: number;
  sizeLabel: string;
  license: string;
  officialUrl: string;
  storageKey: string;
}

export const MODEL_CATALOG: Record<ModelId, ModelCatalogEntry> = {
  fastenhancer: {
    id: 'fastenhancer',
    bundled: true,
    requiresNcConsent: false,
    sampleRate: 48000,
    hopSize: 512,
    algorithmicDelaySamples: 512,
    bundledUrl: 'models/permissive/fastenhancer_s.onnx',
    fileName: 'fastenhancer_s.onnx',
    expectedSha256: 'f04ece2beed330da367264c54cedded62f65a117fbde5c005d3a88fc796d0ba3',
    maxBytes: 4 * 1024 * 1024,
    sizeLabel: '876 KB',
    license: 'MIT',
    officialUrl: 'https://github.com/aask1357/fastenhancer/releases/tag/onnx-48khz-v1',
    storageKey: 'fastenhancer',
  },
  dpdfnet_hr: {
    id: 'dpdfnet_hr',
    bundled: true,
    requiresNcConsent: false,
    sampleRate: 48000,
    hopSize: 480,
    algorithmicDelaySamples: 2400,
    bundledUrl: 'models/permissive/dpdfnet2_48khz_hr.onnx',
    bundledMetaUrl: 'models/permissive/dpdfnet2_48khz_hr.meta.json',
    fileName: 'dpdfnet2_48khz_hr.onnx',
    expectedSha256: '7f0575a5cec0ba4ffd8f8bd657e06d007e4ccdd955d76faab922b9d3291dc14b',
    maxBytes: 16 * 1024 * 1024,
    sizeLabel: '10.0 MB',
    license: 'Apache-2.0',
    officialUrl: 'https://huggingface.co/Ceva-IP/DPDFNet',
    storageKey: 'dpdfnet_hr',
  },
  fastenhancer_t: {
    id: 'fastenhancer_t',
    bundled: true,
    requiresNcConsent: false,
    sampleRate: 48000,
    hopSize: 512,
    algorithmicDelaySamples: 512,
    bundledUrl: 'models/permissive/fastenhancer_t.onnx',
    fileName: 'fastenhancer_t.onnx',
    expectedSha256: '1993a3f58ae95d959123b3d28779c2800e0f016d6f4e1177f1213144f301b89c',
    maxBytes: 2 * 1024 * 1024,
    sizeLabel: '148 KB',
    license: 'MIT',
    officialUrl:
      'https://github.com/aask1357/fastenhancer/releases/download/onnx-48khz-v1/fastenhancer_t.onnx',
    storageKey: 'fastenhancer_t',
  },
  fastenhancer_m: {
    id: 'fastenhancer_m',
    bundled: true,
    requiresNcConsent: false,
    sampleRate: 48000,
    hopSize: 320,
    algorithmicDelaySamples: 704,
    bundledUrl: 'models/permissive/fastenhancer_m.onnx',
    fileName: 'fastenhancer_m.onnx',
    expectedSha256: 'c7da800810b583f4734d757c6e14d235f3eec81476121b595743e5866b66efa2',
    maxBytes: 8 * 1024 * 1024,
    sizeLabel: '2.0 MB',
    license: 'MIT',
    officialUrl:
      'https://github.com/aask1357/fastenhancer/releases/download/onnx-48khz-v1/fastenhancer_m.onnx',
    storageKey: 'fastenhancer_m',
  },
  gtcrn: {
    id: 'gtcrn',
    bundled: true,
    requiresNcConsent: false,
    sampleRate: 16000,
    hopSize: 256,
    algorithmicDelaySamples: 256,
    bundledUrl: 'models/permissive/gtcrn_simple.onnx',
    fileName: 'gtcrn_simple.onnx',
    expectedSha256: 'b4718df6228e7bdf1a8a435cf98f838636eb2fd331acabf86ba87c5192ebcb87',
    maxBytes: 4 * 1024 * 1024,
    sizeLabel: '523 KB',
    license: 'MIT',
    officialUrl:
      'https://raw.githubusercontent.com/Xiaobin-Rong/gtcrn/main/stream/onnx_models/gtcrn_simple.onnx',
    storageKey: 'gtcrn',
  },
  dpdfnet8_hr: {
    id: 'dpdfnet8_hr',
    bundled: true,
    requiresNcConsent: false,
    sampleRate: 48000,
    hopSize: 480,
    algorithmicDelaySamples: 2400,
    bundledUrl: 'models/permissive/dpdfnet8_48khz_hr.onnx',
    bundledMetaUrl: 'models/permissive/dpdfnet8_48khz_hr.meta.json',
    fileName: 'dpdfnet8_48khz_hr.onnx',
    expectedSha256: '7b3afbb260a08fe9af3d16e3bda992971be1e7e951d1dee7c2d235f5c43f5631',
    maxBytes: 32 * 1024 * 1024,
    sizeLabel: '14.2 MB',
    license: 'Apache-2.0',
    officialUrl:
      'https://huggingface.co/Ceva-IP/DPDFNet/resolve/main/onnx/dpdfnet8_48khz_hr.onnx',
    storageKey: 'dpdfnet8_hr',
  },
  stemgen_rt: {
    id: 'stemgen_rt',
    bundled: false,
    requiresNcConsent: true,
    sampleRate: 44100,
    hopSize: 128,
    algorithmicDelaySamples: 128,
    bundledUrl: 'models/non-commercial/stemgen_rt_vocals.onnx',
    fileName: 'stemgen_rt_vocals.onnx',
    expectedSha256: '924e59ac14833483cefc870fbad11f2a048ad4903bac32139ae0285c039e835f',
    maxBytes: 32 * 1024 * 1024,
    sizeLabel: '10.6 MB',
    license: 'CC BY-NC-SA 4.0',
    officialUrl: 'https://github.com/sweetspotsoundsystem/stemgen-rt/releases/tag/v0.7.0',
    storageKey: 'stemgen_rt_vocals',
  },
};

export const ALL_MODEL_IDS: ModelId[] = [
  'dpdfnet_hr',
  'fastenhancer',
  'fastenhancer_t',
  'gtcrn',
  'fastenhancer_m',
  'dpdfnet8_hr',
  'stemgen_rt',
];

export const OPTIONAL_MODEL_IDS: OptionalModelId[] = [
  'stemgen_rt',
  'fastenhancer_t',
  'fastenhancer_m',
  'gtcrn',
  'dpdfnet8_hr',
];

export function isOptionalModelId(id: ModelId): id is OptionalModelId {
  return !MODEL_CATALOG[id].bundled;
}

export function computeWorkletHopSize(
  modelId: ModelId,
  contextSampleRate: number,
  backend: 'wasm' | 'webgpu' = 'wasm'
): number {
  const spec = MODEL_CATALOG[modelId];
  if (modelId === 'stemgen_rt' && contextSampleRate === 44100) {
    // 512 (4x128) for WebGPU GraphCapture; 256 (2x128) for WASM halves IPC rate with low latency
    return backend === 'webgpu' ? 512 : 256;
  }
  if (contextSampleRate === spec.sampleRate) {
    return spec.hopSize;
  }
  if (modelId === 'gtcrn' && contextSampleRate === 48000) {
    return 768;
  }
  return 512;
}
