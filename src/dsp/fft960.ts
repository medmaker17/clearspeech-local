/**
 * Exact mixed-radix Real FFT / Inverse Real FFT for N = 960 (64 * 3 * 5)
 * and Vorbis COLA analysis/synthesis window matching Ceva-IP/DPDFNet.
 *
 * Uses precomputed twiddle factors and reusable scratch buffers (zero heap
 * allocation per frame).
 */

export const FFT_LEN_960 = 960;
export const FREQ_BINS_960 = 481; // 960 / 2 + 1

export function createVorbisWindow(winLen = FFT_LEN_960): Float32Array {
  const win = new Float32Array(winLen);
  const half = winLen / 2;
  for (let i = 0; i < winLen; i++) {
    const s = Math.sin((0.5 * Math.PI * (i + 0.5)) / half);
    win[i] = Math.sin(0.5 * Math.PI * s * s);
  }
  return win;
}

/**
 * Mixed-radix complex FFT of length 960 = 15 * 64 using:
 *   960 = 15 (3 * 5) x 64 (radix-2 DIT).
 * Computes X[k] = sum_{n=0}^{959} x[n] * exp(-i * 2*pi * k * n / 960)
 */
export class Fft960 {
  private readonly N = 960;
  // Scratch buffers
  private readonly re = new Float64Array(960);
  private readonly im = new Float64Array(960);
  private readonly tmpRe = new Float64Array(960);
  private readonly tmpIm = new Float64Array(960);

  // Scratch buffers for 15-point DFT (zero per-frame heap allocation)
  private readonly gRe = new Float64Array(15);
  private readonly gIm = new Float64Array(15);
  private readonly midRe = new Float64Array(15);
  private readonly midIm = new Float64Array(15);

  // Twiddles for W_15^(c * b) (c in 0..2, b in 0..4)
  private readonly tw15Cos = new Float64Array(15);
  private readonly tw15Sin = new Float64Array(15);

  // Twiddles for radix-64
  private readonly bitRev64 = new Uint8Array(64);
  private readonly tw64Cos = new Float64Array(64);
  private readonly tw64Sin = new Float64Array(64);

  // Twiddles for N = 15 * 64 combination: exp(-i * 2*pi * (r * n1) / 960)
  private readonly tw15x64Cos = new Float64Array(960);
  private readonly tw15x64Sin = new Float64Array(960);

  // Constants for radix-3 and radix-5
  private readonly cos2pi3 = Math.cos((2 * Math.PI) / 3);
  private readonly sin2pi3 = Math.sin((2 * Math.PI) / 3);
  private readonly cos2pi5 = Math.cos((2 * Math.PI) / 5);
  private readonly sin2pi5 = Math.sin((2 * Math.PI) / 5);
  private readonly cos4pi5 = Math.cos((4 * Math.PI) / 5);
  private readonly sin4pi5 = Math.sin((4 * Math.PI) / 5);

  constructor() {
    for (let i = 0; i < 64; i++) {
      let rev = 0;
      for (let b = 0; b < 6; b++) {
        rev = (rev << 1) | ((i >> b) & 1);
      }
      this.bitRev64[i] = rev;
      const angle = (-2 * Math.PI * i) / 64;
      this.tw64Cos[i] = Math.cos(angle);
      this.tw64Sin[i] = Math.sin(angle);
    }

    for (let k1 = 0; k1 < 15; k1++) {
      for (let k2 = 0; k2 < 64; k2++) {
        const angle = (-2 * Math.PI * k1 * k2) / 960;
        const idx = k1 * 64 + k2;
        this.tw15x64Cos[idx] = Math.cos(angle);
        this.tw15x64Sin[idx] = Math.sin(angle);
      }
    }

    for (let c = 0; c < 3; c++) {
      for (let b = 0; b < 5; b++) {
        const angle = (-2 * Math.PI * c * b) / 15;
        const idx = c * 5 + b;
        this.tw15Cos[idx] = Math.cos(angle);
        this.tw15Sin[idx] = Math.sin(angle);
      }
    }
  }

  /**
   * Forward real FFT: 960 real samples -> 481 interleaved (re, im) float32 pairs.
   */
  rfft(input: Float32Array, outSpecRi: Float32Array): void {
    const N = this.N;
    for (let i = 0; i < N; i++) {
      this.re[i] = input[i];
      this.im[i] = 0;
    }
    this.fftComplex(false);
    for (let k = 0; k < FREQ_BINS_960; k++) {
      outSpecRi[k * 2] = this.re[k];
      outSpecRi[k * 2 + 1] = this.im[k];
    }
  }

