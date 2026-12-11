//! Zero-allocation, causal, scale-invariant Repair-Only Clean-Speech Guard
//! matching `src/dsp/clean-speech-guard.ts`.

use crate::sanitize::sanitize_f32;

const SHELL_GAPS: [usize; 5] = [57, 23, 10, 4, 1];
const WIN_EX: usize = 150;
const WIN_ER: usize = 40;

#[inline]
fn clamp01(v: f64) -> f64 {
    if v.is_nan() {
        0.0
    } else {
        v.clamp(0.0, 1.0)
    }
}

fn compute_percentile(ring: &[f32], count: usize, pct: f64, scratch: &mut [f32]) -> f64 {
    if count == 0 {
        return 0.0;
    }
    scratch[..count].copy_from_slice(&ring[..count]);
    for &gap in &SHELL_GAPS {
        if gap >= count {
            continue;
        }
        for i in gap..count {
            let tmp = scratch[i];
            let mut j = i;
            while j >= gap && scratch[j - gap] > tmp {
                scratch[j] = scratch[j - gap];
                j -= gap;
            }
            scratch[j] = tmp;
        }
    }
    if count == 1 {
        return scratch[0] as f64;
    }
    let pos = (pct / 100.0) * (count - 1) as f64;
    let lo = pos.floor() as usize;
    let hi = (count - 1).min(lo + 1);
    let frac = pos - lo as f64;
    scratch[lo] as f64 * (1.0 - frac) + scratch[hi] as f64 * frac
}

/// Diagnostic telemetry snapshot from [`CleanSpeechGuard`].
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct CleanSpeechGuardTelemetry {
    /// Current wet fraction in `[0, 1]` (`1.0` = fully wet, `< 1.0` = repairing).
    pub guard_gain: f64,
    /// Clean-speech context confidence in `[0, 1]`.
    pub clean_context: f64,
    /// Current repair depth in `[0, 1]`.
    pub repair: f64,
    /// Tracked active input RMS envelope.
    pub active_ex: f64,
    /// 15th percentile of relative input energy over the 1.5 s window.
    pub p15_ex: f64,
    /// 25th percentile of relative residual energy over the 400 ms window.
    pub p25_er: f64,
    /// Median residual-to-input energy ratio over the 400 ms window.
    pub p50_ratio: f64,
}

/// Zero-allocation, causal, scale-invariant Repair-Only Clean-Speech Guard.
#[derive(Debug, Clone)]
pub struct CleanSpeechGuard {
    hop_samples: usize,
    ex_ring: [f32; WIN_EX],
    ex_scratch: [f32; WIN_EX],
    er_ring: [f32; WIN_ER],
    er_scratch: [f32; WIN_ER],
    ratio_ring: [f32; WIN_ER],
    ratio_scratch: [f32; WIN_ER],
    sample_count: usize,
    sum_x_sq: f64,
    sum_r_sq: f64,
    i_ex: usize,
    f_ex: usize,
    i_er: usize,
    f_er: usize,
    active_ex: f64,
    clean_context: f64,
    repair: f64,
    current_guard_gain: f64,
    guard_step: f64,
    hops_since_quiet: usize,
    consec_music: usize,
    consec_strong: usize,
    last_p15_ex: f64,
    last_p25_er: f64,
    last_p50_ratio: f64,
}

impl CleanSpeechGuard {
    /// Creates a new guard configured for `sample_rate` Hz.
    pub fn new(sample_rate: u32) -> Self {
        let hop_samples = (sample_rate as f64 * 0.01).round().max(128.0) as usize;
        Self {
            hop_samples,
            ex_ring: [0.0; WIN_EX],
            ex_scratch: [0.0; WIN_EX],
            er_ring: [0.0; WIN_ER],
            er_scratch: [0.0; WIN_ER],
            ratio_ring: [0.0; WIN_ER],
            ratio_scratch: [0.0; WIN_ER],
            sample_count: 0,
            sum_x_sq: 0.0,
            sum_r_sq: 0.0,
            i_ex: 0,
            f_ex: 0,
            i_er: 0,
            f_er: 0,
            active_ex: 0.05,
            clean_context: 0.0,
            repair: 0.0,
            current_guard_gain: 1.0,
            guard_step: 0.0,
            hops_since_quiet: 0,
            consec_music: 0,
            consec_strong: 0,
            last_p15_ex: 0.0,
            last_p25_er: 0.0,
            last_p50_ratio: 0.0,
        }
    }

    /// Resets all ring buffers and state variables to initial defaults.
    pub fn reset(&mut self) {
        self.ex_ring.fill(0.0);
        self.er_ring.fill(0.0);
        self.ratio_ring.fill(0.0);
        self.sample_count = 0;
        self.sum_x_sq = 0.0;
        self.sum_r_sq = 0.0;
        self.i_ex = 0;
        self.f_ex = 0;
        self.i_er = 0;
        self.f_er = 0;
        self.active_ex = 0.05;
        self.clean_context = 0.0;
        self.repair = 0.0;
        self.current_guard_gain = 1.0;
        self.guard_step = 0.0;
        self.hops_since_quiet = 0;
        self.consec_music = 0;
        self.consec_strong = 0;
        self.last_p15_ex = 0.0;
        self.last_p25_er = 0.0;
        self.last_p50_ratio = 0.0;
    }

    /// Returns the guard's wet fraction in `[0, 1]` (`1.0` = fully wet,
    /// `< 1.0` = repairing a collapsed speech frame toward dry).
    #[inline]
    pub fn get_gate(&self) -> f64 {
        1.0 - self.repair
    }

