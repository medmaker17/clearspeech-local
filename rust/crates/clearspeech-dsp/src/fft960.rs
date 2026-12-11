//! Exact mixed-radix Real FFT / Inverse Real FFT for N = 960 (`15 * 64`)
//! matching `src/dsp/fft960.ts`.

use core::f64::consts::PI;

/// FFT frame length (960 samples).
pub const FFT_LEN_960: usize = 960;
/// Number of complex frequency bins (`960 / 2 + 1 = 481`).
pub const FREQ_BINS_960: usize = 481;

/// Pre-allocated mixed-radix (`15 * 64`) Real FFT / Inverse Real FFT for `N = 960`.
///
/// Allocates all `f64` twiddle tables and scratch buffers once in [`Fft960::new`];
/// [`Fft960::rfft`] and [`Fft960::irfft`] perform zero heap allocations.
pub struct Fft960 {
    re: Box<[f64]>,
    im: Box<[f64]>,
    tmp_re: Box<[f64]>,
    tmp_im: Box<[f64]>,
    g_re: [f64; 15],
    g_im: [f64; 15],
    mid_re: [f64; 15],
    mid_im: [f64; 15],
    tw15_cos: [f64; 15],
    tw15_sin: [f64; 15],
    bit_rev64: [u8; 64],
    tw64_cos: [f64; 64],
    tw64_sin: [f64; 64],
    tw15x64_cos: Box<[f64]>,
    tw15x64_sin: Box<[f64]>,
    cos2pi3: f64,
    sin2pi3: f64,
    cos2pi5: f64,
    sin2pi5: f64,
    cos4pi5: f64,
    sin4pi5: f64,
}

impl Default for Fft960 {
    fn default() -> Self {
        Self::new()
    }
}

impl Fft960 {
    /// Allocates and precomputes all twiddle factors and scratch buffers.
    pub fn new() -> Self {
        let mut bit_rev64 = [0_u8; 64];
        let mut tw64_cos = [0.0_f64; 64];
        let mut tw64_sin = [0.0_f64; 64];
        for i in 0..64 {
            let mut rev = 0_u8;
            for b in 0..6 {
                rev = (rev << 1) | (((i >> b) & 1) as u8);
            }
            bit_rev64[i] = rev;
            let angle = (-2.0 * PI * i as f64) / 64.0;
            tw64_cos[i] = angle.cos();
            tw64_sin[i] = angle.sin();
        }

        let mut tw15x64_cos = vec![0.0_f64; FFT_LEN_960];
        let mut tw15x64_sin = vec![0.0_f64; FFT_LEN_960];
        for k1 in 0..15 {
            for k2 in 0..64 {
                let angle = (-2.0 * PI * (k1 * k2) as f64) / 960.0;
                let idx = k1 * 64 + k2;
                tw15x64_cos[idx] = angle.cos();
                tw15x64_sin[idx] = angle.sin();
            }
        }

        let mut tw15_cos = [0.0_f64; 15];
        let mut tw15_sin = [0.0_f64; 15];
        for c in 0..3 {
            for b in 0..5 {
                let angle = (-2.0 * PI * (c * b) as f64) / 15.0;
                let idx = c * 5 + b;
                tw15_cos[idx] = angle.cos();
                tw15_sin[idx] = angle.sin();
            }
        }

        Self {
            re: vec![0.0_f64; FFT_LEN_960].into_boxed_slice(),
            im: vec![0.0_f64; FFT_LEN_960].into_boxed_slice(),
            tmp_re: vec![0.0_f64; FFT_LEN_960].into_boxed_slice(),
            tmp_im: vec![0.0_f64; FFT_LEN_960].into_boxed_slice(),
            g_re: [0.0; 15],
            g_im: [0.0; 15],
            mid_re: [0.0; 15],
            mid_im: [0.0; 15],
            tw15_cos,
            tw15_sin,
            bit_rev64,
            tw64_cos,
            tw64_sin,
            tw15x64_cos: tw15x64_cos.into_boxed_slice(),
            tw15x64_sin: tw15x64_sin.into_boxed_slice(),
            cos2pi3: ((2.0 * PI) / 3.0).cos(),
            sin2pi3: ((2.0 * PI) / 3.0).sin(),
            cos2pi5: ((2.0 * PI) / 5.0).cos(),
            sin2pi5: ((2.0 * PI) / 5.0).sin(),
            cos4pi5: ((4.0 * PI) / 5.0).cos(),
            sin4pi5: ((4.0 * PI) / 5.0).sin(),
        }
    }

