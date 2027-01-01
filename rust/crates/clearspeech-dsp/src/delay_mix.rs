//! Delay-compensated stereo Dry/Wet mixer with Instant Bypass matching `src/dsp/delay-mix.ts`.

use core::f64::consts::{PI, SQRT_2};

use crate::audio_scene::AudioSceneEngine;
use crate::auto_leveler::AutoLeveler;
use crate::clean_speech_guard::CleanSpeechGuard;
use crate::sanitize::sanitize_f32;
use crate::MusicStrength;

#[derive(Debug, Clone)]
struct StereoBiquad {
    b0: f64,
    b1: f64,
    b2: f64,
    a1: f64,
    a2: f64,
    z1_l: f64,
    z2_l: f64,
    z1_r: f64,
    z2_r: f64,
}

impl StereoBiquad {
    fn new() -> Self {
        Self {
            b0: 1.0,
            b1: 0.0,
            b2: 0.0,
            a1: 0.0,
            a2: 0.0,
            z1_l: 0.0,
            z2_l: 0.0,
            z1_r: 0.0,
            z2_r: 0.0,
        }
    }

    fn reset(&mut self) {
        self.z1_l = 0.0;
        self.z2_l = 0.0;
        self.z1_r = 0.0;
        self.z2_r = 0.0;
    }

    fn configure_highpass(&mut self, sample_rate: u32, fc: f64, q: f64) {
        let sr = (sample_rate.max(8_000)) as f64;
        let w0 = (2.0 * PI * fc.min(sr * 0.45)) / sr;
        let cos_w0 = w0.cos();
        let alpha = w0.sin() / (2.0 * q);
        let a0 = 1.0 + alpha;
        self.b0 = (1.0 + cos_w0) * 0.5 / a0;
        self.b1 = -(1.0 + cos_w0) / a0;
        self.b2 = (1.0 + cos_w0) * 0.5 / a0;
        self.a1 = (-2.0 * cos_w0) / a0;
        self.a2 = (1.0 - alpha) / a0;
    }

    fn configure_peaking_eq(&mut self, sample_rate: u32, fc: f64, q: f64, gain_db: f64) {
        let sr = (sample_rate.max(8_000)) as f64;
        let a = 10.0_f64.powf(gain_db / 40.0);
        let w0 = (2.0 * PI * fc.min(sr * 0.45)) / sr;
        let cos_w0 = w0.cos();
        let alpha = w0.sin() / (2.0 * q);
        let a0 = 1.0 + alpha / a;
        self.b0 = (1.0 + alpha * a) / a0;
        self.b1 = (-2.0 * cos_w0) / a0;
        self.b2 = (1.0 - alpha * a) / a0;
        self.a1 = (-2.0 * cos_w0) / a0;
        self.a2 = (1.0 - alpha / a) / a0;
    }

    #[inline]
    fn step_l(&mut self, x: f64) -> f64 {
        let y = self.b0 * x + self.z1_l;
        self.z1_l = sanitize_f32((self.b1 * x - self.a1 * y + self.z2_l) as f32) as f64;
        self.z2_l = sanitize_f32((self.b2 * x - self.a2 * y) as f32) as f64;
        sanitize_f32(y as f32) as f64
    }

    #[inline]
    fn step_r(&mut self, x: f64) -> f64 {
        let y = self.b0 * x + self.z1_r;
        self.z1_r = sanitize_f32((self.b1 * x - self.a1 * y + self.z2_r) as f32) as f64;
        self.z2_r = sanitize_f32((self.b2 * x - self.a2 * y) as f32) as f64;
        sanitize_f32(y as f32) as f64
    }
}

/// Pre-allocated stereo ring delay line.
#[derive(Debug, Clone)]
pub struct StereoDelayLine {
    capacity: usize,
    buf_l: Box<[f32]>,
    buf_r: Box<[f32]>,
    write_idx: usize,
    active_delay: Option<usize>,
    prev_delay: usize,
    xfade_pos: usize,
    xfade_len: usize,
}

impl StereoDelayLine {
    /// Creates a stereo delay line with `max_delay_samples` capacity (clamped to `>= 1`).
    pub fn new(max_delay_samples: usize) -> Self {
        let capacity = max_delay_samples.max(1);
        let xfade_len = 64;
        Self {
            capacity,
            buf_l: vec![0.0_f32; capacity].into_boxed_slice(),
            buf_r: vec![0.0_f32; capacity].into_boxed_slice(),
            write_idx: 0,
            active_delay: None,
            prev_delay: 0,
            xfade_pos: xfade_len,
            xfade_len,
        }
    }

    /// Clears the delay buffers and resets the write cursor.
    pub fn reset(&mut self) {
        self.buf_l.fill(0.0);
        self.buf_r.fill(0.0);
        self.write_idx = 0;
        self.active_delay = None;
        self.prev_delay = 0;
        self.xfade_pos = self.xfade_len;
    }

    /// Pushes `(in_l, in_r)` and reads the sample delayed by `delay_samples`
    /// with a 64-sample click-free crossfade when `delay_samples` changes dynamically.
    #[inline]
    pub fn push_and_read(&mut self, in_l: f32, in_r: f32, delay_samples: usize) -> (f32, f32) {
        self.buf_l[self.write_idx] = in_l;
        self.buf_r[self.write_idx] = in_r;
        let clamped_delay = delay_samples.min(self.capacity - 1);

        let active = match self.active_delay {
            None => {
                self.active_delay = Some(clamped_delay);
                self.prev_delay = clamped_delay;
                self.xfade_pos = self.xfade_len;
                clamped_delay
            }
            Some(prev) if prev != clamped_delay => {
                self.prev_delay = prev;
                self.active_delay = Some(clamped_delay);
                self.xfade_pos = 0;
                clamped_delay
            }
            Some(cur) => cur,
        };

        let read_idx = (self.write_idx + self.capacity - active) % self.capacity;
        let mut out_l = self.buf_l[read_idx];
        let mut out_r = self.buf_r[read_idx];

        if self.xfade_pos < self.xfade_len {
            let prev_idx = (self.write_idx + self.capacity - self.prev_delay) % self.capacity;
            let a = (self.xfade_pos + 1) as f32 / (self.xfade_len as f32);
            out_l = self.buf_l[prev_idx] * (1.0 - a) + out_l * a;
            out_r = self.buf_r[prev_idx] * (1.0 - a) + out_r * a;
            self.xfade_pos += 1;
        }

        self.write_idx = (self.write_idx + 1) % self.capacity;
        (out_l, out_r)
    }
}

