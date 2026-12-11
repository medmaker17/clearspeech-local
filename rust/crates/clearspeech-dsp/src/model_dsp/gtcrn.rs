//! GTCRN (16 kHz STFT-512 + sqrt-Hann + 49-tap Blackman 3:1 FIR resampler for 48 kHz)
//! matching `src/worker/engines/gtcrn-engine.ts` and `src/dsp/resampler.ts`.

use crate::dual_mono::DualMonoTracker;
use crate::fft512::{Fft512, FFT_LEN_512, FREQ_BINS_512};
use crate::resampler::Resampler3to1;
use crate::sanitize::sanitize_slice;
use crate::window::sqrt_hann_window_512;
use crate::NeuralSession;

const CONV_LEN: usize = 2 * 16 * 16 * 33;
const TRA_LEN: usize = 2 * 3 * 16;
const INTER_LEN: usize = 2 * 33 * 16;
const HOP_16K: usize = 256;
const HOP_48K: usize = 768;

#[derive(Debug, Clone)]
struct GtcrnChannelState {
    conv_a: Box<[f32]>,
    conv_b: Box<[f32]>,
    tra_a: Box<[f32]>,
    tra_b: Box<[f32]>,
    inter_a: Box<[f32]>,
    inter_b: Box<[f32]>,
    use_b: bool,
    in_buf: [f32; FFT_LEN_512],
    out_buf: [f32; FFT_LEN_512],
}

impl GtcrnChannelState {
    fn new() -> Self {
        Self {
            conv_a: vec![0.0_f32; CONV_LEN].into_boxed_slice(),
            conv_b: vec![0.0_f32; CONV_LEN].into_boxed_slice(),
            tra_a: vec![0.0_f32; TRA_LEN].into_boxed_slice(),
            tra_b: vec![0.0_f32; TRA_LEN].into_boxed_slice(),
            inter_a: vec![0.0_f32; INTER_LEN].into_boxed_slice(),
            inter_b: vec![0.0_f32; INTER_LEN].into_boxed_slice(),
            use_b: false,
            in_buf: [0.0; FFT_LEN_512],
            out_buf: [0.0; FFT_LEN_512],
        }
    }

    fn reset(&mut self) {
        self.conv_a.fill(0.0);
        self.conv_b.fill(0.0);
        self.tra_a.fill(0.0);
        self.tra_b.fill(0.0);
        self.inter_a.fill(0.0);
        self.inter_b.fill(0.0);
        self.use_b = false;
        self.in_buf.fill(0.0);
        self.out_buf.fill(0.0);
    }

    fn copy_from(&mut self, other: &Self) {
        let (ca, ta, ia) = if other.use_b {
            (&other.conv_b, &other.tra_b, &other.inter_b)
        } else {
            (&other.conv_a, &other.tra_a, &other.inter_a)
        };
        self.conv_a.copy_from_slice(ca);
        self.tra_a.copy_from_slice(ta);
        self.inter_a.copy_from_slice(ia);
        self.use_b = false;
        self.in_buf.copy_from_slice(&other.in_buf);
        self.out_buf.copy_from_slice(&other.out_buf);
    }
}

/// Zero-allocation GTCRN streaming DSP wrapper (16 kHz native + 48 kHz 3:1 FIR).
pub struct GtcrnDsp {
    ch_l: GtcrnChannelState,
    ch_r: GtcrnChannelState,
    dual_mono: DualMonoTracker,
    fft: Fft512,
    win: [f32; FFT_LEN_512],
    resampler: Resampler3to1,
    windowed: [f32; FFT_LEN_512],
    spec_ri: [f32; FREQ_BINS_512 * 2],
    spec_out: [f32; FREQ_BINS_512 * 2],
    time_frame: [f32; FFT_LEN_512],
    eng_in_l: [f32; HOP_16K],
    eng_in_r: [f32; HOP_16K],
    eng_out_l: [f32; HOP_16K],
    eng_out_r: [f32; HOP_16K],
}