    /// Returns the current diagnostic telemetry snapshot.
    pub fn telemetry(&self) -> CleanSpeechGuardTelemetry {
        CleanSpeechGuardTelemetry {
            guard_gain: self.current_guard_gain,
            clean_context: self.clean_context,
            repair: self.repair,
            active_ex: self.active_ex,
            p15_ex: self.last_p15_ex,
            p25_er: self.last_p25_er,
            p50_ratio: self.last_p50_ratio,
        }
    }

    /// Advances the guard by one stereo sample `(d_l, d_r)` vs `(w_l, w_r)` and
    /// returns the per-sample wet gain in `[0, 1]`.
    #[inline]
    pub fn step_sample(&mut self, d_l: f32, d_r: f32, w_l: f32, w_r: f32) -> f64 {
        let dl = sanitize_f32(d_l) as f64;
        let dr = sanitize_f32(d_r) as f64;
        let wl = sanitize_f32(w_l) as f64;
        let wr = sanitize_f32(w_r) as f64;

        self.sum_x_sq += 0.5 * (dl * dl + dr * dr);
        let rl = dl - wl;
        let rr = dr - wr;
        self.sum_r_sq += 0.5 * (rl * rl + rr * rr);

        self.current_guard_gain = clamp01(self.current_guard_gain + self.guard_step);
        self.sample_count += 1;
        if self.sample_count >= self.hop_samples {
            self.update_hop();
        }
        self.current_guard_gain
    }

    fn update_hop(&mut self) {
        let n = self.sample_count as f64;
        let ex = (self.sum_x_sq / n + 1e-12).sqrt();
        let er = (self.sum_r_sq / n + 1e-12).sqrt();
        self.sum_x_sq = 0.0;
        self.sum_r_sq = 0.0;
        self.sample_count = 0;

        if ex <= 1e-4 {
            // Digital silence / delay-line warmup: keep context neutral so music onset isn't leaked
            self.repair = (self.repair - 1.0 / 6.0).max(0.0);
            self.guard_step =
                (1.0 - self.repair - self.current_guard_gain) / self.hop_samples as f64;
            return;
        }

        let a = if ex > self.active_ex { 0.10 } else { 0.008 };
        self.active_ex = (1.0 - a) * self.active_ex + a * ex;

        let rel_ex = ex / (self.active_ex + 1e-5);
        let rel_er = er / (self.active_ex + 1e-5);
        let frame_ratio = er / (ex + 1e-5);

        self.ex_ring[self.i_ex] = rel_ex as f32;
        self.i_ex = (self.i_ex + 1) % WIN_EX;
        if self.f_ex < WIN_EX {
            self.f_ex += 1;
        }

        self.er_ring[self.i_er] = rel_er as f32;
        self.ratio_ring[self.i_er] = frame_ratio as f32;
        self.i_er = (self.i_er + 1) % WIN_ER;
        if self.f_er < WIN_ER {
            self.f_er += 1;
        }

        if rel_ex < 0.085 {
            self.hops_since_quiet = 0;
            self.consec_music = 0;
            self.consec_strong = 0;
        } else {
            self.hops_since_quiet += 1;
            if (frame_ratio > 0.60 && rel_er > 0.12) || (frame_ratio > 0.35 && rel_er > 0.18) {
                self.consec_music = 30_usize.min(self.consec_music + 1);
            } else {
                self.consec_music = self.consec_music.saturating_sub(3);
            }
            if frame_ratio > 0.78 && rel_er > 0.25 {
                self.consec_strong = 20_usize.min(self.consec_strong + 1);
            } else {
                self.consec_strong = self.consec_strong.saturating_sub(3);
            }
        }

        let p15_ex = compute_percentile(&self.ex_ring, self.f_ex, 15.0, &mut self.ex_scratch);
        let p25_er = compute_percentile(&self.er_ring, self.f_er, 25.0, &mut self.er_scratch);
        let p50_ratio =
            compute_percentile(&self.ratio_ring, self.f_er, 50.0, &mut self.ratio_scratch);
        self.last_p15_ex = p15_ex;
        self.last_p25_er = p25_er;
        self.last_p50_ratio = p50_ratio;

        let strong_onset = self.hops_since_quiet >= 12 && self.consec_strong >= 10;
        let continuous_music_onset = strong_onset
            || (self.hops_since_quiet >= 20 && self.consec_music >= 16 && p25_er > 0.08);
        let steady_music_bed = p15_ex >= 0.095 && (p25_er > 0.10 || p50_ratio > 0.42);
        let no_bed = p15_ex < 0.075 || (p25_er < 0.07 && p50_ratio < 0.35);

        let is_clean = !continuous_music_onset && !steady_music_bed && no_bed;
        if is_clean {
            self.clean_context = (self.clean_context + 0.10).min(1.0);
        } else {
            self.clean_context = (self.clean_context - 0.10).max(0.0);
        }

        let is_collapse = rel_ex > 0.10 && frame_ratio > 0.50;
        let target_repair = if is_collapse { self.clean_context } else { 0.0 };
        if target_repair > self.repair {
            self.repair = target_repair;
        } else {
            self.repair = target_repair.max(self.repair - 1.0 / 6.0);
        }

        let target_guard_gain = 1.0 - self.repair;
        self.guard_step = (target_guard_gain - self.current_guard_gain) / self.hop_samples as f64;
    }
}
