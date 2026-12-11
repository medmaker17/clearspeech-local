//! Streaming stereo resamplers matching `src/dsp/resampler.ts`:
//! - Exact 3:1 integer path (48 kHz <-> 16 kHz) using 49-tap Blackman-windowed sinc FIR (`cutoff = 0.145`)
//! - General rational path (e.g. 48 kHz <-> 44.1 kHz) using Catmull-Rom cubic interpolation + paired FIFOs.

use core::f64::consts::PI;

const FIR_TAPS: usize = 49;
const FIR_CUTOFF_NORM: f64 = 0.145;

/// Builds the 49-tap Blackman-windowed sinc low-pass FIR filter matching `src/dsp/resampler.ts:65-81, 102-103`.
pub fn build_lowpass_fir_49(cutoff_norm: f64) -> [f32; FIR_TAPS] {
    let half = (FIR_TAPS - 1) as f64 / 2.0;
    let mut h_f64 = [0.0_f64; FIR_TAPS];
    let mut sum = 0.0_f64;
    for (i, slot) in h_f64.iter_mut().enumerate() {
        let n = i as f64 - half;
        let sinc = if n == 0.0 {
            2.0 * cutoff_norm
        } else {
            (2.0 * PI * cutoff_norm * n).sin() / (PI * n)
        };
        let w = (2.0 * PI * i as f64) / (FIR_TAPS - 1) as f64;
        let blackman = 0.42 - 0.5 * w.cos() + 0.08 * (2.0 * w).cos();
        let v = sinc * blackman;
        *slot = v;
        sum += v;
    }
    let mut h = [0.0_f32; FIR_TAPS];
    for i in 0..FIR_TAPS {
        h[i] = (h_f64[i] / sum) as f32;
    }
    h
}

/// Exact 3:1 stereo FIR resampler (48 kHz <-> 16 kHz) with 48-sample total round-trip group delay.
#[derive(Debug, Clone)]
pub struct Resampler3to1 {
    fir: [f32; FIR_TAPS],
    dec_l: [f32; FIR_TAPS],
    dec_r: [f32; FIR_TAPS],
    int_l: [f32; FIR_TAPS],
    int_r: [f32; FIR_TAPS],
}

impl Default for Resampler3to1 {
    fn default() -> Self {
        Self::new()
    }
}

impl Resampler3to1 {
    /// Creates a new 3:1 stereo FIR resampler with the 49-tap Blackman low-pass filter.
    pub fn new() -> Self {
        Self {
            fir: build_lowpass_fir_49(FIR_CUTOFF_NORM),
            dec_l: [0.0; FIR_TAPS],
            dec_r: [0.0; FIR_TAPS],
            int_l: [0.0; FIR_TAPS],
            int_r: [0.0; FIR_TAPS],
        }
    }

    /// Returns the 49-tap FIR coefficients.
    pub fn fir_taps(&self) -> &[f32; FIR_TAPS] {
        &self.fir
    }

    /// Returns the total round-trip group delay at 48 kHz (`24 + 24 = 48` samples).
    pub const fn delay_samples_48k(&self) -> usize {
        48
    }

    /// Clears all FIR delay lines.
    pub fn reset(&mut self) {
        self.dec_l.fill(0.0);
        self.dec_r.fill(0.0);
        self.int_l.fill(0.0);
        self.int_r.fill(0.0);
    }

    /// Decimates 3:1 from `in_l`/`in_r` (`3 * N` samples) into `out_l`/`out_r` (`N` samples).
    pub fn downsample_3to1(
        &mut self,
        in_l: &[f32],
        in_r: &[f32],
        out_l: &mut [f32],
        out_r: &mut [f32],
    ) {
        let out_n = out_l
            .len()
            .min(out_r.len())
            .min(in_l.len() / 3)
            .min(in_r.len() / 3);
        for i in 0..out_n {
            for p in 0..3 {
                self.dec_l.copy_within(1.., 0);
                self.dec_r.copy_within(1.., 0);
                self.dec_l[FIR_TAPS - 1] = in_l[i * 3 + p];
                self.dec_r[FIR_TAPS - 1] = in_r[i * 3 + p];
                if p == 0 {
                    let mut acc_l = 0.0_f64;
                    let mut acc_r = 0.0_f64;
                    for k in 0..FIR_TAPS {
                        let tap = self.fir[k] as f64;
                        acc_l += self.dec_l[k] as f64 * tap;
                        acc_r += self.dec_r[k] as f64 * tap;
                    }
                    out_l[i] = acc_l as f32;
                    out_r[i] = acc_r as f32;
                }
            }
        }
    }

