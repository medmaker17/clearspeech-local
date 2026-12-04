import { describe, expect, it } from 'vitest';
import {
  MAX_MODEL_BYTES,
  validateOptionalModelWeights,
  validateStemgenWeights,
} from '../src/worker/model-store';

describe('Model weight integrity validation', () => {
  it('rejects empty, oversized, and mismatched SHA-256 weight buffers', async () => {
    await expect(validateStemgenWeights(new ArrayBuffer(0))).rejects.toThrow('INVALID_WEIGHTS_SIZE');
    await expect(validateStemgenWeights(new ArrayBuffer(MAX_MODEL_BYTES + 1))).rejects.toThrow(
      'INVALID_WEIGHTS_SIZE'
    );
    await expect(validateStemgenWeights(new Uint8Array([1, 2, 3, 4]).buffer)).rejects.toThrow(
      'INVALID_WEIGHTS_SHA256'
    );
    await expect(
      validateOptionalModelWeights('gtcrn', new Uint8Array([1, 2, 3, 4]).buffer)
    ).rejects.toThrow('INVALID_WEIGHTS_SHA256');
    await expect(
      validateOptionalModelWeights('fastenhancer_t', new ArrayBuffer(0))
    ).rejects.toThrow('INVALID_WEIGHTS_SIZE');
  });
});
