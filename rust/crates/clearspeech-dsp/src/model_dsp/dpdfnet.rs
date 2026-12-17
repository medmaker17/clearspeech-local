//! DPDFNet-2 HR / DPDFNet-8 HR (48 kHz, hop 480, STFT 960 + Vorbis + AGC + 8-hop silence relax)
//! matching `src/worker/engines/dpdfnet-engine.ts`.

use crate::dual_mono::DualMonoTracker;
use crate::fft960::{Fft960, FFT_LEN_960, FREQ_BINS_960};
use crate::onnx_meta::DpdfNetMeta;
use crate::sanitize::{sanitize_f32, sanitize_slice};
use crate::window::vorbis_window_960;
use crate::{ModelId, MusicStrength, NeuralSession};

const AGC_TARGET_RMS: f64 = 0.09;
const AGC_KNEE_HIGH: f64 = 0.06;
const AGC_KNEE_LOW: f64 = 0.035;
const AGC_MIN_ENV: f64 = 0.012;
const AGC_MAX_GAIN: f64 = 6.0;
const AGC_DELAY_HOPS: usize = 5;
const HOP_SIZE: usize = 480;
const SPEC_RING_LEN: usize = 4;
const SPEC_STRIDE: usize = FREQ_BINS_960 * 2;

#[derive(Debug, Clone)]
struct DpdfChannelState {
    state_a: Box<[f32]>,
    state_b: Box<[f32]>,
    use_b: bool,
    in_buf: [f32; FFT_LEN_960],
    out_buf: [f32; FFT_LEN_960],
    spec_ring: Box<[f32]>,
    spec_ring_pos: usize,
    frames_processed: u64,
    pf_frame_ema: f64,
    agc_env: f64,
    gain_ring: [f32; AGC_DELAY_HOPS],
    gain_ring_pos: usize,
    prev_in_gain: f64,
    prev_inv_gain: f64,
    quiet_hops: usize,
}

impl DpdfChannelState {
    fn new(init_state: &[f32]) -> Self {
        Self {
            state_a: init_state.to_vec().into_boxed_slice(),
            state_b: init_state.to_vec().into_boxed_slice(),
            use_b: false,
            in_buf: [0.0; FFT_LEN_960],
            out_buf: [0.0; FFT_LEN_960],
            spec_ring: vec![0.0_f32; SPEC_RING_LEN * SPEC_STRIDE].into_boxed_slice(),
            spec_ring_pos: 0,
            frames_processed: 0,
            pf_frame_ema: 0.0,
            agc_env: AGC_TARGET_RMS,
            gain_ring: [1.0; AGC_DELAY_HOPS],
            gain_ring_pos: 0,
            prev_in_gain: 1.0,
            prev_inv_gain: 1.0,
            quiet_hops: 0,
        }
    }

    fn reset(&mut self, init_state: &[f32]) {
        self.state_a.copy_from_slice(init_state);
        self.state_b.copy_from_slice(init_state);
        self.use_b = false;
        self.in_buf.fill(0.0);
        self.out_buf.fill(0.0);
        self.spec_ring.fill(0.0);
        self.spec_ring_pos = 0;
        self.frames_processed = 0;
        self.pf_frame_ema = 0.0;
        self.agc_env = AGC_TARGET_RMS;
        self.gain_ring.fill(1.0);
        self.gain_ring_pos = 0;
        self.prev_in_gain = 1.0;
        self.prev_inv_gain = 1.0;
        self.quiet_hops = 0;
    }

    fn copy_from(&mut self, other: &Self) {
        self.active_state_mut()
            .copy_from_slice(other.active_state());
        self.use_b = false;
        self.state_a.copy_from_slice(other.active_state());
        self.in_buf.copy_from_slice(&other.in_buf);
        self.out_buf.copy_from_slice(&other.out_buf);
        self.spec_ring.copy_from_slice(&other.spec_ring);
        self.spec_ring_pos = other.spec_ring_pos;
        self.frames_processed = other.frames_processed;
        self.pf_frame_ema = other.pf_frame_ema;
        self.agc_env = other.agc_env;
        self.gain_ring.copy_from_slice(&other.gain_ring);
        self.gain_ring_pos = other.gain_ring_pos;
        self.prev_in_gain = other.prev_in_gain;
        self.prev_inv_gain = other.prev_inv_gain;
        self.quiet_hops = other.quiet_hops;
    }

    fn active_state(&self) -> &[f32] {
        if self.use_b {
            &self.state_b
        } else {
            &self.state_a
        }
    }

    fn active_state_mut(&mut self) -> &mut [f32] {
        if self.use_b {
            &mut self.state_b
        } else {
            &mut self.state_a
        }
    }