    /// Forward real FFT: 960 real samples -> 481 interleaved `(re, im)` `f32` pairs (962 floats).
    pub fn rfft(&mut self, input: &[f32; FFT_LEN_960], out_spec_ri: &mut [f32; FREQ_BINS_960 * 2]) {
        for (i, &v) in input.iter().enumerate() {
            self.re[i] = v as f64;
            self.im[i] = 0.0;
        }
        self.fft_complex(false);
        for k in 0..FREQ_BINS_960 {
            out_spec_ri[k * 2] = self.re[k] as f32;
            out_spec_ri[k * 2 + 1] = self.im[k] as f32;
        }
    }

    /// Inverse real FFT: 481 interleaved `(re, im)` `f32` pairs -> 960 real samples (`1/N` scaled).
    pub fn irfft(
        &mut self,
        in_spec_ri: &[f32; FREQ_BINS_960 * 2],
        output: &mut [f32; FFT_LEN_960],
    ) {
        self.re[0] = in_spec_ri[0] as f64;
        self.im[0] = 0.0;
        for k in 1..(FFT_LEN_960 / 2) {
            let r = in_spec_ri[k * 2] as f64;
            let im = in_spec_ri[k * 2 + 1] as f64;
            self.re[k] = r;
            self.im[k] = im;
            self.re[FFT_LEN_960 - k] = r;
            self.im[FFT_LEN_960 - k] = -im;
        }
        self.re[FFT_LEN_960 / 2] = in_spec_ri[(FFT_LEN_960 / 2) * 2] as f64;
        self.im[FFT_LEN_960 / 2] = 0.0;

        self.fft_complex(true);
        let inv_n = 1.0 / FFT_LEN_960 as f64;
        for (i, slot) in output.iter_mut().enumerate() {
            *slot = (self.re[i] * inv_n) as f32;
        }
    }