/// Hyperbolic soft-knee limiter strictly transparent below `0.98` and capping peaks `< 1.0`.
///
/// Non-finite and subnormal inputs are sanitized to `0.0`.
#[inline]
pub fn safety_peak_limit(x: f32) -> f32 {
    let x = sanitize_f32(x);
    const THRESHOLD: f32 = 0.98;
    let ax = x.abs();
    if ax <= THRESHOLD {
        return x;
    }
    let excess = ax - THRESHOLD;
    let compressed = THRESHOLD + (0.02 * excess) / (0.02 + excess);
    if x < 0.0 {
        -compressed
    } else {
        compressed
    }
}

/// Accumulated block-level audio energy metrics for telemetry.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct BlockAudioMetrics {
    /// Sum of stereo-averaged squared input samples.
    pub sum_in_sq: f64,
    /// Sum of stereo-averaged squared output samples.
    pub sum_out_sq: f64,
    /// Sum of stereo-averaged squared `(output - delayed_dry)` difference samples.
    pub sum_diff_sq: f64,
    /// Total stereo sample frames accumulated.
    pub sample_count: usize,
    /// Number of samples compressed by [`safety_peak_limit`] (`|x| > 0.98`).
    pub peak_limiter_hits: usize,
}

const ENHANCED_DUCK_FLOOR: f64 = 0.14;
const PAUSE_ENTER_RATIO: f64 = 0.08;
const PAUSE_ENTER_WET_MAX: f64 = 0.010;
const PAUSE_ENTER_HOPS: usize = 3;
const PAUSE_OPEN_MOD_RATIO: f64 = 0.12;
const PAUSE_OPEN_QUIET_WET_MIN: f64 = 0.006;
const PAUSE_OPEN_QUIET_RATIO: f64 = 0.035;
const PAUSE_OPEN_MOD_HOPS: usize = 2;
const PAUSE_OPEN_STRONG_RATIO: f64 = 0.30;
const PAUSE_OPEN_STRONG_WET_MIN: f64 = 0.006;
const PAUSE_LOSS_RES_HOPS: usize = 2;
const PAUSE_FAST_WET_MIN: f64 = 0.004;
const PAUSE_FAST_RATIO: f64 = 0.35;
const PAUSE_FAST_QUIET_WET_MIN: f64 = 0.010;
const PAUSE_FAST_QUIET_RATIO: f64 = 0.07;
const PAUSE_FAST_PREOPEN_GAIN: f64 = 0.60;
const PAUSE_CLOSE_SEC: f64 = 0.040;
const PAUSE_OPEN_SEC: f64 = 0.003;

const STEREO_K_MIN: f64 = 0.18;
const STEREO_K_MILD: f64 = 0.55;
const STEREO_MSR_LO: f64 = 0.80;
const STEREO_MSR_HI: f64 = 1.00;
const STEREO_WET_RMS_MIN: f64 = 0.006;
const STEREO_ENTER_CORR: f64 = 0.75;
const STEREO_EXIT_CORR: f64 = 0.60;
const STEREO_ENTER_IMBAL_DB: f64 = 3.2;
const STEREO_EXIT_IMBAL_DB: f64 = 4.8;
const STEREO_ENTER_HOPS: usize = 3;
const STEREO_NARROW_SEC: f64 = 0.020;
const STEREO_OPEN_SEC: f64 = 0.005;

#[inline]
const fn duck_floor_for_strength(strength: MusicStrength) -> f64 {
    match strength {
        MusicStrength::Off => 1.0,
        MusicStrength::Gentle => 0.78,
        MusicStrength::Balanced => 0.55,
        MusicStrength::Ultra => 0.32,
    }
}

/// Delay-compensated stereo Dry/Wet mixer with Instant Bypass and optional [`CleanSpeechGuard`] or [`AudioSceneEngine`].
#[derive(Debug, Clone)]
pub struct DelayCompensatedMixer {
    dry_delay: StereoDelayLine,
    delay_samples: usize,
    sample_rate: u32,
    hop_samples: usize,
    bypass: bool,
    wet_mix: f64,
    current_wet_gain: f64,
    ramp_step: f64,
    underrun_ramp_step: f64,
    clean_speech_guard: Option<CleanSpeechGuard>,
    audio_scene: Option<AudioSceneEngine>,
    auto_leveler: Option<AutoLeveler>,
    last_peak_limited: bool,
    last_wet_l: f32,
    last_wet_r: f32,
    music_strength: MusicStrength,
    voice_clarity: bool,
    sub_bass_hpf: StereoBiquad,
    clarity_eq: StereoBiquad,
    duck_sum_d_sq: f64,
    duck_sum_r_sq: f64,
    duck_sum_w_sq: f64,
    duck_sfx_sum: f64,
    duck_count: usize,
    duck_hold_hops: usize,
    duck_target: f64,
    duck_gain: f64,
    enhanced_auto_dsp: bool,
    pause_fast_samples: usize,
    pause_close_step: f64,
    pause_open_step: f64,
    pause_sum_d_sq: f64,
    pause_sum_rl_sq: f64,
    pause_sum_rr_sq: f64,
    pause_sum_hl_sq: f64,
    pause_sum_hr_sq: f64,
    pause_count: usize,
    pause_fast_sum_wl_sq: f64,
    pause_fast_sum_wr_sq: f64,
    pause_fast_sum_rl_sq: f64,
    pause_fast_sum_rr_sq: f64,
    pause_fast_count: usize,
    pause_closed: bool,
    pause_fast_preopen: bool,
    pause_hop_vetoed: bool,
    stereo_hop_vetoed: bool,
    pause_enter_hops: usize,
    pause_open_hops: usize,
    pause_no_res_hops: usize,
    stereo_smooth_old: f64,
    stereo_smooth_new: f64,
    stereo_narrow_step: f64,
    stereo_open_step: f64,
    stereo_sum_ll: f64,
    stereo_sum_rr: f64,
    stereo_sum_lr: f64,
    stereo_count: usize,
    stereo_ema_ll: f64,
    stereo_ema_rr: f64,
    stereo_ema_lr: f64,
    stereo_center_hops: usize,
    stereo_k_target: f64,
    stereo_k: f64,
    stereo_msr_er_ema: f64,
    stereo_msr_ew_ema: f64,
    last_pause_er: f64,
    clarity_mix: f64,
    red_dry_sq: f64,
    red_out_sq: f64,
    red_g_eff_sum: f64,
    red_count: usize,
    red_dry_ema: f64,
    red_out_ema: f64,
    music_reduction_db: f64,
}