    fn in_out_states(&mut self) -> (&[f32], &mut [f32]) {
        if self.use_b {
            (&self.state_b, &mut self.state_a)
        } else {
            (&self.state_a, &mut self.state_b)
        }
    }

    fn flip_state(&mut self) {
        self.use_b = !self.use_b;
    }
}

/// Zero-allocation DPDFNet-2 HR / DPDFNet-8 HR DSP processor.
pub struct DpdfNetDsp {
    model_id: ModelId,
    init_state: Box<[f32]>,
    ch_l: DpdfChannelState,
    ch_r: DpdfChannelState,
    dual_mono: DualMonoTracker,
    fft: Fft960,
    win: [f32; FFT_LEN_960],
    windowed: [f32; FFT_LEN_960],
    spec_ri: [f32; FREQ_BINS_960 * 2],
    spec_del: [f32; FREQ_BINS_960 * 2],
    spec_out: [f32; FREQ_BINS_960 * 2],
    time_frame: [f32; FFT_LEN_960],
    scaled_hop: [f32; HOP_SIZE],
    music_strength: MusicStrength,
}

impl DpdfNetDsp {
    /// Constructs a new DPDFNet DSP processor from extracted ONNX metadata.
    pub fn new(variant: ModelId, meta: &DpdfNetMeta) -> Result<Self, &'static str> {
        if !matches!(variant, ModelId::DpdfNetHr | ModelId::DpdfNet8Hr) {
            return Err("invalid DPDFNet variant");
        }
        if meta.state_size == 0
            || meta.erb_norm_state_size != meta.erb_norm_init.len()
            || meta.spec_norm_state_size != meta.spec_norm_init.len()
            || meta.erb_norm_state_size + meta.spec_norm_state_size > meta.state_size
        {
            return Err("invalid DPDFNet metadata dimensions");
        }
        let mut init_state = vec![0.0_f32; meta.state_size];
        init_state[..meta.erb_norm_state_size].copy_from_slice(&meta.erb_norm_init);
        init_state[meta.erb_norm_state_size..meta.erb_norm_state_size + meta.spec_norm_state_size]
            .copy_from_slice(&meta.spec_norm_init);
        let init_boxed = init_state.into_boxed_slice();
        let ch_l = DpdfChannelState::new(&init_boxed);
        let ch_r = DpdfChannelState::new(&init_boxed);

        Ok(Self {
            model_id: variant,
            init_state: init_boxed,
            ch_l,
            ch_r,
            dual_mono: DualMonoTracker::new(48_000, 2.5),
            fft: Fft960::new(),
            win: vorbis_window_960(),
            windowed: [0.0; FFT_LEN_960],
            spec_ri: [0.0; FREQ_BINS_960 * 2],
            spec_del: [0.0; FREQ_BINS_960 * 2],
            spec_out: [0.0; FREQ_BINS_960 * 2],
            time_frame: [0.0; FFT_LEN_960],
            scaled_hop: [0.0; HOP_SIZE],
            music_strength: MusicStrength::Off,
        })
    }

    /// Sets the coherent in-STFT residual music post-filter strength.
    pub fn set_music_strength(&mut self, strength: MusicStrength) {
        self.music_strength = strength;
    }

    /// Returns the active [`MusicStrength`].
    #[inline]
    pub fn music_strength(&self) -> MusicStrength {
        self.music_strength
    }

    /// Returns the model variant identifier.
    pub fn model_id(&self) -> ModelId {
        self.model_id
    }

    /// Returns `true` when dual-mono deduplication is active.
    pub fn is_dual_mono_active(&self) -> bool {
        !self.dual_mono.is_diverged()
    }

    /// Resets both channels and the dual-mono tracker.
    pub fn reset(&mut self) {
        self.ch_l.reset(&self.init_state);
        self.ch_r.reset(&self.init_state);
        self.dual_mono.reset();
    }

    /// Processes one 480-sample stereo hop at 48 kHz.
    ///
    /// Returns `Ok(true)` if dual-mono deduplication was active for this hop.
    pub fn process_hop<S: NeuralSession>(
        &mut self,
        session: &mut S,
        in_l: &[f32],
        in_r: &[f32],
        out_l: &mut [f32],
        out_r: &mut [f32],
    ) -> Result<bool, S::Error> {
        if in_l.len() < HOP_SIZE
            || in_r.len() < HOP_SIZE
            || out_l.len() < HOP_SIZE
            || out_r.len() < HOP_SIZE
        {
            return Ok(false);
        }

        let decision = self.dual_mono.step(&in_l[..HOP_SIZE], &in_r[..HOP_SIZE]);
        if decision.sync_right_from_left {
            self.ch_r.copy_from(&self.ch_l);
        }

        run_dpdf_channel(
            session,
            &self.init_state,
            &mut self.fft,
            &self.win,
            &mut self.windowed,
            &mut self.spec_ri,
            &mut self.spec_del,
            &mut self.spec_out,
            &mut self.time_frame,
            &mut self.scaled_hop,
            self.music_strength,
            &mut self.ch_l,
            &in_l[..HOP_SIZE],
            &mut out_l[..HOP_SIZE],
        )?;

        if decision.run_right {
            run_dpdf_channel(
                session,
                &self.init_state,
                &mut self.fft,
                &self.win,
                &mut self.windowed,
                &mut self.spec_ri,
                &mut self.spec_del,
                &mut self.spec_out,
                &mut self.time_frame,
                &mut self.scaled_hop,
                self.music_strength,
                &mut self.ch_r,
                &in_r[..HOP_SIZE],
                &mut out_r[..HOP_SIZE],
            )?;
        } else {
            out_r[..HOP_SIZE].copy_from_slice(&out_l[..HOP_SIZE]);
        }

        Ok(!decision.run_right)
    }
}

