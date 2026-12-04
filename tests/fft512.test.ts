import { describe, expect, it } from 'vitest';
import { createSqrtHannWindow, FFT_LEN_512, Fft512, FREQ_BINS_512 } from '../src/dsp/fft512';

describe('Fft512 & sqrt-Hann COLA window', () => {
  it('round-trips rfft -> irfft with < 1e-5 error and satisfies Parseval', () => {
    const fft = new Fft512();
    const input = new Float32Array(FFT_LEN_512);
    for (let i = 0; i < FFT_LEN_512; i++) {
      input[i] = 0.4 * Math.sin((2 * Math.PI * 17 * i) / FFT_LEN_512) + 0.25 * Math.cos((2 * Math.PI * 53 * i) / FFT_LEN_512);
    }

    const spec = new Float32Array(FREQ_BINS_512 * 2);
    const out = new Float32Array(FFT_LEN_512);
    fft.rfft(input, spec);
    fft.irfft(spec, out);

    let maxErr = 0;
    let timeEnergy = 0;
    for (let i = 0; i < FFT_LEN_512; i++) {
      maxErr = Math.max(maxErr, Math.abs(input[i] - out[i]));
      timeEnergy += input[i] * input[i];
    }
    expect(maxErr).toBeLessThan(1e-5);

    let freqEnergy = spec[0] * spec[0] + spec[256 * 2] * spec[256 * 2];
    for (let k = 1; k < 256; k++) {
      freqEnergy += 2 * (spec[k * 2] * spec[k * 2] + spec[k * 2 + 1] * spec[k * 2 + 1]);
    }
    expect(Math.abs(freqEnergy / FFT_LEN_512 - timeEnergy)).toBeLessThan(1e-3);
  });

  it('satisfies exact COLA overlap-add at 50% hop (256)', () => {
    const win = createSqrtHannWindow(FFT_LEN_512);
    for (let i = 0; i < 256; i++) {
      const sumSq = win[i] * win[i] + win[i + 256] * win[i + 256];
      expect(Math.abs(sumSq - 1.0)).toBeLessThan(1e-6);
    }
  });
});