impl DelayCompensatedMixer {
    /// Creates a new mixer with `initial_delay_samples` and `max_delay_samples` ring capacity.
    pub fn new(initial_delay_samples: usize, max_delay_samples: usize) -> Self {
        let mut mixer = Self {
            dry_delay: StereoDelayLine::new(max_delay_samples),
            delay_samples: initial_delay_samples,
            sample_rate: 48_000,
            hop_samples: 480,
            bypass: false,
            wet_mix: 1.0,
            current_wet_gain: 1.0,
            ramp_step: 1.0 / 64.0,
            underrun_ramp_step: 1.0 / 128.0,
            clean_speech_guard: None,
            audio_scene: None,
            auto_leveler: None,
            last_peak_limited: false,
            last_wet_l: 0.0,
            last_wet_r: 0.0,
            music_strength: MusicStrength::Off,
            voice_clarity: false,
            sub_bass_hpf: StereoBiquad::new(),
            clarity_eq: StereoBiquad::new(),
            duck_sum_d_sq: 0.0,
            duck_sum_r_sq: 0.0,
            duck_sum_w_sq: 0.0,
            duck_sfx_sum: 0.0,
            duck_count: 0,
            duck_hold_hops: 0,
            duck_target: 1.0,
            duck_gain: 1.0,
            enhanced_auto_dsp: false,
            pause_fast_samples: 96,
            pause_close_step: (1.0 - ENHANCED_DUCK_FLOOR) / 1920.0,
            pause_open_step: (1.0 - ENHANCED_DUCK_FLOOR) / 144.0,
            pause_sum_d_sq: 0.0,
            pause_sum_rl_sq: 0.0,
            pause_sum_rr_sq: 0.0,
            pause_sum_hl_sq: 0.0,
            pause_sum_hr_sq: 0.0,
            pause_count: 0,
            pause_fast_sum_wl_sq: 0.0,
            pause_fast_sum_wr_sq: 0.0,
            pause_fast_sum_rl_sq: 0.0,
            pause_fast_sum_rr_sq: 0.0,
            pause_fast_count: 0,
            pause_closed: false,
            pause_fast_preopen: false,
            pause_hop_vetoed: false,
            stereo_hop_vetoed: false,
            pause_enter_hops: 0,
            pause_open_hops: 0,
            pause_no_res_hops: 0,
            stereo_smooth_old: (-0.01_f64 / 0.04_f64).exp(),
            stereo_smooth_new: 1.0 - (-0.01_f64 / 0.04_f64).exp(),
            stereo_narrow_step: (1.0 - STEREO_K_MIN) / 2880.0,
            stereo_open_step: (1.0 - STEREO_K_MIN) / 240.0,
            stereo_sum_ll: 0.0,
            stereo_sum_rr: 0.0,
            stereo_sum_lr: 0.0,
            stereo_count: 0,
            stereo_ema_ll: 0.0,
            stereo_ema_rr: 0.0,
            stereo_ema_lr: 0.0,
            stereo_center_hops: 0,
            stereo_k_target: 1.0,
            stereo_k: 1.0,
            stereo_msr_er_ema: 0.0,
            stereo_msr_ew_ema: 0.0,
            last_pause_er: 0.0,
            clarity_mix: 0.0,
            red_dry_sq: 0.0,
            red_out_sq: 0.0,
            red_g_eff_sum: 0.0,
            red_count: 0,
            red_dry_ema: 0.0,
            red_out_ema: 0.0,
            music_reduction_db: 0.0,
        };
        mixer.set_sample_rate(48_000);
        mixer
    }

    /// Updates sample rate for biquad filter coefficients and hop sizing.
    pub fn set_sample_rate(&mut self, sample_rate: u32) {
        self.sample_rate = sample_rate.max(8_000);
        let sr_f = self.sample_rate as f64;
        self.hop_samples = (sr_f * 0.01).round().max(128.0) as usize;
        self.pause_fast_samples = (sr_f * 0.002).round().max(16.0) as usize;
        let span = 1.0 - ENHANCED_DUCK_FLOOR;
        self.pause_close_step = (span / (sr_f * PAUSE_CLOSE_SEC).max(1.0)).clamp(1e-6, 1.0);
        self.pause_open_step = (span / (sr_f * PAUSE_OPEN_SEC).max(1.0)).clamp(1e-6, 1.0);
        let k_span = 1.0 - STEREO_K_MIN;
        self.stereo_narrow_step = (k_span / (sr_f * STEREO_NARROW_SEC).max(1.0)).clamp(1e-6, 1.0);
        self.stereo_open_step = (k_span / (sr_f * STEREO_OPEN_SEC).max(1.0)).clamp(1e-6, 1.0);
        self.sub_bass_hpf
            .configure_highpass(self.sample_rate, 75.0, 1.0 / SQRT_2);
        self.clarity_eq
            .configure_peaking_eq(self.sample_rate, 2800.0, 0.9, 2.0);
    }

    /// Explicitly enables or disables enhanced Auto-mode pause/stereo DSP
    /// (intended solely for `dpdfnet_hr` / `dpdfnet8_hr` with `Balanced` and scenes enabled).
    /// Default is `false`; preserved across `reset()`.
    pub fn set_enhanced_auto_dsp(&mut self, enabled: bool) {
        if self.enhanced_auto_dsp != enabled {
            self.enhanced_auto_dsp = enabled;
            self.reset_enhanced_state();
        }
    }

    /// Returns whether enhanced Auto-mode DSP opt-in flag is set.
    #[inline]
    pub fn enhanced_auto_dsp(&self) -> bool {
        self.enhanced_auto_dsp
    }

    /// Clears enhanced pause/stereo evidence and resets enhanced targets to unity
    /// without disturbing the delay line or the `enhanced_auto_dsp` opt-in flag.
    pub fn reset_enhanced_state(&mut self) {
        self.clear_pause_evidence();
        self.clear_stereo_evidence();
        self.pause_hop_vetoed = self.pause_count > 0;
        self.stereo_hop_vetoed = self.stereo_count > 0;
        self.duck_target = 1.0;
        self.stereo_k_target = 1.0;
    }

    #[inline]
    fn clear_stereo_evidence(&mut self) {
        self.stereo_sum_ll = 0.0;
        self.stereo_sum_rr = 0.0;
        self.stereo_sum_lr = 0.0;
        self.stereo_ema_ll = 0.0;
        self.stereo_ema_rr = 0.0;
        self.stereo_ema_lr = 0.0;
        self.stereo_center_hops = 0;
        self.stereo_msr_er_ema = 0.0;
        self.stereo_msr_ew_ema = 0.0;
        self.last_pause_er = 0.0;
    }

