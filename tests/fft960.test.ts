import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createVorbisWindow, FFT_LEN_960, Fft960, FREQ_BINS_960 } from '../src/dsp/fft960';

describe('Fft960 and Vorbis COLA window', () => {
  it('satisfies Vorbis 50% overlap-add COLA property w[n]^2 + w[n+480]^2 == 1', () => {
    const w = createVorbisWindow(FFT_LEN_960);
    let maxErr = 0;
    for (let i = 0; i < 480; i++) {
      const s = w[i] * w[i] + w[i + 480] * w[i + 480];
      maxErr = Math.max(maxErr, Math.abs(s - 1.0));
    }
    expect(maxErr).toBeLessThan(1e-6);
  });

  it('matches numpy.fft.rfft and round-trips rfft -> irfft to < 1e-5', () => {
    const fft = new Fft960();
    const x = new Float32Array(FFT_LEN_960);
    for (let i = 0; i < FFT_LEN_960; i++) {
      x[i] = Math.sin((2 * Math.PI * 17 * i) / 960) * 0.6 + Math.cos((2 * Math.PI * 123 * i) / 960) * 0.35;
    }

    const spec = new Float32Array(FREQ_BINS_960 * 2);
    fft.rfft(x, spec);

    const recon = new Float32Array(FFT_LEN_960);
    fft.irfft(spec, recon);

    let maxRoundTripErr = 0;
    for (let i = 0; i < FFT_LEN_960; i++) {
      maxRoundTripErr = Math.max(maxRoundTripErr, Math.abs(x[i] - recon[i]));
    }
    expect(maxRoundTripErr).toBeLessThan(1e-5);

    // Cross-check against Python numpy.fft.rfft
    const pyScript = `
import json, numpy as np
x = np.array([np.sin(2*np.pi*17*i/960)*0.6 + np.cos(2*np.pi*123*i/960)*0.35 for i in range(960)], dtype=np.float32)
r = np.fft.rfft(x, n=960)
print(json.dumps({"re": r.real.tolist(), "im": r.imag.tolist()}))
`;
    let refRaw: string;
    try {
      refRaw = execFileSync('uv', ['run', '--offline', '--with', 'numpy', 'python3', '-c', pyScript], {
        encoding: 'utf8',
      });
    } catch {
      refRaw = execFileSync('uv', ['run', '--with', 'numpy', 'python3', '-c', pyScript], {
        encoding: 'utf8',
      });
    }
    const ref = JSON.parse(refRaw) as { re: number[]; im: number[] };

    let maxFftErr = 0;
    for (let k = 0; k < FREQ_BINS_960; k++) {
      maxFftErr = Math.max(
        maxFftErr,
        Math.abs(spec[k * 2] - ref.re[k]),
        Math.abs(spec[k * 2 + 1] - ref.im[k])
      );
    }
    expect(maxFftErr).toBeLessThan(1e-3);
  });
});