impl Default for GtcrnDsp {
    fn default() -> Self {
        Self::new()
    }
}

impl GtcrnDsp {
    /// Allocates a new GTCRN DSP processor with 49-tap 3:1 FIR and `Fft512`.
    pub fn new() -> Self {
        Self {
            ch_l: GtcrnChannelState::new(),
            ch_r: GtcrnChannelState::new(),
            dual_mono: DualMonoTracker::new(16_000, 2.5),
            fft: Fft512::new(),
            win: sqrt_hann_window_512(),
            resampler: Resampler3to1::new(),
            windowed: [0.0; FFT_LEN_512],
            spec_ri: [0.0; FREQ_BINS_512 * 2],
            spec_out: [0.0; FREQ_BINS_512 * 2],
            time_frame: [0.0; FFT_LEN_512],
            eng_in_l: [0.0; HOP_16K],
            eng_in_r: [0.0; HOP_16K],
            eng_out_l: [0.0; HOP_16K],
            eng_out_r: [0.0; HOP_16K],
        }
    }

    /// Exact algorithmic + FIR delay at 48 kHz (`256 * 3 + 48 = 816` samples).
    pub const fn delay_samples_48k(&self) -> usize {
        HOP_16K * 3 + 48
    }

    /// Resets channel caches, STFT overlap buffers, resampler, and dual-mono tracker.
    pub fn reset(&mut self) {
        self.ch_l.reset();
        self.ch_r.reset();
        self.resampler.reset();
        self.dual_mono.reset();
    }

    /// Returns `true` when dual-mono deduplication is active.
    pub fn is_dual_mono_active(&self) -> bool {
        !self.dual_mono.is_diverged()
    }

    /// Processes one 768-sample stereo hop at 48 kHz (resampling 3:1 to 16 kHz and back).
    ///
    /// Returns `Ok(true)` if dual-mono deduplication was active for this hop.
    pub fn process_hop_48k<S: NeuralSession>(
        &mut self,
        session: &mut S,
        in_l: &[f32],
        in_r: &[f32],
        out_l: &mut [f32],
        out_r: &mut [f32],
    ) -> Result<bool, S::Error> {
        if in_l.len() < HOP_48K
            || in_r.len() < HOP_48K
            || out_l.len() < HOP_48K
            || out_r.len() < HOP_48K
        {
            return Ok(false);
        }

        self.resampler.downsample_3to1(
            &in_l[..HOP_48K],
            &in_r[..HOP_48K],
            &mut self.eng_in_l,
            &mut self.eng_in_r,
        );

        let deduped = self.process_hop_16k_internal(session)?;

        self.resampler.upsample_1to3(
            &self.eng_out_l,
            &self.eng_out_r,
            &mut out_l[..HOP_48K],
            &mut out_r[..HOP_48K],
        );
        sanitize_slice(&mut out_l[..HOP_48K]);
        sanitize_slice(&mut out_r[..HOP_48K]);
        Ok(deduped)
    }

    /// Processes one 256-sample stereo hop at native 16 kHz.
    ///
    /// Returns `Ok(true)` if dual-mono deduplication was active for this hop.
    pub fn process_hop_16k<S: NeuralSession>(
        &mut self,
        session: &mut S,
        in_l: &[f32],
        in_r: &[f32],
        out_l: &mut [f32],
        out_r: &mut [f32],
    ) -> Result<bool, S::Error> {
        if in_l.len() < HOP_16K
            || in_r.len() < HOP_16K
            || out_l.len() < HOP_16K
            || out_r.len() < HOP_16K
        {
            return Ok(false);
        }
        self.eng_in_l.copy_from_slice(&in_l[..HOP_16K]);
        self.eng_in_r.copy_from_slice(&in_r[..HOP_16K]);
        let deduped = self.process_hop_16k_internal(session)?;
        out_l[..HOP_16K].copy_from_slice(&self.eng_out_l);
        out_r[..HOP_16K].copy_from_slice(&self.eng_out_r);
        Ok(deduped)
    }