    #[inline]
    fn clear_pause_evidence(&mut self) {
        self.pause_sum_d_sq = 0.0;
        self.pause_sum_rl_sq = 0.0;
        self.pause_sum_rr_sq = 0.0;
        self.pause_sum_hl_sq = 0.0;
        self.pause_sum_hr_sq = 0.0;
        self.pause_fast_sum_wl_sq = 0.0;
        self.pause_fast_sum_wr_sq = 0.0;
        self.pause_fast_sum_rl_sq = 0.0;
        self.pause_fast_sum_rr_sq = 0.0;
        self.pause_fast_count = 0;
        self.pause_closed = false;
        self.pause_fast_preopen = false;
        self.pause_enter_hops = 0;
        self.pause_open_hops = 0;
        self.pause_no_res_hops = 0;
    }

    #[inline]
    fn is_enhanced_active(&self) -> bool {
        self.enhanced_auto_dsp
            && self.music_strength == MusicStrength::Balanced
            && self
                .audio_scene
                .as_ref()
                .is_some_and(AudioSceneEngine::is_enabled)
    }

    /// Sets the music suppression post-processing strength (`Off`, `Gentle`, `Balanced`, `Ultra`).
    pub fn set_music_strength(&mut self, strength: MusicStrength) {
        let changed = self.music_strength != strength;
        self.music_strength = strength;
        if strength == MusicStrength::Off {
            self.duck_hold_hops = 0;
            self.duck_target = 1.0;
        }
        if changed {
            self.reset_enhanced_state();
        }
    }

    /// Returns the active [`MusicStrength`].
    #[inline]
    pub fn music_strength(&self) -> MusicStrength {
        self.music_strength
    }

    /// Enables or disables the +2 dB @ 2.8 kHz Voice Clarity presence boost.
    pub fn set_voice_clarity(&mut self, enabled: bool) {
        self.voice_clarity = enabled;
    }

    /// Returns whether Voice Clarity presence boost is enabled.
    #[inline]
    pub fn voice_clarity(&self) -> bool {
        self.voice_clarity
    }

    /// Returns the live measured music reduction in dB (`[0.0, 45.0]`).
    #[inline]
    pub fn music_reduction_db(&self) -> f64 {
        self.music_reduction_db
    }

    /// Attaches or detaches a [`CleanSpeechGuard`].
    pub fn set_clean_speech_guard(&mut self, guard: Option<CleanSpeechGuard>) {
        self.clean_speech_guard = guard;
    }

    /// Returns a shared reference to the attached guard, if any.
    pub fn guard(&self) -> Option<&CleanSpeechGuard> {
        self.clean_speech_guard.as_ref()
    }

    /// Returns a mutable reference to the attached guard, if any.
    pub fn guard_mut(&mut self) -> Option<&mut CleanSpeechGuard> {
        self.clean_speech_guard.as_mut()
    }

    /// Attaches or detaches an [`AudioSceneEngine`].
    pub fn set_audio_scene(&mut self, scene: Option<AudioSceneEngine>) {
        self.audio_scene = scene;
    }

    /// Returns a shared reference to the attached [`AudioSceneEngine`], if any.
    pub fn audio_scene(&self) -> Option<&AudioSceneEngine> {
        self.audio_scene.as_ref()
    }

    /// Returns a mutable reference to the attached [`AudioSceneEngine`], if any.
    pub fn audio_scene_mut(&mut self) -> Option<&mut AudioSceneEngine> {
        self.audio_scene.as_mut()
    }

    /// Attaches or detaches a post-mix [`AutoLeveler`].
    pub fn set_auto_leveler(&mut self, leveler: Option<AutoLeveler>) {
        self.auto_leveler = leveler;
    }

    /// Returns a shared reference to the attached [`AutoLeveler`], if any.
    pub fn auto_leveler(&self) -> Option<&AutoLeveler> {
        self.auto_leveler.as_ref()
    }

    /// Returns `true` if the most recent processed block triggered [`safety_peak_limit`].
    pub fn last_peak_limited(&self) -> bool {
        self.last_peak_limited
    }

    /// Sets the dry delay compensation in samples.
    pub fn set_delay_samples(&mut self, samples: usize) {
        if self.delay_samples != samples {
            self.delay_samples = samples;
            self.reset_enhanced_state();
        }
    }

    /// Returns the active dry delay compensation in samples.
    pub fn delay_samples(&self) -> usize {
        self.delay_samples
    }

    /// Returns the measured latency in milliseconds at `sample_rate` Hz.
    pub fn measured_latency_ms(&self, sample_rate: u32) -> f64 {
        if sample_rate == 0 {
            return 0.0;
        }
        (self.delay_samples as f64 / sample_rate as f64) * 1000.0
    }

    /// Enables or disables Instant Bypass (preserving `delay_samples`).
    pub fn set_bypass(&mut self, enabled: bool) {
        if enabled && !self.bypass {
            self.reset_enhanced_state();
        }
        self.bypass = enabled;
    }

    /// Returns whether Instant Bypass is enabled.
    pub fn is_bypassed(&self) -> bool {
        self.bypass
    }

    /// Sets the Dry/Wet mix fraction clamped to `[0.0, 1.0]`.
    pub fn set_wet_mix(&mut self, wet: f32) {
        let w = sanitize_f32(wet) as f64;
        self.wet_mix = w.clamp(0.0, 1.0);
    }

    /// Returns the Dry/Wet mix fraction in `[0.0, 1.0]`.
    pub fn wet_mix(&self) -> f32 {
        self.wet_mix as f32
    }

    /// Resets the delay line, wet gain ramp, and attached guard / scene engine.
    pub fn reset(&mut self) {
        self.dry_delay.reset();
        self.current_wet_gain = if self.bypass { 0.0 } else { self.wet_mix };
        self.last_peak_limited = false;
        self.last_wet_l = 0.0;
        self.last_wet_r = 0.0;
        self.sub_bass_hpf.reset();
        self.clarity_eq.reset();
        self.duck_sum_d_sq = 0.0;
        self.duck_sum_r_sq = 0.0;
        self.duck_sum_w_sq = 0.0;
        self.duck_sfx_sum = 0.0;
        self.duck_count = 0;
        self.duck_hold_hops = 0;
        self.duck_target = 1.0;
        self.duck_gain = 1.0;
        self.clear_pause_evidence();
        self.clear_stereo_evidence();
        self.pause_count = 0;
        self.stereo_count = 0;
        self.pause_hop_vetoed = false;
        self.stereo_hop_vetoed = false;
        self.stereo_k_target = 1.0;
        self.stereo_k = 1.0;
        self.clarity_mix = 0.0;
        self.red_dry_sq = 0.0;
        self.red_out_sq = 0.0;
        self.red_g_eff_sum = 0.0;
        self.red_count = 0;
        self.red_dry_ema = 0.0;
        self.red_out_ema = 0.0;
        self.music_reduction_db = 0.0;
        if let Some(guard) = &mut self.clean_speech_guard {
            guard.reset();
        }
        if let Some(scene) = &mut self.audio_scene {
            scene.reset();
        }
        if let Some(leveler) = &mut self.auto_leveler {
            leveler.reset();
        }
    }