    /// Interpolates 1:3 from `in_l`/`in_r` (`N` samples) into `out_l`/`out_r` (`3 * N` samples).
    pub fn upsample_1to3(
        &mut self,
        in_l: &[f32],
        in_r: &[f32],
        out_l: &mut [f32],
        out_r: &mut [f32],
    ) {
        let in_n = in_l
            .len()
            .min(in_r.len())
            .min(out_l.len() / 3)
            .min(out_r.len() / 3);
        for i in 0..in_n {
            for p in 0..3 {
                self.int_l.copy_within(1.., 0);
                self.int_r.copy_within(1.., 0);
                if p == 0 {
                    self.int_l[FIR_TAPS - 1] = in_l[i] * 3.0;
                    self.int_r[FIR_TAPS - 1] = in_r[i] * 3.0;
                } else {
                    self.int_l[FIR_TAPS - 1] = 0.0;
                    self.int_r[FIR_TAPS - 1] = 0.0;
                }
                let mut acc_l = 0.0_f64;
                let mut acc_r = 0.0_f64;
                for k in 0..FIR_TAPS {
                    let tap = self.fir[k] as f64;
                    acc_l += self.int_l[k] as f64 * tap;
                    acc_r += self.int_r[k] as f64 * tap;
                }
                out_l[i * 3 + p] = acc_l as f32;
                out_r[i * 3 + p] = acc_r as f32;
            }
        }
    }
}

/// Fixed-capacity, zero-reallocation paired stereo FIFO.
///
/// Overflow drops the oldest paired `(L, R)` samples to keep latency bounded and
/// guarantee left/right channels never drift out of phase.
#[derive(Debug, Clone)]
pub struct StereoRingFifo {
    buf_l: Box<[f32]>,
    buf_r: Box<[f32]>,
    cap: usize,
    rd: usize,
    wr: usize,
    count: usize,
}

impl StereoRingFifo {
    /// Allocates a fixed-capacity paired stereo FIFO (clamped to `>= 1`).
    pub fn new(capacity: usize) -> Self {
        let cap = capacity.max(1);
        Self {
            buf_l: vec![0.0; cap].into_boxed_slice(),
            buf_r: vec![0.0; cap].into_boxed_slice(),
            cap,
            rd: 0,
            wr: 0,
            count: 0,
        }
    }

    /// Returns the number of queued stereo frames.
    pub fn len(&self) -> usize {
        self.count
    }

    /// Returns `true` if no stereo frames are queued.
    pub fn is_empty(&self) -> bool {
        self.count == 0
    }

    /// Clears the FIFO without freeing its backing memory.
    pub fn clear(&mut self) {
        self.rd = 0;
        self.wr = 0;
        self.count = 0;
    }

    /// Pushes one stereo sample pair `(l, r)`, overwriting the oldest pair if full.
    #[inline]
    pub fn push_sample(&mut self, l: f32, r: f32) {
        if self.count >= self.cap {
            self.rd = (self.rd + 1) % self.cap;
            self.count -= 1;
        }
        self.buf_l[self.wr] = l;
        self.buf_r[self.wr] = r;
        self.wr = (self.wr + 1) % self.cap;
        self.count += 1;
    }

    /// Atomically pops `out_l.len()` paired samples if available.
    pub fn pop_into(&mut self, out_l: &mut [f32], out_r: &mut [f32]) -> bool {
        let n = out_l.len();
        if n != out_r.len() || self.count < n {
            return false;
        }
        for i in 0..n {
            out_l[i] = self.buf_l[self.rd];
            out_r[i] = self.buf_r[self.rd];
            self.rd = (self.rd + 1) % self.cap;
        }
        self.count -= n;
        true
    }
}

#[inline]
fn catmull_rom(p0: f64, p1: f64, p2: f64, p3: f64, t: f64) -> f32 {
    let t2 = t * t;
    let t3 = t2 * t;
    (0.5 * (2.0 * p1
        + (-p0 + p2) * t
        + (2.0 * p0 - 5.0 * p1 + 4.0 * p2 - p3) * t2
        + (-p0 + 3.0 * p1 - 3.0 * p2 + p3) * t3)) as f32
}

/// Streaming stereo resampler bridging `context_sample_rate` and `engine_sample_rate`.
#[derive(Debug, Clone)]
pub struct StreamingStereoResampler {
    /// Host / AudioContext sample rate in Hz.
    pub context_sample_rate: u32,
    /// Neural engine sample rate in Hz.
    pub engine_sample_rate: u32,
    /// Host worklet hop size in samples.
    pub worklet_hop_size: usize,
    /// Neural engine hop size in samples.
    pub engine_hop_size: usize,