    fn process_hop_16k_internal<S: NeuralSession>(
        &mut self,
        session: &mut S,
    ) -> Result<bool, S::Error> {
        sanitize_slice(&mut self.eng_in_l);
        sanitize_slice(&mut self.eng_in_r);

        let decision = self.dual_mono.step(&self.eng_in_l, &self.eng_in_r);
        if decision.sync_right_from_left {
            self.ch_r.copy_from(&self.ch_l);
        }

        run_gtcrn_channel(
            session,
            &mut self.fft,
            &self.win,
            &mut self.windowed,
            &mut self.spec_ri,
            &mut self.spec_out,
            &mut self.time_frame,
            &mut self.ch_l,
            &self.eng_in_l,
            &mut self.eng_out_l,
        )?;

        if decision.run_right {
            run_gtcrn_channel(
                session,
                &mut self.fft,
                &self.win,
                &mut self.windowed,
                &mut self.spec_ri,
                &mut self.spec_out,
                &mut self.time_frame,
                &mut self.ch_r,
                &self.eng_in_r,
                &mut self.eng_out_r,
            )?;
        } else {
            self.eng_out_r.copy_from_slice(&self.eng_out_l);
        }

        Ok(!decision.run_right)
    }
}

#[allow(clippy::too_many_arguments)]
fn run_gtcrn_channel<S: NeuralSession>(
    session: &mut S,
    fft: &mut Fft512,
    win: &[f32; FFT_LEN_512],
    windowed: &mut [f32; FFT_LEN_512],
    spec_ri: &mut [f32; FREQ_BINS_512 * 2],
    spec_out: &mut [f32; FREQ_BINS_512 * 2],
    time_frame: &mut [f32; FFT_LEN_512],
    ch: &mut GtcrnChannelState,
    hop_in: &[f32; HOP_16K],
    hop_out: &mut [f32; HOP_16K],
) -> Result<(), S::Error> {
    ch.in_buf.copy_within(HOP_16K.., 0);
    ch.in_buf[HOP_16K..].copy_from_slice(hop_in);

    for i in 0..FFT_LEN_512 {
        windowed[i] = ch.in_buf[i] * win[i];
    }
    fft.rfft(windowed, spec_ri);

    {
        let (conv_in, conv_out, tra_in, tra_out, inter_in, inter_out) = if ch.use_b {
            (
                &ch.conv_b[..],
                &mut ch.conv_a[..],
                &ch.tra_b[..],
                &mut ch.tra_a[..],
                &ch.inter_b[..],
                &mut ch.inter_a[..],
            )
        } else {
            (
                &ch.conv_a[..],
                &mut ch.conv_b[..],
                &ch.tra_a[..],
                &mut ch.tra_b[..],
                &ch.inter_a[..],
                &mut ch.inter_b[..],
            )
        };
        let inputs: [&[f32]; 4] = [spec_ri, conv_in, tra_in, inter_in];
        let mut outputs: [&mut [f32]; 4] = [spec_out, conv_out, tra_out, inter_out];
        session.run(&inputs, &mut outputs)?;
    }
    ch.use_b = !ch.use_b;

    let (ca, ta, ia) = if ch.use_b {
        (&mut ch.conv_b, &mut ch.tra_b, &mut ch.inter_b)
    } else {
        (&mut ch.conv_a, &mut ch.tra_a, &mut ch.inter_a)
    };
    if sanitize_slice(spec_out) | sanitize_slice(ca) | sanitize_slice(ta) | sanitize_slice(ia) {
        ch.reset();
        hop_out.fill(0.0);
        return Ok(());
    }

    fft.irfft(spec_out, time_frame);
    for i in 0..FFT_LEN_512 {
        ch.out_buf[i] += time_frame[i] * win[i];
    }

    hop_out.copy_from_slice(&ch.out_buf[..HOP_16K]);
    sanitize_slice(hop_out);
    ch.out_buf.copy_within(HOP_16K.., 0);
    ch.out_buf[HOP_16K..].fill(0.0);
    Ok(())
}
