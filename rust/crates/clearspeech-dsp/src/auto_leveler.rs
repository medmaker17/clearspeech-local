//! Zero-allocation post-mix soft RMS Auto-Leveler with slew limiting.
//!
//! Strictly bypassed when `g_eff == 0.0` so ManualBypass and full clean-speech
//! passthrough remain bit-exact unmodified `dry_delayed`.

use crate::delay_mix::safety_peak_limit;
use crate::sanitize::sanitize_f32;

/// Post-mix soft RMS Auto-Leveler.
#[derive(Debug, Clone)]
pub struct AutoLeveler {
    hop_samples: usize,
    max_slew_ratio: f64,
    rms_env: f64,
    current_gain: f64,
    target_gain: f64,
    sample_count: usize,
    sum_sq: f64,
}

impl AutoLeveler {
    /// Creates a new [`AutoLeveler`] for `sample_rate` Hz.
    pub fn new(sample_rate: u32) -> Self {
        let sr = sample_rate.max(8_000);
        let hop_samples = ((sr as f64) * 0.01).round().max(64.0) as usize;
        let max_slew_ratio = 10.0_f64.powf(3.0 / (20.0 * sr as f64));
        Self {
            hop_samples,
            max_slew_ratio,
            rms_env: 0.095,
            current_gain: 1.0,
            target_gain: 1.0,
            sample_count: 0,
            sum_sq: 0.0,
        }
    }

    /// Resets the RMS envelope and gain state to unity.
    pub fn reset(&mut self) {
        self.rms_env = 0.095;
        self.current_gain = 1.0;
        self.target_gain = 1.0;
        self.sample_count = 0;
        self.sum_sq = 0.0;
    }

    /// Returns the current linear makeup gain in `[0.95, 1.50]`.
    #[inline]
    pub fn current_gain(&self) -> f64 {
        self.current_gain
    }

    /// Processes one stereo sample `(l, r)` given effective wet gain `g_eff`.
    ///
    /// Returns `(out_l, out_r, peak_limited)`. When `g_eff <= 0.0`, returns
    /// `(l, r, false)` bit-exact without applying gain or peak limiting.
    #[inline]
    pub fn process_sample(&mut self, l: f32, r: f32, g_eff: f64) -> (f32, f32, bool) {
        self.process_sample_with_tracking(l, r, g_eff, true)
    }

    /// Processes one stereo sample `(l, r)` with explicit `allow_track` gating and
    /// C1-smooth unity blending across `g_eff in [0.0, 0.15]`.
    #[inline]
    pub fn process_sample_with_tracking(
        &mut self,
        l: f32,
        r: f32,
        g_eff: f64,
        allow_track: bool,
    ) -> (f32, f32, bool) {
        self.process_sample_with_mode(l, r, g_eff, allow_track, false)
    }

    /// Processes one stereo sample `(l, r)` with explicit `allow_track` gating and
    /// `hold` mode. When `hold` is true and `g_eff > 0.0`, partial tracking sums are
    /// discarded and `target_gain` is pinned to `current_gain` (preventing slewing
    /// during pause attenuation and recovery) while retaining the C1 unity blend and
    /// peak limiter. When `g_eff <= 0.0`, exact dry priority is preserved.
    #[inline]
    pub fn process_sample_with_mode(
        &mut self,
        l: f32,
        r: f32,
        g_eff: f64,
        allow_track: bool,
        hold: bool,
    ) -> (f32, f32, bool) {
        if g_eff <= 0.0 {
            self.sample_count = 0;
            self.sum_sq = 0.0;
            self.target_gain = 1.0;
            if 1.0 > self.current_gain {
                self.current_gain = 1.0_f64.min(self.current_gain * self.max_slew_ratio);
            } else if 1.0 < self.current_gain {
                self.current_gain = 1.0_f64.max(self.current_gain / self.max_slew_ratio);
            }
            return (l, r, false);
        }

        let lf = sanitize_f32(l) as f64;
        let rf = sanitize_f32(r) as f64;

        if hold {
            self.sample_count = 0;
            self.sum_sq = 0.0;
            self.target_gain = self.current_gain;
        } else {
            self.sum_sq += 0.5 * (lf * lf + rf * rf);
            self.sample_count += 1;

            let track_active = allow_track && g_eff > 0.15;
            if self.sample_count >= self.hop_samples {
                let rms = (self.sum_sq / (self.sample_count as f64) + 1e-12).sqrt();
                self.sum_sq = 0.0;
                self.sample_count = 0;

                if track_active {
                    if rms > 0.015 {
                        let alpha = if rms > self.rms_env { 0.008 } else { 0.0015 };
                        self.rms_env = (1.0 - alpha) * self.rms_env + alpha * rms;
                    }
                    self.target_gain = (0.095 / self.rms_env.max(1e-4)).clamp(0.95, 1.50);
                } else {
                    self.target_gain = 0.92 * self.target_gain + 0.08;
                }
            }

            let target = self.target_gain;
            if target > self.current_gain {
                self.current_gain = target.min(self.current_gain * self.max_slew_ratio);
            } else if target < self.current_gain {
                self.current_gain = target.max(self.current_gain / self.max_slew_ratio);
            }
        }

        let t = (g_eff / 0.15).clamp(0.0, 1.0);
        let blend = t * t * (3.0 - 2.0 * t);
        let eff_gain = 1.0 + (self.current_gain - 1.0) * blend;

        let raw_l = (lf * eff_gain) as f32;
        let raw_r = (rf * eff_gain) as f32;
        let limited = raw_l.abs() > 0.98 || raw_r.abs() > 0.98;
        (safety_peak_limit(raw_l), safety_peak_limit(raw_r), limited)
    }
}