    is_three_to_one: bool,
    fir: [f32; FIR_TAPS],
    dec_hist_l: [f32; FIR_TAPS],
    dec_hist_r: [f32; FIR_TAPS],
    int_hist_l: [f32; FIR_TAPS],
    int_hist_r: [f32; FIR_TAPS],
    dec_phase: usize,

    in_hist_l: [f64; 4],
    in_hist_r: [f64; 4],
    in_phase: f64,

    out_hist_l: [f64; 4],
    out_hist_r: [f64; 4],
    out_phase: f64,

    eng_in_fifo: StereoRingFifo,
    ctx_out_fifo: StereoRingFifo,

    eng_chunk_l: Box<[f32]>,
    eng_chunk_r: Box<[f32]>,
    eng_out_l: Box<[f32]>,
    eng_out_r: Box<[f32]>,
    out_hop_l: Box<[f32]>,
    out_hop_r: Box<[f32]>,
}

impl StreamingStereoResampler {
    /// Allocates a streaming stereo resampler with fixed-capacity FIFOs and scratch hops.
    pub fn new(
        context_sample_rate: u32,
        engine_sample_rate: u32,
        worklet_hop_size: usize,
        engine_hop_size: usize,
    ) -> Self {
        let is_three_to_one = context_sample_rate == engine_sample_rate * 3;
        Self {
            context_sample_rate,
            engine_sample_rate,
            worklet_hop_size,
            engine_hop_size,
            is_three_to_one,
            fir: build_lowpass_fir_49(FIR_CUTOFF_NORM),
            dec_hist_l: [0.0; FIR_TAPS],
            dec_hist_r: [0.0; FIR_TAPS],
            int_hist_l: [0.0; FIR_TAPS],
            int_hist_r: [0.0; FIR_TAPS],
            dec_phase: 0,
            in_hist_l: [0.0; 4],
            in_hist_r: [0.0; 4],
            in_phase: 0.0,
            out_hist_l: [0.0; 4],
            out_hist_r: [0.0; 4],
            out_phase: 0.0,
            eng_in_fifo: StereoRingFifo::new(16_384),
            ctx_out_fifo: StereoRingFifo::new(16_384),
            eng_chunk_l: vec![0.0; engine_hop_size].into_boxed_slice(),
            eng_chunk_r: vec![0.0; engine_hop_size].into_boxed_slice(),
            eng_out_l: vec![0.0; engine_hop_size].into_boxed_slice(),
            eng_out_r: vec![0.0; engine_hop_size].into_boxed_slice(),
            out_hop_l: vec![0.0; worklet_hop_size].into_boxed_slice(),
            out_hop_r: vec![0.0; worklet_hop_size].into_boxed_slice(),
        }
    }

    /// Returns the additional resampling group/buffering delay at `context_sample_rate`.
    pub fn additional_delay_samples_at_context_rate(&self) -> usize {
        if self.context_sample_rate == self.engine_sample_rate {
            return 0;
        }
        if self.is_three_to_one {
            return 48;
        }
        let ratio = (2.0 * self.context_sample_rate as f64) / self.engine_sample_rate as f64;
        self.worklet_hop_size + ratio.ceil() as usize + 4
    }

    /// Resets all FIR histories, cubic histories, phases, and FIFOs.
    pub fn reset(&mut self) {
        self.dec_hist_l.fill(0.0);
        self.dec_hist_r.fill(0.0);
        self.int_hist_l.fill(0.0);
        self.int_hist_r.fill(0.0);
        self.dec_phase = 0;
        self.in_hist_l = [0.0; 4];
        self.in_hist_r = [0.0; 4];
        self.in_phase = 0.0;
        self.out_hist_l = [0.0; 4];
        self.out_hist_r = [0.0; 4];
        self.out_phase = 0.0;
        self.eng_in_fifo.clear();
        self.ctx_out_fifo.clear();
    }