    fn fft_complex(&mut self, inverse: bool) {
        let sign = if inverse { -1.0 } else { 1.0 };

        // Step 1: 64-point FFTs on each of the 15 strided columns
        for n1 in 0..15 {
            let base = n1 * 64;
            for i in 0..64 {
                let src = (self.bit_rev64[i] as usize) * 15 + n1;
                self.tmp_re[base + i] = self.re[src];
                self.tmp_im[base + i] = self.im[src];
            }
            let mut size = 2;
            while size <= 64 {
                let half = size >> 1;
                let step = 64 / size;
                for i in (0..64).step_by(size) {
                    for j in 0..half {
                        let tw_idx = j * step;
                        let wr = self.tw64_cos[tw_idx];
                        let wi = sign * self.tw64_sin[tw_idx];
                        let p = base + i + j;
                        let q = p + half;
                        let qr = self.tmp_re[q];
                        let qi = self.tmp_im[q];
                        let tr = qr * wr - qi * wi;
                        let ti = qr * wi + qi * wr;
                        self.tmp_re[q] = self.tmp_re[p] - tr;
                        self.tmp_im[q] = self.tmp_im[p] - ti;
                        self.tmp_re[p] += tr;
                        self.tmp_im[p] += ti;
                    }
                }
                size <<= 1;
            }
        }

        // Step 2: Multiply by W_960^(n1 * k2) and compute 15-point (3 x 5) FFTs
        let s3 = sign * self.sin2pi3;
        let c3 = self.cos2pi3;
        let c5_1 = self.cos2pi5;
        let s5_1 = sign * self.sin2pi5;
        let c5_2 = self.cos4pi5;
        let s5_2 = sign * self.sin4pi5;

        for k2 in 0..64 {
            for n1 in 0..15 {
                let idx = n1 * 64 + k2;
                let wr = self.tw15x64_cos[idx];
                let wi = sign * self.tw15x64_sin[idx];
                let xr = self.tmp_re[idx];
                let xi = self.tmp_im[idx];
                self.g_re[n1] = xr * wr - xi * wi;
                self.g_im[n1] = xr * wi + xi * wr;
            }

            // 5 x 3-point DFTs
            for b in 0..5 {
                let x0r = self.g_re[b];
                let x0i = self.g_im[b];
                let x1r = self.g_re[5 + b];
                let x1i = self.g_im[5 + b];
                let x2r = self.g_re[10 + b];
                let x2i = self.g_im[10 + b];
                let t1r = x1r + x2r;
                let t1i = x1i + x2i;
                let t2r = x1r - x2r;
                let t2i = x1i - x2i;
                self.mid_re[b] = x0r + t1r;
                self.mid_im[b] = x0i + t1i;
                let m1r = x0r + c3 * t1r;
                let m1i = x0i + c3 * t1i;
                self.mid_re[5 + b] = m1r + s3 * t2i;
                self.mid_im[5 + b] = m1i - s3 * t2r;
                self.mid_re[10 + b] = m1r - s3 * t2i;
                self.mid_im[10 + b] = m1i + s3 * t2r;
            }

            // Twiddle W_15^(b * c) + 5-point DFTs
            for c in 0..3 {
                let y_re0 = self.mid_re[c * 5];
                let y_im0 = self.mid_im[c * 5];
                let mut y_re1 = self.mid_re[c * 5 + 1];
                let mut y_im1 = self.mid_im[c * 5 + 1];
                let mut y_re2 = self.mid_re[c * 5 + 2];
                let mut y_im2 = self.mid_im[c * 5 + 2];
                let mut y_re3 = self.mid_re[c * 5 + 3];
                let mut y_im3 = self.mid_im[c * 5 + 3];
                let mut y_re4 = self.mid_re[c * 5 + 4];
                let mut y_im4 = self.mid_im[c * 5 + 4];

                if c > 0 {
                    let base15 = c * 5;
                    let w1r = self.tw15_cos[base15 + 1];
                    let w1i = sign * self.tw15_sin[base15 + 1];
                    let w2r = self.tw15_cos[base15 + 2];
                    let w2i = sign * self.tw15_sin[base15 + 2];
                    let w3r = self.tw15_cos[base15 + 3];
                    let w3i = sign * self.tw15_sin[base15 + 3];
                    let w4r = self.tw15_cos[base15 + 4];
                    let w4i = sign * self.tw15_sin[base15 + 4];

                    let (t1r, t1i) = (y_re1 * w1r - y_im1 * w1i, y_re1 * w1i + y_im1 * w1r);
                    let (t2r, t2i) = (y_re2 * w2r - y_im2 * w2i, y_re2 * w2i + y_im2 * w2r);
                    let (t3r, t3i) = (y_re3 * w3r - y_im3 * w3i, y_re3 * w3i + y_im3 * w3r);
                    let (t4r, t4i) = (y_re4 * w4r - y_im4 * w4i, y_re4 * w4i + y_im4 * w4r);

                    y_re1 = t1r;
                    y_im1 = t1i;
                    y_re2 = t2r;
                    y_im2 = t2i;
                    y_re3 = t3r;
                    y_im3 = t3i;
                    y_re4 = t4r;
                    y_im4 = t4i;
                }

                let a14r = y_re1 + y_re4;
                let a14i = y_im1 + y_im4;
                let d14r = y_re1 - y_re4;
                let d14i = y_im1 - y_im4;
                let a23r = y_re2 + y_re3;
                let a23i = y_im2 + y_im3;
                let d23r = y_re2 - y_re3;
                let d23i = y_im2 - y_im3;

                let out0 = 64 * c + k2;
                self.re[out0] = y_re0 + a14r + a23r;
                self.im[out0] = y_im0 + a14i + a23i;

                let r1 = y_re0 + c5_1 * a14r + c5_2 * a23r;
                let i1 = y_im0 + c5_1 * a14i + c5_2 * a23i;
                let j1r = s5_1 * d14i + s5_2 * d23i;
                let j1i = -(s5_1 * d14r + s5_2 * d23r);
                let out1 = 64 * (c + 3) + k2;
                let out4 = 64 * (c + 12) + k2;
                self.re[out1] = r1 + j1r;
                self.im[out1] = i1 + j1i;
                self.re[out4] = r1 - j1r;
                self.im[out4] = i1 - j1i;

                let r2 = y_re0 + c5_2 * a14r + c5_1 * a23r;
                let i2 = y_im0 + c5_2 * a14i + c5_1 * a23i;
                let j2r = s5_2 * d14i - s5_1 * d23i;
                let j2i = -(s5_2 * d14r - s5_1 * d23r);
                let out2 = 64 * (c + 6) + k2;
                let out3 = 64 * (c + 9) + k2;
                self.re[out2] = r2 + j2r;
                self.im[out2] = i2 + j2i;
                self.re[out3] = r2 - j2r;
                self.im[out3] = i2 - j2i;
            }
        }
    }
}