  /**
   * Inverse real FFT: 481 interleaved (re, im) float32 pairs -> 960 real samples.
   */
  irfft(inSpecRi: Float32Array, output: Float32Array): void {
    const N = this.N;
    this.re[0] = inSpecRi[0];
    this.im[0] = 0;
    for (let k = 1; k < N / 2; k++) {
      const r = inSpecRi[k * 2];
      const im = inSpecRi[k * 2 + 1];
      this.re[k] = r;
      this.im[k] = im;
      this.re[N - k] = r;
      this.im[N - k] = -im;
    }
    this.re[N / 2] = inSpecRi[(N / 2) * 2];
    this.im[N / 2] = 0;

    this.fftComplex(true);
    const invN = 1 / N;
    for (let i = 0; i < N; i++) {
      output[i] = this.re[i] * invN;
    }
  }

  /**
   * Cooley-Tukey 960 = 15 * 64 complex FFT in-place on (this.re, this.im).
   * n = 15 * n2 + n1 (n1 in 0..14, n2 in 0..63)
   * k = k1 + 15 * k2  (k1 in 0..14, k2 in 0..63)
   */
  private fftComplex(inverse: boolean): void {
    const sign = inverse ? -1 : 1; // twiddle angles are negative for forward, positive for inverse

    // Step 1: 64-point FFTs on each of the 15 strided columns (stride 15)
    for (let n1 = 0; n1 < 15; n1++) {
      // Bit-reversed copy of 64 elements into tmpRe/tmpIm at offset n1*64
      const base = n1 * 64;
      for (let i = 0; i < 64; i++) {
        const src = this.bitRev64[i] * 15 + n1;
        this.tmpRe[base + i] = this.re[src];
        this.tmpIm[base + i] = this.im[src];
      }
      // Radix-2 DIT stages for length 64
      for (let size = 2; size <= 64; size <<= 1) {
        const half = size >> 1;
        const step = 64 / size;
        for (let i = 0; i < 64; i += size) {
          for (let j = 0; j < half; j++) {
            const twIdx = j * step;
            const wr = this.tw64Cos[twIdx];
            const wi = sign * this.tw64Sin[twIdx];
            const p = base + i + j;
            const q = p + half;
            const qr = this.tmpRe[q];
            const qi = this.tmpIm[q];
            const tr = qr * wr - qi * wi;
            const ti = qr * wi + qi * wr;
            this.tmpRe[q] = this.tmpRe[p] - tr;
            this.tmpIm[q] = this.tmpIm[p] - ti;
            this.tmpRe[p] += tr;
            this.tmpIm[p] += ti;
          }
        }
      }
    }

    // Step 2: Multiply by twiddle W_960^(n1 * k2) and compute 15-point FFTs (3 x 5) for each k2 in 0..63
    const gRe = this.gRe;
    const gIm = this.gIm;
    const midRe = this.midRe;
    const midIm = this.midIm;
    for (let k2 = 0; k2 < 64; k2++) {
      // Gather 15 elements for this k2 with twiddle applied
      // Using 15 = 3 * 5: index n1 = 5*a + b (a in 0..2, b in 0..4)
      // First 5 FFTs of length 3 along a (stride 5)
      for (let n1 = 0; n1 < 15; n1++) {
        const idx = n1 * 64 + k2;
        const wr = this.tw15x64Cos[idx];
        const wi = sign * this.tw15x64Sin[idx];
        const xr = this.tmpRe[idx];
        const xi = this.tmpIm[idx];
        gRe[n1] = xr * wr - xi * wi;
        gIm[n1] = xr * wi + xi * wr;
      }

      // 5 x 3-point DFTs (for b = 0..4)
      const s3 = sign * this.sin2pi3;
      const c3 = this.cos2pi3;
      for (let b = 0; b < 5; b++) {
        const x0r = gRe[b], x0i = gIm[b];
        const x1r = gRe[5 + b], x1i = gIm[5 + b];
        const x2r = gRe[10 + b], x2i = gIm[10 + b];
        const t1r = x1r + x2r, t1i = x1i + x2i;
        const t2r = x1r - x2r, t2i = x1i - x2i;
        midRe[b] = x0r + t1r;
        midIm[b] = x0i + t1i;
        const m1r = x0r + c3 * t1r;
        const m1i = x0i + c3 * t1i;
        // -i * sin(2pi/3) * t2 = (+s3 * t2i, -s3 * t2r)
        midRe[5 + b] = m1r + s3 * t2i;
        midIm[5 + b] = m1i - s3 * t2r;
        midRe[10 + b] = m1r - s3 * t2i;
        midIm[10 + b] = m1i + s3 * t2r;
      }

      // Applying W_15^(b * c) between the 3-pt and 5-pt stages:
      const c5_1 = this.cos2pi5, s5_1 = sign * this.sin2pi5;
      const c5_2 = this.cos4pi5, s5_2 = sign * this.sin4pi5;

      for (let c = 0; c < 3; c++) {
        // Apply twiddle W_15^(b * c) for b = 0..4
        const yRe0 = midRe[c * 5];
        const yIm0 = midIm[c * 5];
        let yRe1 = midRe[c * 5 + 1], yIm1 = midIm[c * 5 + 1];
        let yRe2 = midRe[c * 5 + 2], yIm2 = midIm[c * 5 + 2];
        let yRe3 = midRe[c * 5 + 3], yIm3 = midIm[c * 5 + 3];
        let yRe4 = midRe[c * 5 + 4], yIm4 = midIm[c * 5 + 4];
        if (c > 0) {
          const base15 = c * 5;
          const w1r = this.tw15Cos[base15 + 1], w1i = sign * this.tw15Sin[base15 + 1];
          const w2r = this.tw15Cos[base15 + 2], w2i = sign * this.tw15Sin[base15 + 2];
          const w3r = this.tw15Cos[base15 + 3], w3i = sign * this.tw15Sin[base15 + 3];
          const w4r = this.tw15Cos[base15 + 4], w4i = sign * this.tw15Sin[base15 + 4];
          const t1r = yRe1 * w1r - yIm1 * w1i, t1i = yRe1 * w1i + yIm1 * w1r;
          const t2r = yRe2 * w2r - yIm2 * w2i, t2i = yRe2 * w2i + yIm2 * w2r;
          const t3r = yRe3 * w3r - yIm3 * w3i, t3i = yRe3 * w3i + yIm3 * w3r;
          const t4r = yRe4 * w4r - yIm4 * w4i, t4i = yRe4 * w4i + yIm4 * w4r;
          yRe1 = t1r; yIm1 = t1i;
          yRe2 = t2r; yIm2 = t2i;
          yRe3 = t3r; yIm3 = t3i;
          yRe4 = t4r; yIm4 = t4i;
        }

        // 5-point DFT for d = 0..4 -> k1 = c + 3*d, k = k1 + 15*k2
        const a14r = yRe1 + yRe4, a14i = yIm1 + yIm4;
        const d14r = yRe1 - yRe4, d14i = yIm1 - yIm4;
        const a23r = yRe2 + yRe3, a23i = yIm2 + yIm3;
        const d23r = yRe2 - yRe3, d23i = yIm2 - yIm3;

        const out0 = 64 * c + k2;
        this.re[out0] = yRe0 + a14r + a23r;
        this.im[out0] = yIm0 + a14i + a23i;

        const r1 = yRe0 + c5_1 * a14r + c5_2 * a23r;
        const i1 = yIm0 + c5_1 * a14i + c5_2 * a23i;
        const j1r = s5_1 * d14i + s5_2 * d23i;
        const j1i = -(s5_1 * d14r + s5_2 * d23r);
        const out1 = 64 * (c + 3) + k2;
        const out4 = 64 * (c + 12) + k2;
        this.re[out1] = r1 + j1r;
        this.im[out1] = i1 + j1i;
        this.re[out4] = r1 - j1r;
        this.im[out4] = i1 - j1i;

        const r2 = yRe0 + c5_2 * a14r + c5_1 * a23r;
        const i2 = yIm0 + c5_2 * a14i + c5_1 * a23i;
        const j2r = s5_2 * d14i - s5_1 * d23i;
        const j2i = -(s5_2 * d14r - s5_1 * d23r);
        const out2 = 64 * (c + 6) + k2;
        const out3 = 64 * (c + 9) + k2;
        this.re[out2] = r2 + j2r;
        this.im[out2] = i2 + j2i;
        this.re[out3] = r2 - j2r;
        this.im[out3] = i2 - j2i;
      }
    }
  }
}
