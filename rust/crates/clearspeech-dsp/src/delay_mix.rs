//! Delay-compensated stereo Dry/Wet mixer with Instant Bypass matching `src/dsp/delay-mix.ts`.

use crate::audio_scene::AudioSceneEngine;
use crate::auto_leveler::AutoLeveler;
use crate::clean_speech_guard::CleanSpeechGuard;
use crate::sanitize::sanitize_f32;

/// Pre-allocated stereo ring delay line.
#[derive(Debug, Clone)]
pub struct StereoDelayLine {
    capacity: usize,
    buf_l: Box<[f32]>,
    buf_r: Box<[f32]>,
    write_idx: usize,
}

impl StereoDelayLine {
    /// Creates a stereo delay line with `max_delay_samples` capacity (clamped to `>= 1`).
    pub fn new(max_delay_samples: usize) -> Self {
        let capacity = max_delay_samples.max(1);
        Self {
            capacity,
            buf_l: vec![0.0_f32; capacity].into_boxed_slice(),
            buf_r: vec![0.0_f32; capacity].into_boxed_slice(),
            write_idx: 0,
        }
    }

    /// Clears the delay buffers and resets the write cursor.
    pub fn reset(&mut self) {
        self.buf_l.fill(0.0);
        self.buf_r.fill(0.0);
        self.write_idx = 0;
    }

    /// Pushes `(in_l, in_r)` and reads the sample delayed by `delay_samples`.
    #[inline]
    pub fn push_and_read(&mut self, in_l: f32, in_r: f32, delay_samples: usize) -> (f32, f32) {
        self.buf_l[self.write_idx] = in_l;
        self.buf_r[self.write_idx] = in_r;
        let clamped_delay = delay_samples.min(self.capacity - 1);
        let read_idx = (self.write_idx + self.capacity - clamped_delay) % self.capacity;
        self.write_idx = (self.write_idx + 1) % self.capacity;
        (self.buf_l[read_idx], self.buf_r[read_idx])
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

/// Delay-compensated stereo Dry/Wet mixer with Instant Bypass and optional [`CleanSpeechGuard`] or [`AudioSceneEngine`].
#[derive(Debug, Clone)]
pub struct DelayCompensatedMixer {
    dry_delay: StereoDelayLine,
    delay_samples: usize,
    bypass: bool,
    wet_mix: f64,
    current_wet_gain: f64,
    ramp_step: f64,
    underrun_ramp_step: f64,
    clean_speech_guard: Option<CleanSpeechGuard>,
    audio_scene: Option<AudioSceneEngine>,
    auto_leveler: Option<AutoLeveler>,
    last_peak_limited: bool,
}

impl DelayCompensatedMixer {
    /// Creates a new mixer with `initial_delay_samples` and `max_delay_samples` ring capacity.
    pub fn new(initial_delay_samples: usize, max_delay_samples: usize) -> Self {
        Self {
            dry_delay: StereoDelayLine::new(max_delay_samples),
            delay_samples: initial_delay_samples,
            bypass: false,
            wet_mix: 1.0,
            current_wet_gain: 1.0,
            ramp_step: 1.0 / 64.0,
            underrun_ramp_step: 1.0 / 480.0,
            clean_speech_guard: None,
            audio_scene: None,
            auto_leveler: None,
            last_peak_limited: false,
        }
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
                if let Some(scene) = &mut self.audio_scene {
                    let gg = scene.step_sample(dl, dr, wl[i], wr[i]);
                    (gg, scene.sfx_restore())
                } else if let Some(guard) = &mut self.clean_speech_guard {
                    (guard.step_sample(dl, dr, wl[i], wr[i]), 0.0)
                } else {
                    (1.0, 0.0)
                }
            } else {
                (1.0, 0.0)
            };

            let g = self.current_wet_gain * guard_gain;
            let g_eff = g * (1.0 - sfx_restore);
            let (ol, or) = if g_eff == 0.0 {
                if let Some(leveler) = &mut self.auto_leveler {
                    let (ll, lr, _) = leveler.process_sample(dl, dr, 0.0);
                    (ll, lr)
                } else {
                    (dl, dr)
                }
            } else if let Some((wl, wr)) = wet_slices {
                let w_l = sanitize_f32(wl[i]) as f64;
                let w_r = sanitize_f32(wr[i]) as f64;
                let dl64 = dl as f64;
                let dr64 = dr as f64;
                let raw_l = (dl64 * (1.0 - g_eff) + w_l * g_eff) as f32;
                let raw_r = (dr64 * (1.0 - g_eff) + w_r * g_eff) as f32;
                if let Some(leveler) = &mut self.auto_leveler {
                    let leveler_g = match self.audio_scene.as_ref().map(|s| s.state()) {
                        Some(
                            crate::audio_scene::AudioSceneState::MusicOnlySuppress
                            | crate::audio_scene::AudioSceneState::PostMusicTail
                            | crate::audio_scene::AudioSceneState::SilenceStandby
                            | crate::audio_scene::AudioSceneState::WarmupSync,
                        ) => 0.1,
                        _ => g_eff,
                    };
                    let (ll, lr, limited) = leveler.process_sample(raw_l, raw_r, leveler_g);
                    if limited {
                        block_limiter_hits += 1;
                    }
                    (ll, lr)
                } else {
                    if raw_l.abs() > 0.98 || raw_r.abs() > 0.98 {
                        block_limiter_hits += 1;
                    }
                    (safety_peak_limit(raw_l), safety_peak_limit(raw_r))
                }
            } else {
                let dl64 = dl as f64;
                let dr64 = dr as f64;
                let raw_l = (dl64 * (1.0 - g_eff) + dl64 * g_eff) as f32;
                let raw_r = (dr64 * (1.0 - g_eff) + dr64 * g_eff) as f32;
                if let Some(leveler) = &mut self.auto_leveler {
                    let leveler_g = match self.audio_scene.as_ref().map(|s| s.state()) {
                        Some(
                            crate::audio_scene::AudioSceneState::MusicOnlySuppress
                            | crate::audio_scene::AudioSceneState::PostMusicTail
                            | crate::audio_scene::AudioSceneState::SilenceStandby
                            | crate::audio_scene::AudioSceneState::WarmupSync,
                        ) => 0.1,
                        _ => g_eff,
                    };
                    let (ll, lr, limited) = leveler.process_sample(raw_l, raw_r, leveler_g);
                    if limited {
                        block_limiter_hits += 1;
                    }
                    (ll, lr)
                } else {
                    if raw_l.abs() > 0.98 || raw_r.abs() > 0.98 {
                        block_limiter_hits += 1;
                    }
                    (safety_peak_limit(raw_l), safety_peak_limit(raw_r))
                }
            };

            out_l[i] = ol;
            out_r[i] = or;

            if let Some(m) = metrics.as_deref_mut() {
                let il64 = il as f64;
                let ir64 = ir as f64;
                let ol64 = ol as f64;
                let or64 = or as f64;
                let diff_l = ol64 - dl as f64;
                let diff_r = or64 - dr as f64;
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
