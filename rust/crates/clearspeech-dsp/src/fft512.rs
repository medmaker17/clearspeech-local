//! Exact Radix-2 Real FFT / Inverse Real FFT for N = 512 matching `src/dsp/fft512.ts`.

use core::f64::consts::PI;

/// FFT frame length (512 samples).
pub const FFT_LEN_512: usize = 512;
/// Number of complex frequency bins (`512 / 2 + 1 = 257`).
pub const FREQ_BINS_512: usize = 257;

/// Pre-allocated Radix-2 DIT Real FFT / Inverse Real FFT for `N = 512`.
///
/// Allocates all `f64` twiddle tables and scratch buffers once in [`Fft512::new`];
/// [`Fft512::rfft`] and [`Fft512::irfft`] perform zero heap allocations.
pub struct Fft512 {
    re: Box<[f64]>,
    im: Box<[f64]>,
    bit_rev: Box<[u16]>,
    tw_cos: Box<[f64]>,
    tw_sin: Box<[f64]>,
}

impl Default for Fft512 {
    fn default() -> Self {
        Self::new()
    }
}

impl Fft512 {
    /// Allocates and precomputes all twiddle factors and bit-reversal tables.
    pub fn new() -> Self {
        let mut bit_rev = vec![0_u16; FFT_LEN_512];
        for (i, slot) in bit_rev.iter_mut().enumerate() {
            let mut rev = 0_u16;
            for b in 0..9 {
                rev = (rev << 1) | (((i >> b) & 1) as u16);
            }
            *slot = rev;
        }

        let mut tw_cos = vec![0.0_f64; FFT_LEN_512 / 2];
        let mut tw_sin = vec![0.0_f64; FFT_LEN_512 / 2];
        for k in 0..(FFT_LEN_512 / 2) {
            let angle = (-2.0 * PI * k as f64) / FFT_LEN_512 as f64;
            tw_cos[k] = angle.cos();
            tw_sin[k] = angle.sin();
        }

        Self {
            re: vec![0.0_f64; FFT_LEN_512].into_boxed_slice(),
            im: vec![0.0_f64; FFT_LEN_512].into_boxed_slice(),
            bit_rev: bit_rev.into_boxed_slice(),
            tw_cos: tw_cos.into_boxed_slice(),
            tw_sin: tw_sin.into_boxed_slice(),
        }
    }

    /// Forward real FFT: 512 real samples -> 257 interleaved `(re, im)` `f32` pairs (514 floats).
    pub fn rfft(&mut self, input: &[f32; FFT_LEN_512], out_spec_ri: &mut [f32; FREQ_BINS_512 * 2]) {
        for (i, &v) in input.iter().enumerate() {
            self.re[i] = v as f64;
            self.im[i] = 0.0;
        }
        self.fft_complex(false);
        for k in 0..FREQ_BINS_512 {
            out_spec_ri[k * 2] = self.re[k] as f32;
            out_spec_ri[k * 2 + 1] = self.im[k] as f32;
        }
    }

    /// Inverse real FFT: 257 interleaved `(re, im)` `f32` pairs -> 512 real samples (`1/N` scaled).
    pub fn irfft(
        &mut self,
        in_spec_ri: &[f32; FREQ_BINS_512 * 2],
        out_real: &mut [f32; FFT_LEN_512],
    ) {
        self.re[0] = in_spec_ri[0] as f64;
        self.im[0] = 0.0;
        self.re[256] = in_spec_ri[256 * 2] as f64;
        self.im[256] = 0.0;
        for k in 1..256 {
            let r = in_spec_ri[k * 2] as f64;
            let im = in_spec_ri[k * 2 + 1] as f64;
            self.re[k] = r;
            self.im[k] = im;
            self.re[FFT_LEN_512 - k] = r;
            self.im[FFT_LEN_512 - k] = -im;
        }
        self.fft_complex(true);
        let inv_n = 1.0 / FFT_LEN_512 as f64;
        for (i, slot) in out_real.iter_mut().enumerate() {
            *slot = (self.re[i] * inv_n) as f32;
        }
    }

    fn fft_complex(&mut self, inverse: bool) {
        for i in 0..FFT_LEN_512 {
            let j = self.bit_rev[i] as usize;
            if i < j {
                self.re.swap(i, j);
                self.im.swap(i, j);
            }
        }

        let sign = if inverse { -1.0 } else { 1.0 };
        let mut size = 2;
        while size <= FFT_LEN_512 {
            let half = size >> 1;
            let step = FFT_LEN_512 / size;
            for start in (0..FFT_LEN_512).step_by(size) {
                for k in 0..half {
                    let tw_idx = k * step;
                    let wr = self.tw_cos[tw_idx];
                    let wi = sign * self.tw_sin[tw_idx];
                    let even_idx = start + k;
                    let odd_idx = even_idx + half;
                    let or = self.re[odd_idx];
                    let oi = self.im[odd_idx];
                    let tr = wr * or - wi * oi;
                    let ti = wr * oi + wi * or;
                    self.re[odd_idx] = self.re[even_idx] - tr;
                    self.im[odd_idx] = self.im[even_idx] - ti;
                    self.re[even_idx] += tr;
                    self.im[even_idx] += ti;
                }
            }
            size <<= 1;
        }
    }
}
