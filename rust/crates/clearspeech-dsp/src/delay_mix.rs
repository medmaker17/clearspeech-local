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
        self.hop_samples = ((self.sample_rate as f64) * 0.01).round().max(128.0) as usize;
        self.sub_bass_hpf
            .configure_highpass(self.sample_rate, 75.0, 1.0 / SQRT_2);
        self.clarity_eq
            .configure_peaking_eq(self.sample_rate, 2800.0, 0.9, 2.0);
    }

    /// Sets the music suppression post-processing strength (`Off`, `Gentle`, `Balanced`, `Ultra`).
    pub fn set_music_strength(&mut self, strength: MusicStrength) {
        self.music_strength = strength;
        if strength == MusicStrength::Off {
            self.duck_hold_hops = 0;
            self.duck_target = 1.0;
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
        self.delay_samples = samples;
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
                let (w_l, w_r) =
                    if self.music_strength != MusicStrength::Off && duck_floor < 1.0 {
                        let duck_frac =
                            ((1.0 - self.duck_gain) / (1.0 - duck_floor)).clamp(0.0, 1.0);
                        let hpf_mix = g_eff * (1.0 - sfx_restore) * duck_frac;
                        (
                            (w_raw_l * (1.0 - hpf_mix) + hpf_l * hpf_mix) * self.duck_gain,
                            (w_raw_r * (1.0 - hpf_mix) + hpf_r * hpf_mix) * self.duck_gain,
                        )
                    } else {
                        (w_raw_l * self.duck_gain, w_raw_r * self.duck_gain)
                    };

                let dl64 = dl as f64;
                let dr64 = dr as f64;
                let mut raw_l = (dl64 * (1.0 - g_eff) + w_l * g_eff) as f32;
                let mut raw_r = (dr64 * (1.0 - g_eff) + w_r * g_eff) as f32;
                if let Some(leveler) = &mut self.auto_leveler {
                    let (ll, lr, limited) =
                        leveler.process_sample_with_tracking(raw_l, raw_r, g_eff, allow_track);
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
