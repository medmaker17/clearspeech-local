/**
 * Exact Radix-2 Real FFT / Inverse Real FFT for N = 512
 * and sqrt-Hann periodic COLA window matching Xiaobin-Rong/gtcrn.
 *
 * Precomputes twiddle tables and uses reusable Float64 scratch buffers
 * (zero heap allocation per frame).
 */

export const FFT_LEN_512 = 512;
export const FREQ_BINS_512 = 257; // 512 / 2 + 1

export function createSqrtHannWindow(winLen = FFT_LEN_512): Float32Array {
  const win = new Float32Array(winLen);
  for (let i = 0; i < winLen; i++) {
    const hann = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / winLen);
    win[i] = Math.sqrt(Math.max(0, hann));
  }
  return win;
}

export class Fft512 {
  private readonly N = FFT_LEN_512;
  private readonly re = new Float64Array(FFT_LEN_512);
  private readonly im = new Float64Array(FFT_LEN_512);
  private readonly bitRev = new Uint16Array(FFT_LEN_512);
  private readonly twCos = new Float64Array(FFT_LEN_512 / 2);
  private readonly twSin = new Float64Array(FFT_LEN_512 / 2);

  constructor() {
    for (let i = 0; i < this.N; i++) {
      let rev = 0;
      for (let b = 0; b < 9; b++) {
        rev = (rev << 1) | ((i >> b) & 1);
      }
      this.bitRev[i] = rev;
    }
    for (let k = 0; k < this.N / 2; k++) {
      const angle = (-2 * Math.PI * k) / this.N;
      this.twCos[k] = Math.cos(angle);
      this.twSin[k] = Math.sin(angle);
    }
  }

  /**
   * Forward real FFT: 512 real samples -> 257 interleaved (re, im) float32 pairs.
   */
  rfft(input: Float32Array, outSpecRi: Float32Array): void {
    for (let i = 0; i < this.N; i++) {
      this.re[i] = input[i];
      this.im[i] = 0;
    }
    this.fftComplex(false);
    for (let k = 0; k < FREQ_BINS_512; k++) {
      outSpecRi[k * 2] = this.re[k];
      outSpecRi[k * 2 + 1] = this.im[k];
    }
  }

  /**
   * Inverse real FFT: 257 interleaved (re, im) float32 pairs -> 512 real samples (1/N scaled).
   */
  irfft(inSpecRi: Float32Array, outReal: Float32Array): void {
    this.re[0] = inSpecRi[0];
    this.im[0] = 0;
    this.re[256] = inSpecRi[256 * 2];
    this.im[256] = 0;
    for (let k = 1; k < 256; k++) {
      const r = inSpecRi[k * 2];
      const im = inSpecRi[k * 2 + 1];
      this.re[k] = r;
      this.im[k] = im;
      this.re[this.N - k] = r;
      this.im[this.N - k] = -im;
    }
    this.fftComplex(true);
    const invN = 1 / this.N;
    for (let i = 0; i < this.N; i++) {
      outReal[i] = this.re[i] * invN;
    }
  }

  private fftComplex(inverse: boolean): void {
    const N = this.N;
    for (let i = 0; i < N; i++) {
      const j = this.bitRev[i];
      if (i < j) {
        const tr = this.re[i];
        const ti = this.im[i];
        this.re[i] = this.re[j];
        this.im[i] = this.im[j];
        this.re[j] = tr;
        this.im[j] = ti;
      }
    }

    const sign = inverse ? -1 : 1;
    for (let size = 2; size <= N; size <<= 1) {
      const half = size >> 1;
      const step = N / size;
      for (let start = 0; start < N; start += size) {
        for (let k = 0; k < half; k++) {
          const twIdx = k * step;
          const wr = this.twCos[twIdx];
          const wi = sign * this.twSin[twIdx];
          const evenIdx = start + k;
          const oddIdx = evenIdx + half;
          const or = this.re[oddIdx];
          const oi = this.im[oddIdx];
          const tr = wr * or - wi * oi;
          const ti = wr * oi + wi * or;
          this.re[oddIdx] = this.re[evenIdx] - tr;
          this.im[oddIdx] = this.im[evenIdx] - ti;
          this.re[evenIdx] += tr;
          this.im[evenIdx] += ti;
        }
      }
    }
  }
}