    fn push_context_input_sample(&mut self, l: f32, r: f32) {
        if self.is_three_to_one {
            self.dec_hist_l.copy_within(1.., 0);
            self.dec_hist_r.copy_within(1.., 0);
            self.dec_hist_l[FIR_TAPS - 1] = l;
            self.dec_hist_r[FIR_TAPS - 1] = r;
            if self.dec_phase == 0 {
                let mut acc_l = 0.0_f64;
                let mut acc_r = 0.0_f64;
                for k in 0..FIR_TAPS {
                    let tap = self.fir[k] as f64;
                    acc_l += self.dec_hist_l[k] as f64 * tap;
                    acc_r += self.dec_hist_r[k] as f64 * tap;
                }
                self.eng_in_fifo.push_sample(acc_l as f32, acc_r as f32);
            }
            self.dec_phase = (self.dec_phase + 1) % 3;
            return;
        }

        self.in_hist_l.copy_within(1.., 0);
        self.in_hist_l[3] = l as f64;
        self.in_hist_r.copy_within(1.., 0);
        self.in_hist_r[3] = r as f64;
        let step = self.context_sample_rate as f64 / self.engine_sample_rate as f64;
        while self.in_phase < 1.0 {
            let sl = catmull_rom(
                self.in_hist_l[0],
                self.in_hist_l[1],
                self.in_hist_l[2],
                self.in_hist_l[3],
                self.in_phase,
            );
            let sr = catmull_rom(
                self.in_hist_r[0],
                self.in_hist_r[1],
                self.in_hist_r[2],
                self.in_hist_r[3],
                self.in_phase,
            );
            self.eng_in_fifo.push_sample(sl, sr);
            self.in_phase += step;
        }
        self.in_phase -= 1.0;
    }

    fn push_engine_output_sample(&mut self, l: f32, r: f32) {
        if self.is_three_to_one {
            for p in 0..3 {
                self.int_hist_l.copy_within(1.., 0);
                self.int_hist_r.copy_within(1.., 0);
                if p == 0 {
                    self.int_hist_l[FIR_TAPS - 1] = l * 3.0;
                    self.int_hist_r[FIR_TAPS - 1] = r * 3.0;
                } else {
                    self.int_hist_l[FIR_TAPS - 1] = 0.0;
                    self.int_hist_r[FIR_TAPS - 1] = 0.0;
                }
                let mut acc_l = 0.0_f64;
                let mut acc_r = 0.0_f64;
                for k in 0..FIR_TAPS {
                    let tap = self.fir[k] as f64;
                    acc_l += self.int_hist_l[k] as f64 * tap;
                    acc_r += self.int_hist_r[k] as f64 * tap;
                }
                self.ctx_out_fifo.push_sample(acc_l as f32, acc_r as f32);
            }
            return;
        }

        self.out_hist_l.copy_within(1.., 0);
        self.out_hist_l[3] = l as f64;
        self.out_hist_r.copy_within(1.., 0);
        self.out_hist_r[3] = r as f64;
        let step = self.engine_sample_rate as f64 / self.context_sample_rate as f64;
        while self.out_phase < 1.0 {
            let sl = catmull_rom(
                self.out_hist_l[0],
                self.out_hist_l[1],
                self.out_hist_l[2],
                self.out_hist_l[3],
                self.out_phase,
            );
            let sr = catmull_rom(
                self.out_hist_r[0],
                self.out_hist_r[1],
                self.out_hist_r[2],
                self.out_hist_r[3],
                self.out_phase,
            );
            self.ctx_out_fifo.push_sample(sl, sr);
            self.out_phase += step;
        }
        self.out_phase -= 1.0;
    }

    /// Processes one host worklet hop (`in_l`/`in_r`), invoking `run_engine_hop`
    /// zero or more times at `engine_hop_size`, and returning `(out_l, out_r)`.
    pub fn process_worklet_hop<F, E>(
        &mut self,
        in_l: &[f32],
        in_r: &[f32],
        mut run_engine_hop: F,
    ) -> Result<(&[f32], &[f32]), E>
    where
        F: FnMut(&[f32], &[f32], &mut [f32], &mut [f32]) -> Result<(), E>,
    {
        for (&l, &r) in in_l.iter().zip(in_r.iter()) {
            self.push_context_input_sample(l, r);
        }

        while self.eng_in_fifo.len() >= self.engine_hop_size {
            self.eng_in_fifo
                .pop_into(&mut self.eng_chunk_l, &mut self.eng_chunk_r);
            run_engine_hop(
                &self.eng_chunk_l,
                &self.eng_chunk_r,
                &mut self.eng_out_l,
                &mut self.eng_out_r,
            )?;
            for i in 0..self.engine_hop_size {
                let ol = self.eng_out_l[i];
                let or = self.eng_out_r[i];
                self.push_engine_output_sample(ol, or);
            }
        }

        if !self
            .ctx_out_fifo
            .pop_into(&mut self.out_hop_l, &mut self.out_hop_r)
        {
            self.out_hop_l.fill(0.0);
            self.out_hop_r.fill(0.0);
        }

        Ok((&self.out_hop_l, &self.out_hop_r))
    }
}