#[allow(clippy::too_many_arguments)]
fn run_dpdf_channel<S: NeuralSession>(
    session: &mut S,
    init_state: &[f32],
    fft: &mut Fft960,
    win: &[f32; FFT_LEN_960],
    windowed: &mut [f32; FFT_LEN_960],
    spec_ri: &mut [f32; FREQ_BINS_960 * 2],
    spec_del: &mut [f32; FREQ_BINS_960 * 2],
    spec_out: &mut [f32; FREQ_BINS_960 * 2],
    time_frame: &mut [f32; FFT_LEN_960],
    scaled_hop: &mut [f32; HOP_SIZE],
    music_strength: MusicStrength,
    ch: &mut DpdfChannelState,
    hop_in: &[f32],
    hop_out: &mut [f32],
) -> Result<(), S::Error> {
    let mut sum_sq = 0.0_f64;
    for &raw in hop_in.iter().take(HOP_SIZE) {
        let s = sanitize_f32(raw) as f64;
        sum_sq += s * s;
    }
    let rms = (sum_sq / HOP_SIZE as f64 + 1e-12).sqrt();
    if rms > 0.002 {
        let alpha = if rms > ch.agc_env { 0.08 } else { 0.005 };
        ch.agc_env = (1.0 - alpha) * ch.agc_env + alpha * rms;
    }
    if rms < 0.004_f64.max(ch.agc_env * 0.05) {
        ch.quiet_hops += 1;
        if ch.quiet_hops >= 8 {
            let state = ch.active_state_mut();
            for (s, &init_v) in state.iter_mut().zip(init_state.iter()) {
                *s = (0.85_f64 * (*s as f64) + 0.15_f64 * (init_v as f64)) as f32;
            }
        }
    } else {
        ch.quiet_hops = 0;
    }

    let g = if ch.agc_env < AGC_KNEE_HIGH {
        let raw_g = (AGC_TARGET_RMS / ch.agc_env.max(AGC_MIN_ENV)).clamp(1.0, AGC_MAX_GAIN);
        let t = ((AGC_KNEE_HIGH - ch.agc_env) / (AGC_KNEE_HIGH - AGC_KNEE_LOW)).clamp(0.0, 1.0);
        let knee = t * t * (3.0 - 2.0 * t);
        1.0 + (raw_g - 1.0) * knee
    } else {
        1.0
    };
    let start_in = ch.prev_in_gain;
    let in_step = (g - start_in) / HOP_SIZE as f64;
    for i in 0..HOP_SIZE {
        let sample_gain = start_in + in_step * (i + 1) as f64;
        scaled_hop[i] = (sanitize_f32(hop_in[i]) as f64 * sample_gain) as f32;
    }
    ch.prev_in_gain = g;
    let g_out = ch.gain_ring[ch.gain_ring_pos] as f64;
    ch.gain_ring[ch.gain_ring_pos] = g as f32;
    ch.gain_ring_pos = (ch.gain_ring_pos + 1) % AGC_DELAY_HOPS;

    ch.in_buf.copy_within(HOP_SIZE.., 0);
    ch.in_buf[HOP_SIZE..].copy_from_slice(scaled_hop);

    for i in 0..FFT_LEN_960 {
        windowed[i] = ch.in_buf[i] * win[i];
    }
    fft.rfft(windowed, spec_ri);

    let ring_off = ch.spec_ring_pos * SPEC_STRIDE;
    spec_del.copy_from_slice(&ch.spec_ring[ring_off..ring_off + SPEC_STRIDE]);
    ch.spec_ring[ring_off..ring_off + SPEC_STRIDE].copy_from_slice(spec_ri);
    ch.spec_ring_pos = (ch.spec_ring_pos + 1) % SPEC_RING_LEN;

    {
        let (state_in, state_out) = ch.in_out_states();
        let inputs: [&[f32]; 2] = [spec_ri, state_in];
        let mut outputs: [&mut [f32]; 2] = [spec_out, state_out];
        session.run(&inputs, &mut outputs)?;
    }
    ch.flip_state();

    let bad_spec = sanitize_slice(spec_out);
    let bad_state = sanitize_slice(ch.active_state_mut());
    if bad_spec || bad_state {
        ch.reset(init_state);
        hop_out[..HOP_SIZE].fill(0.0);
        return Ok(());
    }

    let (pf_strength, pf_thresh, pf_floor, pf_hi_boost) = match music_strength {
        MusicStrength::Off => (0.0_f64, 0.68_f64, 1.0_f64, 1.0_f64),
        MusicStrength::Gentle => (0.45, 0.60, 0.10, 1.10),
        MusicStrength::Balanced => (1.10, 0.68, 0.035, 1.30),
        MusicStrength::Ultra => (1.70, 0.72, 0.015, 1.45),
    };
    if pf_strength > 0.0 && ch.frames_processed >= SPEC_RING_LEN as u64 {
        let mut e_in_tot = 1e-12_f64;
        let mut e_out_tot = 0.0_f64;
        for k in 2..240 {
            let i_re = spec_del[k * 2] as f64;
            let i_im = spec_del[k * 2 + 1] as f64;
            let o_re = spec_out[k * 2] as f64;
            let o_im = spec_out[k * 2 + 1] as f64;
            e_in_tot += i_re * i_re + i_im * i_im + 1e-12;
            e_out_tot += o_re * o_re + o_im * o_im;
        }
        let frame_sup = 1.0 - (e_out_tot / e_in_tot).sqrt().min(1.0);
        ch.pf_frame_ema = 0.70 * ch.pf_frame_ema + 0.30 * frame_sup;
        let frame_gate = ((ch.pf_frame_ema - 0.12) / 0.25).clamp(0.0, 1.0);

        if frame_gate > 0.0 {
            let mut pf_mask = [1.0_f64; FREQ_BINS_960];
            for (k, slot) in pf_mask.iter_mut().enumerate() {
                let i_re = spec_del[k * 2] as f64;
                let i_im = spec_del[k * 2 + 1] as f64;
                let o_re = spec_out[k * 2] as f64;
                let o_im = spec_out[k * 2 + 1] as f64;
                let p_in = i_re * i_re + i_im * i_im + 1e-12;
                let p_out = o_re * o_re + o_im * o_im;
                let mag_in = p_in.sqrt();
                let mag_out = (p_out + 1e-12).sqrt();
                let g_bin = (mag_out / (mag_in + 1e-6)).min(1.0);
                if g_bin < pf_thresh {
                    let coh_pos =
                        ((o_re * i_re + o_im * i_im) / (mag_out * mag_in + 1e-9)).clamp(0.0, 1.0);
                    let norm_g = (g_bin / pf_thresh).clamp(1e-4, 1.0);
                    let band_w = if (12..65).contains(&k) {
                        pf_hi_boost
                    } else {
                        1.0
                    };
                    let eff_exp = pf_strength * (0.35 + 0.65 * coh_pos) * band_w;
                    let m_pf = norm_g.powf(eff_exp).max(pf_floor);
                    *slot = 1.0 - frame_gate * (1.0 - m_pf);
                }
            }
            for k in 0..FREQ_BINS_960 {
                let prev = if k > 0 { pf_mask[k - 1] } else { pf_mask[k] };
                let next = if k + 1 < FREQ_BINS_960 {
                    pf_mask[k + 1]
                } else {
                    pf_mask[k]
                };
                let smooth_m = 0.25 * prev + 0.50 * pf_mask[k] + 0.25 * next;
                spec_out[k * 2] = (spec_out[k * 2] as f64 * smooth_m) as f32;
                spec_out[k * 2 + 1] = (spec_out[k * 2 + 1] as f64 * smooth_m) as f32;
            }
        }
    }
    ch.frames_processed += 1;

    fft.irfft(spec_out, time_frame);
    for i in 0..FFT_LEN_960 {
        ch.out_buf[i] += time_frame[i] * win[i];
    }

    let inv_gain = 1.0 / g_out;
    let start_inv = ch.prev_inv_gain;
    let inv_step = (inv_gain - start_inv) / HOP_SIZE as f64;
    for i in 0..HOP_SIZE {
        hop_out[i] = (ch.out_buf[i] as f64 * (start_inv + inv_step * (i + 1) as f64)) as f32;
    }
    sanitize_slice(&mut hop_out[..HOP_SIZE]);

    ch.prev_inv_gain = inv_gain;
    ch.out_buf.copy_within(HOP_SIZE.., 0);
    ch.out_buf[HOP_SIZE..].fill(0.0);
    Ok(())
}
