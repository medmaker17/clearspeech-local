import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { extractDpdfNetMetaFromOnnx } from '../src/dsp/onnx-meta';

const ROOT = path.resolve(import.meta.dirname, '..');

describe('ONNX metadata protobuf parser', () => {
  it('extracts DPDFNet metadata from real ONNX bytes matching .meta.json', () => {
    const onnxPath = path.join(ROOT, 'models/permissive/dpdfnet2_48khz_hr.onnx');
    const metaPath = path.join(ROOT, 'models/permissive/dpdfnet2_48khz_hr.meta.json');
    const onnxBytes = new Uint8Array(fs.readFileSync(onnxPath));
    const expected = JSON.parse(fs.readFileSync(metaPath, 'utf8'));

    const parsed = extractDpdfNetMetaFromOnnx(onnxBytes);
    expect(parsed.state_size).toBe(expected.state_size);
    expect(parsed.erb_norm_state_size).toBe(expected.erb_norm_state_size);
    expect(parsed.spec_norm_state_size).toBe(expected.spec_norm_state_size);
    expect(parsed.erb_norm_init).toEqual(expected.erb_norm_init);
    expect(parsed.spec_norm_init).toEqual(expected.spec_norm_init);
  });

  it('throws on invalid bytes missing metadata', () => {
    expect(() => extractDpdfNetMetaFromOnnx(new Uint8Array([]))).toThrow('DPDFNET_ONNX_METADATA_MISSING');
  });
});