    /// Processes a stereo block.
    ///
    /// When `wet` is `None`, an underrun is assumed and the mixer smoothly ramps
    /// toward `dry_delayed` over ~480 samples. When steady-state bypassed
    /// (`g == 0.0`), outputs exact unmodified `dry_delayed` samples (no limiter).
    pub fn process_block(
        &mut self,
        in_l: &[f32],
        in_r: &[f32],
        wet: Option<(&[f32], &[f32])>,
        out_l: &mut [f32],
        out_r: &mut [f32],
        mut metrics: Option<&mut BlockAudioMetrics>,
    ) {
        let n = in_l.len().min(in_r.len()).min(out_l.len()).min(out_r.len());
        let wet_slices = wet.filter(|(wl, wr)| wl.len() >= n && wr.len() >= n);
        let is_underrun = !self.bypass && wet_slices.is_none();
        let target_wet = if self.bypass || is_underrun {
            0.0
        } else {
            self.wet_mix
        };
        let step = if is_underrun {
            self.underrun_ramp_step
        } else {
            self.ramp_step
        };
        let mut block_limiter_hits = 0usize;
        let duck_floor = duck_floor_for_strength(self.music_strength);
        let enhanced_active = self.is_enhanced_active();
        let active_duck_floor = if enhanced_active {
            ENHANCED_DUCK_FLOOR
        } else {
            duck_floor
        };

        for i in 0..n {
            let il = sanitize_f32(in_l[i]);
            let ir = sanitize_f32(in_r[i]);
            let (dl, dr) = self.dry_delay.push_and_read(il, ir, self.delay_samples);

            if self.current_wet_gain < target_wet {
                self.current_wet_gain = target_wet.min(self.current_wet_gain + step);
            } else if self.current_wet_gain > target_wet {
                self.current_wet_gain = target_wet.max(self.current_wet_gain - step);
            }

            let (guard_gain, sfx_restore) = if let Some((wl, wr)) = wet_slices {
                let res = if let Some(scene) = &mut self.audio_scene {
                    let gg = scene.step_sample(dl, dr, wl[i], wr[i]);
                    (gg, scene.sfx_restore())
                } else if let Some(guard) = &mut self.clean_speech_guard {
                    (guard.step_sample(dl, dr, wl[i], wr[i]), 0.0)
                } else {
                    (1.0, 0.0)
                };
                self.last_wet_l = sanitize_f32(wl[i]);
                self.last_wet_r = sanitize_f32(wr[i]);
                res
            } else {
                (1.0, 0.0)
            };

            let g = self.current_wet_gain * guard_gain;
            let g_eff = g * (1.0 - sfx_restore);

            let (w_raw_l, w_raw_r) = if let Some((wl, wr)) = wet_slices {
                (sanitize_f32(wl[i]) as f64, sanitize_f32(wr[i]) as f64)
            } else {
                (self.last_wet_l as f64, self.last_wet_r as f64)
            };

            let (hpf_l, hpf_r) =
                if self.music_strength != MusicStrength::Off && duck_floor < 1.0 && !self.bypass {
                    (
                        self.sub_bass_hpf.step_l(w_raw_l),
                        self.sub_bass_hpf.step_r(w_raw_r),
                    )
                } else {
                    (w_raw_l, w_raw_r)
                };

            let mut leveler_hold = false;
            if enhanced_active {
                let is_warmup = self.audio_scene.as_ref().is_some_and(|s| {
                    s.state() == crate::audio_scene::AudioSceneState::WarmupSync
                });
                let is_veto = self.bypass
                    || wet_slices.is_none()
                    || sfx_restore >= 0.05
                    || guard_gain < 0.95
                    || is_warmup
                    || self.current_wet_gain < 0.95;

                if is_veto {
                    self.clear_pause_evidence();
                    self.clear_stereo_evidence();
                    self.pause_hop_vetoed = true;
                    self.stereo_hop_vetoed = true;
                    self.duck_target = 1.0;
                    self.stereo_k_target = 1.0;
                    self.pause_count += 1;
                    self.stereo_count += 1;
                    if self.pause_count >= self.hop_samples {
                        self.pause_count = 0;
                        self.pause_hop_vetoed = false;
                    }
                    if self.stereo_count >= self.hop_samples {
                        self.stereo_count = 0;
                        self.stereo_hop_vetoed = false;
                    }
                } else {
                    let dl64 = dl as f64;
                    let dr64 = dr as f64;
                    let rl = dl64 - w_raw_l;
                    let rr = dr64 - w_raw_r;

                    self.pause_sum_d_sq += 0.5 * (dl64 * dl64 + dr64 * dr64);
                    self.pause_sum_rl_sq += rl * rl;
                    self.pause_sum_rr_sq += rr * rr;
                    self.pause_sum_hl_sq += hpf_l * hpf_l;
                    self.pause_sum_hr_sq += hpf_r * hpf_r;
                    self.pause_count += 1;

                    if self.pause_closed {
                        self.pause_fast_sum_wl_sq += w_raw_l * w_raw_l;
                        self.pause_fast_sum_wr_sq += w_raw_r * w_raw_r;
                        self.pause_fast_sum_rl_sq += rl * rl;
                        self.pause_fast_sum_rr_sq += rr * rr;
                        self.pause_fast_count += 1;
                        if self.pause_fast_count >= self.pause_fast_samples {
                            let fcnt = self.pause_fast_count as f64;
                            let fw_l = (self.pause_fast_sum_wl_sq / fcnt + 1e-12).sqrt();
                            let fw_r = (self.pause_fast_sum_wr_sq / fcnt + 1e-12).sqrt();
                            let fr_l = (self.pause_fast_sum_rl_sq / fcnt + 1e-12).sqrt();
                            let fr_r = (self.pause_fast_sum_rr_sq / fcnt + 1e-12).sqrt();
                            let fast_open = (fw_l > PAUSE_FAST_WET_MIN
                                && fw_l > PAUSE_FAST_RATIO * (fr_l + 1e-5))
                                || (fw_r > PAUSE_FAST_WET_MIN
                                    && fw_r > PAUSE_FAST_RATIO * (fr_r + 1e-5))
                                || (fw_l > PAUSE_FAST_QUIET_WET_MIN
                                    && fw_l > PAUSE_FAST_QUIET_RATIO * (fr_l + 1e-5))
                                || (fw_r > PAUSE_FAST_QUIET_WET_MIN
                                    && fw_r > PAUSE_FAST_QUIET_RATIO * (fr_r + 1e-5));
                            self.pause_fast_sum_wl_sq = 0.0;
                            self.pause_fast_sum_wr_sq = 0.0;
                            self.pause_fast_sum_rl_sq = 0.0;
                            self.pause_fast_sum_rr_sq = 0.0;
                            self.pause_fast_count = 0;
                            if fast_open {
                                self.pause_fast_preopen = true;
                                if self.duck_target < PAUSE_FAST_PREOPEN_GAIN {
                                    self.duck_target = PAUSE_FAST_PREOPEN_GAIN;
                                }
                            }
                        }
                    } else {
                        self.pause_fast_sum_wl_sq = 0.0;
                        self.pause_fast_sum_wr_sq = 0.0;
                        self.pause_fast_sum_rl_sq = 0.0;
                        self.pause_fast_sum_rr_sq = 0.0;
                        self.pause_fast_count = 0;
                    }

                    if self.pause_count >= self.hop_samples {
                        if self.pause_hop_vetoed {
                            self.pause_hop_vetoed = false;
                        } else {
                            let cnt = self.pause_count as f64;
                            let ex = (self.pause_sum_d_sq / cnt + 1e-12).sqrt();
                            let er =
                                (0.5 * (self.pause_sum_rl_sq + self.pause_sum_rr_sq) / cnt + 1e-12)
                                    .sqrt();
                            let ew_hp_l = (self.pause_sum_hl_sq / cnt + 1e-12).sqrt();
                            let ew_hp_r = (self.pause_sum_hr_sq / cnt + 1e-12).sqrt();
                            let ew_hp =
                                (0.5 * (self.pause_sum_hl_sq + self.pause_sum_hr_sq) / cnt + 1e-12)
                                    .sqrt();
                            let rf = er / (ex + 1e-5);
                            self.last_pause_er = er;
                            let res_dom = er > 0.006 && rf > 0.84;
                            let denom_er = er + 1e-5;
                            let ratio_l = ew_hp_l / denom_er;
                            let ratio_r = ew_hp_r / denom_er;

                            if !self.pause_closed {
                                let qualify_enter = res_dom
                                    && ew_hp < PAUSE_ENTER_RATIO * er
                                    && ew_hp < PAUSE_ENTER_WET_MAX
                                    && ratio_l < PAUSE_ENTER_RATIO
                                    && ratio_r < PAUSE_ENTER_RATIO
                                    && ew_hp_l < PAUSE_ENTER_WET_MAX
                                    && ew_hp_r < PAUSE_ENTER_WET_MAX;
                                if qualify_enter {
                                    self.pause_enter_hops = (self.pause_enter_hops + 1).min(10);
                                    if self.pause_enter_hops >= PAUSE_ENTER_HOPS {
                                        self.pause_closed = true;
                                        self.pause_fast_preopen = false;
                                        self.pause_open_hops = 0;
                                        self.pause_no_res_hops = 0;
                                        self.pause_fast_sum_wl_sq = 0.0;
                                        self.pause_fast_sum_wr_sq = 0.0;
                                        self.pause_fast_sum_rl_sq = 0.0;
                                        self.pause_fast_sum_rr_sq = 0.0;
                                        self.pause_fast_count = 0;
                                        self.duck_target = ENHANCED_DUCK_FLOOR;
                                    } else {
                                        self.duck_target = 1.0;
                                    }
                                } else {
                                    self.pause_enter_hops = 0;
                                    self.duck_target = 1.0;
                                }
                            } else {
                                let strong_open = (ratio_l > PAUSE_OPEN_STRONG_RATIO
                                    && ew_hp_l > PAUSE_OPEN_STRONG_WET_MIN)
                                    || (ratio_r > PAUSE_OPEN_STRONG_RATIO
                                        && ew_hp_r > PAUSE_OPEN_STRONG_WET_MIN);
                                let mod_open = ratio_l > PAUSE_OPEN_MOD_RATIO
                                    || ratio_r > PAUSE_OPEN_MOD_RATIO
                                    || (ew_hp_l > PAUSE_OPEN_QUIET_WET_MIN
                                        && ratio_l > PAUSE_OPEN_QUIET_RATIO)
                                    || (ew_hp_r > PAUSE_OPEN_QUIET_WET_MIN
                                        && ratio_r > PAUSE_OPEN_QUIET_RATIO);
                                if mod_open {
                                    self.pause_open_hops = (self.pause_open_hops + 1).min(10);
                                } else {
                                    self.pause_open_hops = 0;
                                }
                                if !res_dom {
                                    self.pause_no_res_hops = (self.pause_no_res_hops + 1).min(10);
                                } else {
                                    self.pause_no_res_hops = 0;
                                }
                                let fast_confirm = self.pause_fast_preopen
                                    && (ew_hp_l > PAUSE_FAST_WET_MIN
                                        || ew_hp_r > PAUSE_FAST_WET_MIN);
                                if strong_open
                                    || fast_confirm
                                    || self.pause_open_hops >= PAUSE_OPEN_MOD_HOPS
                                    || self.pause_no_res_hops >= PAUSE_LOSS_RES_HOPS
                                {
                                    self.pause_closed = false;
                                    self.pause_fast_preopen = false;
                                    self.pause_enter_hops = 0;
                                    self.pause_open_hops = 0;
                                    self.pause_no_res_hops = 0;
                                    self.duck_target = 1.0;
                                } else {
                                    self.pause_fast_preopen = false;
                                    self.duck_target = ENHANCED_DUCK_FLOOR;
                                }
                            }
                        }

                        self.pause_sum_d_sq = 0.0;
                        self.pause_sum_rl_sq = 0.0;
                        self.pause_sum_rr_sq = 0.0;
                        self.pause_sum_hl_sq = 0.0;
                        self.pause_sum_hr_sq = 0.0;
                        self.pause_count = 0;
                    }

                    // Step 3: Centered-voice wet side projection estimator (10 ms raw wet windows, 40 ms EMA)
                    self.stereo_sum_ll += w_raw_l * w_raw_l;
                    self.stereo_sum_rr += w_raw_r * w_raw_r;
                    self.stereo_sum_lr += w_raw_l * w_raw_r;
                    self.stereo_count += 1;
                    if self.stereo_count >= self.hop_samples {
                        let scnt = self.stereo_count as f64;
                        let win_ll = self.stereo_sum_ll / scnt;
                        let win_rr = self.stereo_sum_rr / scnt;
                        let win_lr = self.stereo_sum_lr / scnt;
                        let win_rms = (0.5 * (win_ll + win_rr) + 1e-12).sqrt();
                        self.stereo_sum_ll = 0.0;
                        self.stereo_sum_rr = 0.0;
                        self.stereo_sum_lr = 0.0;
                        self.stereo_count = 0;
                        if self.stereo_hop_vetoed {
                            self.stereo_hop_vetoed = false;
                        } else {
                            self.stereo_ema_ll = self.stereo_smooth_old * self.stereo_ema_ll
                                + self.stereo_smooth_new * win_ll;
                            self.stereo_ema_rr = self.stereo_smooth_old * self.stereo_ema_rr
                                + self.stereo_smooth_new * win_rr;
                            self.stereo_ema_lr = self.stereo_smooth_old * self.stereo_ema_lr
                                + self.stereo_smooth_new * win_lr;

                            let gate_open = !self.pause_closed && self.duck_target >= 1.0 - 1e-6;
                            let speech_active = win_rms > STEREO_WET_RMS_MIN && gate_open;
                            if speech_active {
                                if self.stereo_msr_ew_ema <= 1e-9 {
                                    self.stereo_msr_er_ema = self.last_pause_er;
                                    self.stereo_msr_ew_ema = win_rms;
                                } else {
                                    self.stereo_msr_er_ema =
                                        0.98 * self.stereo_msr_er_ema + 0.02 * self.last_pause_er;
                                    let ew_alpha = if win_rms > self.stereo_msr_ew_ema {
                                        0.08
                                    } else {
                                        0.003
                                    };
                                    self.stereo_msr_ew_ema = (1.0 - ew_alpha)
                                        * self.stereo_msr_ew_ema
                                        + ew_alpha * win_rms;
                                }
                            }
                            let denom = (self.stereo_ema_ll * self.stereo_ema_rr).max(0.0).sqrt();
                            let corr = if denom > 1e-12 {
                                (self.stereo_ema_lr / denom).clamp(-1.0, 1.0)
                            } else {
                                0.0
                            };
                            let rms_l = (self.stereo_ema_ll + 1e-12).sqrt();
                            let rms_r = (self.stereo_ema_rr + 1e-12).sqrt();
                            let imbal_db = (20.0 * (rms_l / rms_r).log10()).abs();

                            if !speech_active
                                || corr < STEREO_EXIT_CORR
                                || imbal_db > STEREO_EXIT_IMBAL_DB
                            {
                                self.stereo_center_hops = 0;
                                self.stereo_k_target = 1.0;
                            } else if corr > STEREO_ENTER_CORR && imbal_db < STEREO_ENTER_IMBAL_DB {
                                self.stereo_center_hops = (self.stereo_center_hops + 1).min(10);
                                if self.stereo_center_hops >= STEREO_ENTER_HOPS {
                                    let msr = self.stereo_msr_er_ema
                                        / (self.stereo_msr_ew_ema + 1e-5);
                                    let loud_t = ((msr - STEREO_MSR_LO)
                                        / (STEREO_MSR_HI - STEREO_MSR_LO))
                                        .clamp(0.0, 1.0);
                                    self.stereo_k_target =
                                        STEREO_K_MILD - loud_t * (STEREO_K_MILD - STEREO_K_MIN);
                                }
                            } else {
                                // Hysteresis band: hold previous stereo_k_target, require fresh streak to enter
                                self.stereo_center_hops = 0;
                            }
                        }
                    }
                }

                let duck_eff_target = if is_veto { 1.0 } else { self.duck_target };
                if duck_eff_target > self.duck_gain {
                    self.duck_gain = duck_eff_target.min(self.duck_gain + self.pause_open_step);
                } else if duck_eff_target < self.duck_gain {
                    self.duck_gain = duck_eff_target.max(self.duck_gain - self.pause_close_step);
                }

                let k_eff_target =
                    if is_veto || self.pause_closed || self.duck_target < 1.0 - 1e-6 {
                        1.0
                    } else {
                        self.stereo_k_target
                    };
                if k_eff_target > self.stereo_k {
                    self.stereo_k = k_eff_target.min(self.stereo_k + self.stereo_open_step);
                } else if k_eff_target < self.stereo_k {
                    self.stereo_k = k_eff_target.max(self.stereo_k - self.stereo_narrow_step);
                }

                leveler_hold = self.pause_closed
                    || self.duck_target < 1.0
                    || self.duck_gain < 1.0 - 1e-6;
            } else {
                let d_mono = 0.5 * (dl as f64 + dr as f64);
                let w_mono = 0.5 * (w_raw_l + w_raw_r);
                let w_hp_mono = 0.5 * (hpf_l + hpf_r);
                let r_mono = d_mono - w_mono;
                self.duck_sum_d_sq += d_mono * d_mono;
                self.duck_sum_r_sq += r_mono * r_mono;
                self.duck_sum_w_sq += w_hp_mono * w_hp_mono;
                self.duck_sfx_sum += sfx_restore;
                self.duck_count += 1;
                if self.duck_count >= self.hop_samples {
                    let cnt = self.duck_count as f64;
                    let ex = (self.duck_sum_d_sq / cnt + 1e-12).sqrt();
                    let er = (self.duck_sum_r_sq / cnt + 1e-12).sqrt();
                    let ew_hp = (self.duck_sum_w_sq / cnt + 1e-12).sqrt();
                    let avg_sfx = self.duck_sfx_sum / cnt;
                    let rf = er / (ex + 1e-5);
                    let want_duck = duck_floor < 1.0
                        && avg_sfx < 0.05
                        && er > 0.006
                        && rf > 0.84
                        && ew_hp < 0.14 * er
                        && ew_hp < 0.028;
                    if want_duck {
                        self.duck_hold_hops = (self.duck_hold_hops + 1).min(10);
                        self.duck_target = if self.duck_hold_hops >= 2 {
                            duck_floor
                        } else {
                            1.0
                        };
                    } else {
                        self.duck_hold_hops = 0;
                        self.duck_target = 1.0;
                    }
                    self.duck_sum_d_sq = 0.0;
                    self.duck_sum_r_sq = 0.0;
                    self.duck_sum_w_sq = 0.0;
                    self.duck_sfx_sum = 0.0;
                    self.duck_count = 0;
                }
                let duck_eff_target = if self.bypass || sfx_restore >= 0.05 {
                    1.0
                } else {
                    self.duck_target
                };
                if duck_eff_target > self.duck_gain {
                    self.duck_gain = duck_eff_target.min(self.duck_gain + 1.0 / 240.0);
                } else if duck_eff_target < self.duck_gain {
                    self.duck_gain = duck_eff_target.max(self.duck_gain - 1.0 / 1440.0);
                }
            }

            let clarity_target = if self.voice_clarity && !self.bypass {
                g_eff * (1.0 - sfx_restore)
            } else {
                0.0
            };
            if clarity_target > self.clarity_mix {
                self.clarity_mix = clarity_target.min(self.clarity_mix + 1.0 / 480.0);
            } else if clarity_target < self.clarity_mix {
                self.clarity_mix = clarity_target.max(self.clarity_mix - 1.0 / 480.0);
            }

            let allow_track = !matches!(
                self.audio_scene.as_ref().map(|s| s.state()),
                Some(
                    crate::audio_scene::AudioSceneState::MusicOnlySuppress
                        | crate::audio_scene::AudioSceneState::PostMusicTail
                        | crate::audio_scene::AudioSceneState::SilenceStandby
                        | crate::audio_scene::AudioSceneState::WarmupSync
                )
            );
            let (ol, or) = if g == 0.0 || g_eff == 0.0 {
                if let Some(leveler) = &mut self.auto_leveler {
                    let (ll, lr, _) = leveler.process_sample_with_tracking(dl, dr, 0.0, false);
                    (ll, lr)
                } else {
                    (dl, dr)
                }
            } else {
                let (pw_l, pw_r, ph_l, ph_r) =
                    if enhanced_active && self.stereo_k < 1.0 && (w_raw_l != w_raw_r || hpf_l != hpf_r)
                    {
                        let k = self.stereo_k;
                        let bw = 0.5 * (w_raw_l + w_raw_r);
                        let sw = 0.5 * (w_raw_l - w_raw_r);
                        let bh = 0.5 * (hpf_l + hpf_r);
                        let sh = 0.5 * (hpf_l - hpf_r);
                        (bw + k * sw, bw - k * sw, bh + k * sh, bh - k * sh)
                    } else {
                        (w_raw_l, w_raw_r, hpf_l, hpf_r)
                    };

                let (w_l, w_r) =
                    if self.music_strength != MusicStrength::Off && active_duck_floor < 1.0 {
                        let duck_frac =
                            ((1.0 - self.duck_gain) / (1.0 - active_duck_floor)).clamp(0.0, 1.0);
                        let hpf_mix = g_eff * (1.0 - sfx_restore) * duck_frac;
                        (
                            (pw_l * (1.0 - hpf_mix) + ph_l * hpf_mix) * self.duck_gain,
                            (pw_r * (1.0 - hpf_mix) + ph_r * hpf_mix) * self.duck_gain,
                        )
                    } else {
                        (pw_l * self.duck_gain, pw_r * self.duck_gain)
                    };

                let dl64 = dl as f64;
                let dr64 = dr as f64;
                let mut raw_l = (dl64 * (1.0 - g_eff) + w_l * g_eff) as f32;
                let mut raw_r = (dr64 * (1.0 - g_eff) + w_r * g_eff) as f32;
                if let Some(leveler) = &mut self.auto_leveler {
                    let (ll, lr, limited) = leveler.process_sample_with_mode(
                        raw_l,
                        raw_r,
                        g_eff,
                        allow_track,
                        allow_track && leveler_hold,
                    );
                    if limited {
                        block_limiter_hits += 1;
                    }
                    raw_l = ll;
                    raw_r = lr;
                } else {
                    if raw_l.abs() > 0.98 || raw_r.abs() > 0.98 {
                        block_limiter_hits += 1;
                    }
                    raw_l = safety_peak_limit(raw_l);
                    raw_r = safety_peak_limit(raw_r);
                }

                if self.clarity_mix > 1e-4 {
                    let cl_l = self.clarity_eq.step_l(raw_l as f64);
                    let cl_r = self.clarity_eq.step_r(raw_r as f64);
                    let mix_l = (raw_l as f64) * (1.0 - self.clarity_mix) + cl_l * self.clarity_mix;
                    let mix_r = (raw_r as f64) * (1.0 - self.clarity_mix) + cl_r * self.clarity_mix;
                    (safety_peak_limit(mix_l as f32), safety_peak_limit(mix_r as f32))
                } else {
                    (raw_l, raw_r)
                }
            };

            out_l[i] = ol;
            out_r[i] = or;

            let dl64 = dl as f64;
            let dr64 = dr as f64;
            let ol64 = ol as f64;
            let or64 = or as f64;
            self.red_dry_sq += 0.5 * (dl64 * dl64 + dr64 * dr64);
            self.red_out_sq += 0.5 * (ol64 * ol64 + or64 * or64);
            self.red_g_eff_sum += g_eff;
            self.red_count += 1;
            if self.red_count >= self.hop_samples {
                let cnt = self.red_count as f64;
                let mean_dry = self.red_dry_sq / cnt;
                let mean_out = self.red_out_sq / cnt;
                let mean_g = self.red_g_eff_sum / cnt;
                self.red_dry_ema = 0.82 * self.red_dry_ema + 0.18 * mean_dry;
                self.red_out_ema = 0.82 * self.red_out_ema + 0.18 * mean_out;
                if self.bypass || mean_g < 0.05 || mean_dry.sqrt() < 0.003 {
                    self.music_reduction_db = (self.music_reduction_db * 0.75).max(0.0);
                } else {
                    let inst_db = (10.0 * ((self.red_dry_ema + 1e-12) / (self.red_out_ema + 1e-12)).log10())
                        .clamp(0.0, 45.0);
                    self.music_reduction_db = 0.75 * self.music_reduction_db + 0.25 * inst_db;
                }
                self.red_dry_sq = 0.0;
                self.red_out_sq = 0.0;
                self.red_g_eff_sum = 0.0;
                self.red_count = 0;
            }

            if let Some(m) = metrics.as_deref_mut() {
                let il64 = il as f64;
                let ir64 = ir as f64;
                let diff_l = ol64 - dl64;
                let diff_r = or64 - dr64;
                m.sum_in_sq += 0.5 * (il64 * il64 + ir64 * ir64);
                m.sum_out_sq += 0.5 * (ol64 * ol64 + or64 * or64);
                m.sum_diff_sq += 0.5 * (diff_l * diff_l + diff_r * diff_r);
                m.sample_count += 1;
            }
        }
        self.last_peak_limited = block_limiter_hits > 0;
        if let Some(m) = metrics {
            m.peak_limiter_hits += block_limiter_hits;
        }
    }
}
