//! Dual-Engine Cross-Check (`MusicEngine` vs `SfxEngine`) v2.5 for real-time SFX preservation.
//!
//! Runs a 20 ms causal sliding 960-point Hann-windowed FFT (`50 Hz/bin`) on the residual
//! `r = d - w` with 5-band Wiener spectral flatness, local-peak autocorrelation, 1.0 s
//! harmonic music context, sustained SFX integrator, and long-tail decay tracker so both
//! short transients and long-duration SFX (rain, wind, fire, crowd, thunder) are preserved.

use core::f64::consts::PI;

use crate::fft960::{Fft960, FFT_LEN_960, FREQ_BINS_960};
use crate::sanitize::sanitize_f32;

const MAX_HOP: usize = 480;
const DEC_CAP: usize = 240;
const DEC_HOP_CAP: usize = 128;
const DUTY_WIN: usize = 80;
const MUS_WIN: usize = 120;
const BINS_END: usize = 241;
const AC_CAP: usize = 96;
const SFM_BANDS: [(usize, usize); 5] = [(2, 11), (11, 26), (26, 60), (60, 120), (120, 241)];

/// Protection mode for [`SfxArbiter`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default)]
pub enum SfxProtectionMode {
    /// Disable SFX restoration (maximizes music suppression).
    Off,
    /// Standard transient + moderate broadband SFX protection.
    #[default]
    Standard,
    /// Extended protection for long-duration / sustained SFX (rain, wind, ocean, fire, thunder).
    Extended,
}

impl SfxProtectionMode {
    /// Returns the stable snake_case identifier for JSON/API serialization.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Off => "off",
            Self::Standard => "standard",
            Self::Extended => "extended",
        }
    }

    /// Parses a protection mode string (`"off"`, `"standard"`, `"extended"`).
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim() {
            "off" => Some(Self::Off),
            "standard" => Some(Self::Standard),
            "extended" => Some(Self::Extended),
            _ => None,
        }
    }
}

/// Consensus verdict produced by [`SfxArbiter`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ConsensusVerdict {
    /// Music bed dominates or no SFX detected; neural suppression proceeds normally.
    MusicWins,
    /// Clear broadband, impulsive, or sustained SFX without dominant music bed; restored toward dry.
    SfxVetoRestore,
    /// Simultaneous music bed and strong transient SFX; partial adaptive restoration.
    SfxMusicNegotiating,
}

/// Snapshot of the dual-engine cross-check state.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ArbiterSnapshot {
    /// Current consensus verdict.
    pub verdict: ConsensusVerdict,
    /// Smoothed SFX restoration fraction in `[0.0, 1.0]`.
    pub sfx_restore: f64,
    /// Music bed confidence in `[0.0, 1.0]`.
    pub music_bed: f64,
    /// Narrowband tonal peak ratio in `[0.0, 1.0]`.
    pub tonal: f64,
    /// 5-band energy-weighted Wiener spectral flatness in `[0.0, 1.0]`.
    pub entropy: f64,
    /// Residual local-peak autocorrelation in `[0.0, 1.0]`.
    pub autocorr: f64,
    /// Residual crest factor.
    pub crest: f64,
    /// Rolling 800 ms duty cycle of significant residual hops in `[0.0, 1.0]`.
    pub duty: f64,
    /// Cumulative count of `SfxVetoRestore` rising-edge events.
    pub sfx_protected_count: u64,
    /// True when sustained/long-tail SFX protection is actively engaged.
    pub sustained_sfx: bool,
    /// Sustained SFX bed integrator in `[0.0, 1.0]`.
    pub sfx_bed: f64,
}

#[inline]
fn median_slice(slice: &[f64]) -> f64 {
    let n = slice.len();
    if n == 0 {
        return 0.0;
    }
    let mut buf = [0.0_f64; 8];
    let len = n.min(buf.len());
    buf[..len].copy_from_slice(&slice[..len]);
    for i in 1..len {
        let key = buf[i];
        let mut j = i;
        while j > 0 && buf[j - 1] > key {
            buf[j] = buf[j - 1];
            j -= 1;
        }
        buf[j] = key;
    }
    if len % 2 == 1 {
        buf[len / 2]
    } else {
        0.5 * (buf[len / 2 - 1] + buf[len / 2])
    }
}

/// Zero-allocation, causal dual-engine cross-check arbiter (`MusicEngine` + `SfxEngine`).
pub struct SfxArbiter {
    hop_samples: usize,
    sub_hop_samples: usize,
    restore_attack_step: f64,
    restore_release_step: f64,
    mode: SfxProtectionMode,

    hann960: Box<[f32]>,
    r_hop: Box<[f32]>,
    r_buf_960: Box<[f32]>,
    fft_in: Box<[f32]>,
    spec_ri: Box<[f32]>,
    power: Box<[f64]>,
    prev_mag: Box<[f64]>,
    has_prev_mag: bool,
    fft: Fft960,

    dec_hop_buf: Box<[f32]>,
    r_dec_buf: Box<[f32]>,
    ac_vals: [f64; AC_CAP],
    ac_lags: [usize; AC_CAP],
    dec_hop_len: usize,
    dec_fill: usize,

    sample_count: usize,
    sum_d_sq: f64,
    sum_r_sq: f64,
    max_abs_r: f64,

    sub_count: usize,
    sub_sum_d_sq: f64,
    sub_sum_r_sq: f64,
    sub_max_abs_r: f64,
    sub_zc: usize,
    prev_sub_r: f64,
    sfx_hold_sub: usize,
    warmup_hops: usize,

    duty_ring: [u8; DUTY_WIN],
    duty_idx: usize,
    duty_fill: usize,
    duty_sum: usize,

    mus_ring: [u8; MUS_WIN],
    mus_idx: usize,
    mus_fill: usize,
    mus_sum: usize,

    er_bg_ema: f64,
    ac_ema: f64,
    flat_ema: f64,
    tonal_ema: f64,
    corr_ema: f64,

    music_bed: f64,
    sfx_bed: f64,
    sustained_streak: usize,
    tail_hold_hops: usize,
    prev_er: f64,
    sustained_sfx: bool,

    sfx_restore: f64,
    sfx_restore_target: f64,
    verdict: ConsensusVerdict,
    sfx_protected_count: u64,

    last_tonal: f64,
    last_flat: f64,
    last_ac: f64,
    last_crest: f64,
    last_duty: f64,
}

impl core::fmt::Debug for SfxArbiter {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        f.debug_struct("SfxArbiter")
            .field("hop_samples", &self.hop_samples)
            .field("mode", &self.mode)
            .field("verdict", &self.verdict)
            .field("sfx_restore", &self.sfx_restore)
            .field("music_bed", &self.music_bed)
            .field("sfx_bed", &self.sfx_bed)
            .field("sustained_sfx", &self.sustained_sfx)
            .field("sfx_protected_count", &self.sfx_protected_count)
            .finish()
    }
}

impl Clone for SfxArbiter {
    fn clone(&self) -> Self {
        Self {
            hop_samples: self.hop_samples,
            sub_hop_samples: self.sub_hop_samples,
            restore_attack_step: self.restore_attack_step,
            restore_release_step: self.restore_release_step,
            mode: self.mode,
            hann960: self.hann960.clone(),
            r_hop: self.r_hop.clone(),
            r_buf_960: self.r_buf_960.clone(),
            fft_in: self.fft_in.clone(),
            spec_ri: self.spec_ri.clone(),
            power: self.power.clone(),
            prev_mag: self.prev_mag.clone(),
            has_prev_mag: self.has_prev_mag,
            fft: Fft960::new(),
            dec_hop_buf: self.dec_hop_buf.clone(),
            r_dec_buf: self.r_dec_buf.clone(),
            ac_vals: self.ac_vals,
            ac_lags: self.ac_lags,
            dec_hop_len: self.dec_hop_len,
            dec_fill: self.dec_fill,
            sample_count: self.sample_count,
            sum_d_sq: self.sum_d_sq,
            sum_r_sq: self.sum_r_sq,
            max_abs_r: self.max_abs_r,
            sub_count: self.sub_count,
            sub_sum_d_sq: self.sub_sum_d_sq,
            sub_sum_r_sq: self.sub_sum_r_sq,
            sub_max_abs_r: self.sub_max_abs_r,
            sub_zc: self.sub_zc,
            prev_sub_r: self.prev_sub_r,
            sfx_hold_sub: self.sfx_hold_sub,
            warmup_hops: self.warmup_hops,
            duty_ring: self.duty_ring,
            duty_idx: self.duty_idx,
            duty_fill: self.duty_fill,
            duty_sum: self.duty_sum,
            mus_ring: self.mus_ring,
            mus_idx: self.mus_idx,
            mus_fill: self.mus_fill,
            mus_sum: self.mus_sum,
            er_bg_ema: self.er_bg_ema,
            ac_ema: self.ac_ema,
            flat_ema: self.flat_ema,
            tonal_ema: self.tonal_ema,
            corr_ema: self.corr_ema,
            music_bed: self.music_bed,
            sfx_bed: self.sfx_bed,
            sustained_streak: self.sustained_streak,
            tail_hold_hops: self.tail_hold_hops,
            prev_er: self.prev_er,
            sustained_sfx: self.sustained_sfx,
            sfx_restore: self.sfx_restore,
            sfx_restore_target: self.sfx_restore_target,
            verdict: self.verdict,
            sfx_protected_count: self.sfx_protected_count,
            last_tonal: self.last_tonal,
            last_flat: self.last_flat,
            last_ac: self.last_ac,
            last_crest: self.last_crest,
            last_duty: self.last_duty,
        }
    }
}

impl SfxArbiter {
    /// Creates a new [`SfxArbiter`] for `sample_rate` Hz.
    pub fn new(sample_rate: u32) -> Self {
        let sr = sample_rate.max(8_000);
        let hop_samples = (((sr as f64) * 0.01).round() as usize).clamp(128, MAX_HOP);
        let sub_hop_samples = (hop_samples / 4).max(32);
        let restore_attack_step = 1.0 / ((sr as f64 * 0.002).round().max(32.0));
        let restore_release_step = 1.0 / ((sr as f64 * 0.020).round().max(128.0));
        let mut hann960 = vec![0.0_f32; FFT_LEN_960].into_boxed_slice();
        for (i, slot) in hann960.iter_mut().enumerate() {
            *slot = (0.5 - 0.5 * ((2.0 * PI * i as f64) / FFT_LEN_960 as f64).cos()) as f32;
        }
        Self {
            hop_samples,
            sub_hop_samples,
            restore_attack_step,
            restore_release_step,
            mode: SfxProtectionMode::Standard,
            hann960,
            r_hop: vec![0.0_f32; MAX_HOP].into_boxed_slice(),
            r_buf_960: vec![0.0_f32; FFT_LEN_960].into_boxed_slice(),
            fft_in: vec![0.0_f32; FFT_LEN_960].into_boxed_slice(),
            spec_ri: vec![0.0_f32; FREQ_BINS_960 * 2].into_boxed_slice(),
            power: vec![0.0_f64; BINS_END].into_boxed_slice(),
            prev_mag: vec![0.0_f64; BINS_END].into_boxed_slice(),
            has_prev_mag: false,
            fft: Fft960::new(),
            dec_hop_buf: vec![0.0_f32; DEC_HOP_CAP].into_boxed_slice(),
            r_dec_buf: vec![0.0_f32; DEC_CAP].into_boxed_slice(),
            ac_vals: [0.0; AC_CAP],
            ac_lags: [0; AC_CAP],
            dec_hop_len: 0,
            dec_fill: 0,
            sample_count: 0,
            sum_d_sq: 0.0,
            sum_r_sq: 0.0,
            max_abs_r: 0.0,
            sub_count: 0,
            sub_sum_d_sq: 0.0,
            sub_sum_r_sq: 0.0,
            sub_max_abs_r: 0.0,
            sub_zc: 0,
            prev_sub_r: 0.0,
            sfx_hold_sub: 0,
            warmup_hops: 0,
            duty_ring: [0; DUTY_WIN],
            duty_idx: 0,
            duty_fill: 0,
            duty_sum: 0,
            mus_ring: [0; MUS_WIN],
            mus_idx: 0,
            mus_fill: 0,
            mus_sum: 0,
            er_bg_ema: 0.004,
            ac_ema: 0.0,
            flat_ema: 0.5,
            tonal_ema: 0.0,
            corr_ema: 0.0,
            music_bed: 0.0,
            sfx_bed: 0.0,
            sustained_streak: 0,
            tail_hold_hops: 0,
            prev_er: 0.0,
            sustained_sfx: false,
            sfx_restore: 0.0,
            sfx_restore_target: 0.0,
            verdict: ConsensusVerdict::MusicWins,
            sfx_protected_count: 0,
            last_tonal: 0.0,
            last_flat: 0.0,
            last_ac: 0.0,
            last_crest: 0.0,
            last_duty: 0.0,
        }
    }

    /// Sets the SFX protection mode (`Off`, `Standard`, or `Extended`).
    pub fn set_mode(&mut self, mode: SfxProtectionMode) {
        self.mode = mode;
        if mode == SfxProtectionMode::Off {
            self.sfx_restore = 0.0;
            self.sfx_restore_target = 0.0;
            self.sfx_bed = 0.0;
            self.sustained_streak = 0;
            self.tail_hold_hops = 0;
            self.sustained_sfx = false;
            self.verdict = ConsensusVerdict::MusicWins;
        }
    }

    /// Returns the active [`SfxProtectionMode`].
    #[inline]
    pub fn mode(&self) -> SfxProtectionMode {
        self.mode
    }

    /// Resets all internal buffers, EMAs, and counters.
    pub fn reset(&mut self) {
        self.r_hop.fill(0.0);
        self.r_buf_960.fill(0.0);
        self.fft_in.fill(0.0);
        self.spec_ri.fill(0.0);
        self.power.fill(0.0);
        self.prev_mag.fill(0.0);
        self.has_prev_mag = false;
        self.dec_hop_buf.fill(0.0);
        self.r_dec_buf.fill(0.0);
        self.dec_hop_len = 0;
        self.dec_fill = 0;
        self.sample_count = 0;
        self.sum_d_sq = 0.0;
        self.sum_r_sq = 0.0;
        self.max_abs_r = 0.0;
        self.sub_count = 0;
        self.sub_sum_d_sq = 0.0;
        self.sub_sum_r_sq = 0.0;
        self.sub_max_abs_r = 0.0;
        self.sub_zc = 0;
        self.prev_sub_r = 0.0;
        self.sfx_hold_sub = 0;
        self.warmup_hops = 0;
        self.duty_ring.fill(0);
        self.duty_idx = 0;
        self.duty_fill = 0;
        self.duty_sum = 0;
        self.mus_ring.fill(0);
        self.mus_idx = 0;
        self.mus_fill = 0;
        self.mus_sum = 0;
        self.er_bg_ema = 0.004;
        self.ac_ema = 0.0;
        self.flat_ema = 0.5;
        self.tonal_ema = 0.0;
        self.corr_ema = 0.0;
        self.music_bed = 0.0;
        self.sfx_bed = 0.0;
        self.sustained_streak = 0;
        self.tail_hold_hops = 0;
        self.prev_er = 0.0;
        self.sustained_sfx = false;
        self.sfx_restore = 0.0;
        self.sfx_restore_target = 0.0;
        self.verdict = ConsensusVerdict::MusicWins;
        self.sfx_protected_count = 0;
        self.last_tonal = 0.0;
        self.last_flat = 0.0;
        self.last_ac = 0.0;
        self.last_crest = 0.0;
        self.last_duty = 0.0;
    }

    /// Returns the current smoothed SFX restore fraction in `[0.0, 1.0]`.
    #[inline]
    pub fn sfx_restore(&self) -> f64 {
        self.sfx_restore
    }

    /// Returns the current music bed confidence in `[0.0, 1.0]`.
    #[inline]
    pub fn music_bed(&self) -> f64 {
        self.music_bed
    }

    /// Returns the current consensus verdict.
    #[inline]
    pub fn verdict(&self) -> ConsensusVerdict {
        self.verdict
    }

    /// Returns the cumulative count of `SfxVetoRestore` rising-edge events.
    #[inline]
    pub fn sfx_protected_count(&self) -> u64 {
        self.sfx_protected_count
    }

    /// Returns `true` when sustained or long-tail SFX protection is active.
    #[inline]
    pub fn is_sustained_sfx(&self) -> bool {
        self.sustained_sfx
    }

    /// Returns the sustained SFX bed confidence in `[0.0, 1.0]`.
    #[inline]
    pub fn sfx_bed(&self) -> f64 {
        self.sfx_bed
    }

    /// Returns a diagnostic snapshot of the arbiter.
    pub fn snapshot(&self) -> ArbiterSnapshot {
        ArbiterSnapshot {
            verdict: self.verdict,
            sfx_restore: self.sfx_restore,
            music_bed: self.music_bed,
            tonal: self.last_tonal,
            entropy: self.last_flat,
            autocorr: self.last_ac,
            crest: self.last_crest,
            duty: self.last_duty,
            sfx_protected_count: self.sfx_protected_count,
            sustained_sfx: self.sustained_sfx,
            sfx_bed: self.sfx_bed,
        }
    }

    #[inline]
    fn mus_ctx(&self) -> f64 {
        (self.mus_sum as f64) / (self.mus_fill.max(20) as f64)
    }

    #[inline]
    fn push_mus(&mut self, bit: u8) {
        if self.mus_fill == MUS_WIN {
            self.mus_sum = self
                .mus_sum
                .saturating_sub(self.mus_ring[self.mus_idx] as usize);
        } else {
            self.mus_fill += 1;
        }
        self.mus_ring[self.mus_idx] = bit;
        self.mus_sum += bit as usize;
        self.mus_idx = (self.mus_idx + 1) % MUS_WIN;
    }

    /// Advances the arbiter by one stereo sample `(d_l, d_r)` vs neural `(w_l, w_r)`.
    ///
    /// Returns `true` if a 10 ms hop boundary was just evaluated.
    #[inline]
    pub fn step_sample(&mut self, d_l: f32, d_r: f32, w_l: f32, w_r: f32) -> bool {
        let dl = sanitize_f32(d_l) as f64;
        let dr = sanitize_f32(d_r) as f64;
        let wl = sanitize_f32(w_l) as f64;
        let wr = sanitize_f32(w_r) as f64;

        let d_mono = 0.5 * (dl + dr);
        let r_mono = 0.5 * ((dl - wl) + (dr - wr));

        self.sum_d_sq += d_mono * d_mono;
        self.sum_r_sq += r_mono * r_mono;
        self.sub_sum_d_sq += d_mono * d_mono;
        self.sub_sum_r_sq += r_mono * r_mono;
        let abs_r = r_mono.abs();
        if abs_r > self.max_abs_r {
            self.max_abs_r = abs_r;
        }
        if abs_r > self.sub_max_abs_r {
            self.sub_max_abs_r = abs_r;
        }

        if self.sample_count < self.hop_samples {
            self.r_hop[self.sample_count] = r_mono as f32;
        }
        if self.sample_count.is_multiple_of(4) && self.dec_hop_len < DEC_HOP_CAP {
            self.dec_hop_buf[self.dec_hop_len] = r_mono as f32;
            self.dec_hop_len += 1;
        }

        if self.sub_count > 0 && ((r_mono >= 0.0) != (self.prev_sub_r >= 0.0)) {
            self.sub_zc += 1;
        }
        self.prev_sub_r = r_mono;
        self.sub_count += 1;
        if self.sub_count >= self.sub_hop_samples {
            let n_sub = self.sub_count as f64;
            let s_ex = (self.sub_sum_d_sq / n_sub + 1e-12).sqrt();
            let s_er = (self.sub_sum_r_sq / n_sub + 1e-12).sqrt();
            let s_rf = s_er / (s_ex + 1e-5);
            let s_jump = s_er / (self.er_bg_ema + 0.005);
            let s_crest = self.sub_max_abs_r / (s_er + 1e-6);
            let s_zc = self.sub_zc;
            self.sub_sum_d_sq = 0.0;
            self.sub_sum_r_sq = 0.0;
            self.sub_max_abs_r = 0.0;
            self.sub_zc = 0;
            self.prev_sub_r = 0.0;
            self.sub_count = 0;

            let m_ctx = self.mus_ctx();
            let normal_sub = self.warmup_hops >= 3
                && self.music_bed < 0.45
                && m_ctx < 0.22
                && s_er >= 0.0055
                && s_rf >= 0.24
                && s_crest >= 2.35
                && s_jump >= 2.1;
            let silence_burst = self.music_bed < 0.15
                && m_ctx < 0.10
                && s_er >= 0.012
                && s_rf >= 0.35
                && s_crest >= 2.45
                && s_jump >= 3.0
                && s_zc >= 7;
            if self.mode != SfxProtectionMode::Off && (normal_sub || silence_burst) {
                self.sfx_restore_target = self.sfx_restore_target.max(0.92);
                self.sfx_hold_sub = 2;
                if self.verdict != ConsensusVerdict::SfxVetoRestore {
                    self.sfx_protected_count = self.sfx_protected_count.saturating_add(1);
                }
                self.verdict = ConsensusVerdict::SfxVetoRestore;
            }
        }

        self.sample_count += 1;
        let hop_done = if self.sample_count >= self.hop_samples {
            self.evaluate_hop();
            true
        } else {
            false
        };

        if self.mode == SfxProtectionMode::Off {
            self.sfx_restore = 0.0;
        } else if self.sfx_restore < self.sfx_restore_target {
            self.sfx_restore = self
                .sfx_restore_target
                .min(self.sfx_restore + self.restore_attack_step);
        } else if self.sfx_restore > self.sfx_restore_target {
            self.sfx_restore = self
                .sfx_restore_target
                .max(self.sfx_restore - self.restore_release_step);
        }
        hop_done
    }

    fn local_peak_autocorr(&mut self) -> f64 {
        let len = self.dec_fill;
        if len < 48 {
            return 0.0;
        }
        let max_lag = 168.min(len.saturating_sub(24));
        if max_lag <= 14 {
            return 0.0;
        }
        let start_off = DEC_CAP - len;
        let mut count = 0usize;
        let mut lag = 6usize;
        while lag < max_lag && count < AC_CAP {
            let valid = len - lag;
            let mut num = 0.0_f64;
            let mut e1 = 0.0_f64;
            let mut e2 = 0.0_f64;
            for i in 0..valid {
                let a = self.r_dec_buf[start_off + i + lag] as f64;
                let b = self.r_dec_buf[start_off + i] as f64;
                num += a * b;
                e1 += a * a;
                e2 += b * b;
            }
            let den = (e1 * e2).sqrt() + 1e-12;
            self.ac_vals[count] = num / den;
            self.ac_lags[count] = lag;
            count += 1;
            lag += 2;
        }
        if count < 3 {
            return 0.0;
        }

        let mut start_idx = None;
        for i in 1..(count - 1) {
            let v = self.ac_vals[i];
            if v <= 0.0 || (v <= self.ac_vals[i - 1] && v < self.ac_vals[i + 1]) {
                start_idx = Some(i);
                break;
            }
        }
        let Some(s_idx) = start_idx else {
            return 0.0;
        };

        let mut best = 0.0_f64;
        for i in (s_idx + 1)..(count - 1) {
            let v = self.ac_vals[i];
            if self.ac_lags[i] >= 12
                && v >= self.ac_vals[i - 1]
                && v >= self.ac_vals[i + 1]
                && v > best
            {
                best = v;
            }
        }
        best.clamp(0.0, 1.0)
    }

    fn evaluate_hop(&mut self) {
        let n = self.sample_count.max(1);
        let ex = (self.sum_d_sq / (n as f64) + 1e-12).sqrt();
        let er = (self.sum_r_sq / (n as f64) + 1e-12).sqrt();
        let rf = er / (ex + 1e-5);
        let crest = self.max_abs_r / (er + 1e-6);
        let hop_len = self.hop_samples.min(n);
        let dec_new_len = self.dec_hop_len;

        self.sum_d_sq = 0.0;
        self.sum_r_sq = 0.0;
        self.max_abs_r = 0.0;
        self.sample_count = 0;
        self.dec_hop_len = 0;

        if hop_len > 0 {
            self.r_buf_960.copy_within(hop_len..FFT_LEN_960, 0);
            self.r_buf_960[FFT_LEN_960 - hop_len..].copy_from_slice(&self.r_hop[..hop_len]);
        }
        if dec_new_len > 0 {
            self.r_dec_buf.copy_within(dec_new_len..DEC_CAP, 0);
            self.r_dec_buf[DEC_CAP - dec_new_len..].copy_from_slice(&self.dec_hop_buf[..dec_new_len]);
            self.dec_fill = (self.dec_fill + dec_new_len).min(DEC_CAP);
        }

        let is_sig = er >= 0.0055 && rf >= 0.24;
        let sig_bit = u8::from(is_sig);
        if self.duty_fill == DUTY_WIN {
            self.duty_sum = self
                .duty_sum
                .saturating_sub(self.duty_ring[self.duty_idx] as usize);
        } else {
            self.duty_fill += 1;
        }
        self.duty_ring[self.duty_idx] = sig_bit;
        self.duty_sum += sig_bit as usize;
        self.duty_idx = (self.duty_idx + 1) % DUTY_WIN;
        let duty = (self.duty_sum as f64) / (self.duty_fill.max(1) as f64);

        let jump = er / (self.er_bg_ema + 0.005);
        if jump < 1.8 {
            self.er_bg_ema = 0.90 * self.er_bg_ema + 0.10 * er;
        } else {
            self.er_bg_ema = 0.985 * self.er_bg_ema + 0.015 * er;
        }

        if ex <= 1e-4 || er < 0.003 {
            if ex <= 1e-4 {
                self.warmup_hops = 0;
                self.push_mus(0);
            }
            self.music_bed = (self.music_bed - 0.03).max(0.0);
            self.sfx_bed = (self.sfx_bed - 0.08).max(0.0);
            self.sustained_streak = 0;
            self.tail_hold_hops = self.tail_hold_hops.saturating_sub(2);
            self.ac_ema *= 0.93;
            self.tonal_ema *= 0.93;
            self.corr_ema *= 0.90;
            self.has_prev_mag = false;
            self.verdict = ConsensusVerdict::MusicWins;
            self.sustained_sfx = false;
            if self.sfx_hold_sub > 0 {
                self.sfx_hold_sub -= 1;
            } else {
                self.sfx_restore_target = 0.0;
            }
            self.last_tonal = 0.0;
            self.last_flat = 0.0;
            self.last_ac = 0.0;
            self.last_crest = crest;
            self.last_duty = duty;
            self.prev_er = er;
            return;
        }

        for i in 0..FFT_LEN_960 {
            self.fft_in[i] = self.r_buf_960[i] * self.hann960[i];
        }
        let fft_in_arr: &[f32; FFT_LEN_960] = self
            .fft_in
            .as_ref()
            .try_into()
            .unwrap_or(&[0.0; FFT_LEN_960]);
        let spec_out_arr: &mut [f32; FREQ_BINS_960 * 2] = match self.spec_ri.as_mut().try_into() {
            Ok(a) => a,
            Err(_) => return,
        };
        self.fft.rfft(fft_in_arr, spec_out_arr);

        let mut tot_e = 0.0_f64;
        for k in 0..BINS_END {
            let re = self.spec_ri[k * 2] as f64;
            let im = self.spec_ri[k * 2 + 1] as f64;
            let pk = re * re + im * im + 1e-12;
            self.power[k] = pk;
            if k >= 2 {
                tot_e += pk;
            }
        }
        tot_e += 1e-12;
        let tot_e_all = tot_e + self.power[1];

        let mut flux_num = 0.0_f64;
        let mut mag_sum = 0.0_f64;
        let mut dot_p = 0.0_f64;
        let mut norm_cur = 0.0_f64;
        let mut norm_prev = 0.0_f64;
        for k in 2..BINS_END {
            let m = self.power[k].sqrt();
            mag_sum += m;
            norm_cur += m * m;
            if self.has_prev_mag {
                let pm = self.prev_mag[k];
                if m > pm {
                    flux_num += m - pm;
                }
                dot_p += m * pm;
                norm_prev += pm * pm;
            }
            self.prev_mag[k] = m;
        }
        let flux = if self.has_prev_mag {
            flux_num / (mag_sum + 1e-6)
        } else {
            0.0
        };
        let spec_corr = if self.has_prev_mag {
            dot_p / ((norm_cur * norm_prev).sqrt() + 1e-9)
        } else {
            0.0
        };
        self.has_prev_mag = true;

        let mut w_sfm = 0.0_f64;
        let mut w_sum = 0.0_f64;
        let mut b_sfm = [0.0_f64; 2];
        let mut b_e = [0.0_f64; 2];
        for (bi, &(lo, hi)) in SFM_BANDS.iter().enumerate() {
            let mut be = 0.0_f64;
            let mut log_sum = 0.0_f64;
            for k in lo..hi {
                let pk = self.power[k];
                be += pk;
                log_sum += (pk + 1e-18).ln();
            }
            if be > 1e-12 {
                let cnt = (hi - lo) as f64;
                let gm = (log_sum / cnt).exp();
                let am = be / cnt + 1e-18;
                let sfm = (gm / am).min(1.0);
                if bi < 2 {
                    b_sfm[bi] = sfm;
                    b_e[bi] = be;
                }
                w_sfm += be * sfm;
                w_sum += be;
            }
        }
        let inband_flat = (w_sfm / (w_sum + 1e-18)).clamp(0.0, 1.0);
        let lm_thr = 0.03 * (w_sum + 1e-18);
        let low_mid_flat = if b_e[0] >= lm_thr && b_e[1] >= lm_thr {
            b_sfm[0].min(b_sfm[1])
        } else if b_e[0] >= lm_thr {
            b_sfm[0]
        } else if b_e[1] >= lm_thr {
            b_sfm[1]
        } else {
            inband_flat.max(0.50)
        };
        let tot_dc = tot_e_all + self.power[0];
        let dc_rumble = self.power[0] > 0.70 * self.power[1] && self.power[0] > 0.25 * tot_dc;
        let bass_peak = self.power[1].max(self.power[2]);
        let bass_adj = self.power[3].max(self.power[4]);
        let bass_tonal = !dc_rumble
            && er >= 0.020
            && self.power[2] >= 0.15 * self.power[1]
            && bass_peak > 4.0 * bass_adj
            && (self.power[1] + self.power[2]) > 0.16 * tot_e_all
            && low_mid_flat < 0.25
            && spec_corr >= 0.86;

        let mut tonal_e = 0.0_f64;
        for k in 3..=238 {
            let pk = self.power[k];
            if pk >= self.power[k - 1] && pk >= self.power[k + 1] && pk > 0.008 * tot_e {
                let left_start = k.saturating_sub(6).max(1);
                let left_med = median_slice(&self.power[left_start..k - 1]);
                let right_end = 241.min(k + 7);
                let right_med = median_slice(&self.power[k + 2..right_end]);
                if pk > 5.5 * left_med.max(right_med) {
                    tonal_e += self.power[k - 1] + pk + self.power[k + 1];
                }
            }
        }
        let tonal = (tonal_e / tot_e).clamp(0.0, 1.0);

        let ac_r = self.local_peak_autocorr();

        self.ac_ema = 0.80 * self.ac_ema + 0.20 * ac_r;
        self.flat_ema = 0.80 * self.flat_ema + 0.20 * inband_flat;
        self.tonal_ema = 0.80 * self.tonal_ema + 0.20 * tonal;
        if spec_corr > 0.0 {
            self.corr_ema = 0.75 * self.corr_ema + 0.25 * spec_corr;
        }

        self.last_tonal = tonal;
        self.last_flat = inband_flat;
        self.last_ac = ac_r;
        self.last_crest = crest;
        self.last_duty = duty;
        self.warmup_hops = (self.warmup_hops + 1).min(10);

        let sub_mus_ok = !dc_rumble && rf >= 0.52 && (self.duty_fill < 25 || duty >= 0.40);
        let broad_mus_ok = sub_mus_ok && tot_e > 0.35 * tot_dc;
        let music_frame = is_sig
            && !dc_rumble
            && rf >= 0.32
            && (self.duty_fill < 25 || duty >= 0.22)
            && ((tonal >= 0.22 && inband_flat < 0.42)
                || (ac_r >= 0.56 && inband_flat < 0.42 && spec_corr >= 0.84 && crest < 3.2)
                || (ac_r >= 0.48 && tonal >= 0.15 && inband_flat < 0.45)
                || (broad_mus_ok && low_mid_flat < 0.24 && spec_corr >= 0.84 && crest < 3.2)
                || (sub_mus_ok && bass_tonal && crest < 3.0)
                || (broad_mus_ok
                    && self.corr_ema >= 0.885
                    && spec_corr >= 0.88
                    && self.warmup_hops >= 4
                    && crest < 2.9
                    && jump < 1.8)
                || (self.ac_ema >= 0.56
                    && self.flat_ema < 0.42
                    && self.corr_ema >= 0.84
                    && duty > 0.45
                    && crest < 2.6
                    && jump < 1.8));

        if is_sig {
            self.push_mus(u8::from(music_frame));
        }
        let m_ctx = self.mus_ctx();

        if music_frame {
            let step = if tonal >= 0.30
                || ac_r >= 0.62
                || low_mid_flat < 0.16
                || bass_tonal
                || self.corr_ema >= 0.89
            {
                0.22
            } else {
                0.12
            };
            self.music_bed = (self.music_bed + step).min(1.0);
        } else if m_ctx >= 0.26 {
            self.music_bed = (self.music_bed - 0.015).max(0.65);
        } else {
            self.music_bed = (self.music_bed - 0.07).max(0.0);
        }

        if self.mode == SfxProtectionMode::Off {
            self.sfx_bed = 0.0;
            self.sustained_streak = 0;
            self.tail_hold_hops = 0;
            self.sustained_sfx = false;
            self.sfx_hold_sub = 0;
            self.sfx_restore_target = 0.0;
            self.verdict = ConsensusVerdict::MusicWins;
            self.prev_er = er;
            return;
        }

        let music_context_locked = self.music_bed >= 0.55 || m_ctx >= 0.26;
        let flat_thr = if self.mode == SfxProtectionMode::Extended {
            0.45
        } else {
            0.46
        };
        let ac_cap = if low_mid_flat >= 0.36 && self.corr_ema < 0.86 {
            0.60
        } else {
            0.50
        };

        let broadband_sfx = is_sig
            && self.warmup_hops >= 2
            && low_mid_flat >= 0.33
            && self.corr_ema < 0.875
            && ((inband_flat >= flat_thr && ac_r < ac_cap && tonal < 0.22)
                || (inband_flat >= flat_thr + 0.08 && tonal < 0.28));
        let isolated_resonant =
            self.duty_fill >= 25 && duty < 0.22 && crest >= 2.35 && jump >= 2.0;
        let iso_tail = self.duty_fill >= 25 && duty < 0.22;
        let non_music_onset = (crest >= 2.35 && low_mid_flat >= 0.33)
            || (inband_flat >= flat_thr && low_mid_flat >= 0.33 && ac_r < ac_cap);
        let transient_sfx = is_sig
            && self.warmup_hops >= 2
            && (jump >= 1.80 || crest >= 2.35 || flux >= 0.36)
            && ((tonal < 0.24 || spec_corr < 0.68) || isolated_resonant)
            && (non_music_onset || isolated_resonant)
            && (!music_frame || isolated_resonant);

        let sustained_frame = is_sig
            && !music_frame
            && !music_context_locked
            && self.warmup_hops >= 3
            && low_mid_flat >= 0.34
            && self.corr_ema < 0.87
            && (broadband_sfx
                || (inband_flat >= flat_thr - 0.04
                    && self.flat_ema >= flat_thr - 0.02
                    && self.tonal_ema < 0.16
                    && self.ac_ema < 0.55));

        if sustained_frame {
            self.sustained_streak = (self.sustained_streak + 1).min(50);
            if self.sustained_streak >= 2 {
                self.sfx_bed = (self.sfx_bed + 0.18).min(1.0);
            }
        } else if music_frame || music_context_locked || low_mid_flat < 0.25 || self.corr_ema >= 0.89
        {
            self.sustained_streak = 0;
            self.sfx_bed = (self.sfx_bed - 0.35).max(0.0);
        } else {
            self.sustained_streak = 0;
            self.sfx_bed = (self.sfx_bed - 0.05).max(0.0);
        }

        let max_tail = if self.mode == SfxProtectionMode::Extended {
            100
        } else {
            45
        };
        if transient_sfx && !music_context_locked {
            self.tail_hold_hops = self.tail_hold_hops.max(max_tail);
        } else if self.tail_hold_hops > 0 {
            if music_frame || music_context_locked || low_mid_flat < 0.25 || self.corr_ema >= 0.89 {
                self.tail_hold_hops = 0;
            } else if er >= 0.0035
                && rf >= 0.22
                && (low_mid_flat >= 0.33 || iso_tail)
                && (inband_flat >= 0.38 || er <= self.prev_er * 1.18)
            {
                if self.mode == SfxProtectionMode::Extended
                    && inband_flat >= 0.42
                    && low_mid_flat >= 0.35
                    && self.corr_ema < 0.86
                {
                    self.tail_hold_hops = (self.tail_hold_hops - 1).max(20);
                } else {
                    self.tail_hold_hops -= 1;
                }
            } else {
                self.tail_hold_hops = self.tail_hold_hops.saturating_sub(4);
            }
        }

        let sustained_thr = if self.mode == SfxProtectionMode::Extended {
            0.30
        } else {
            0.50
        };
        let sustained_active = self.sfx_bed >= sustained_thr
            && !music_context_locked
            && !music_frame
            && er >= 0.0035
            && rf >= 0.22;
        let tail_active = self.tail_hold_hops > 0
            && !music_context_locked
            && !music_frame
            && er >= 0.0035
            && rf >= 0.22
            && (low_mid_flat >= 0.32 || iso_tail);

        let prev_verdict = self.verdict;
        let mut next_verdict = ConsensusVerdict::MusicWins;
        let mut target_restore = 0.0;
        self.sustained_sfx = false;

        if (sustained_active || tail_active || broadband_sfx || transient_sfx)
            && ((!music_context_locked && !music_frame)
                || (self.music_bed < 0.70 && isolated_resonant))
        {
            next_verdict = ConsensusVerdict::SfxVetoRestore;
            target_restore = 0.92;
            if sustained_active || tail_active {
                self.sustained_sfx = true;
            }
        } else if music_frame {
            self.sfx_hold_sub = 0;
        } else if music_context_locked
            && broadband_sfx
            && low_mid_flat >= 0.42
            && crest >= 3.4
            && jump >= 3.6
            && flux >= 0.45
        {
            next_verdict = ConsensusVerdict::SfxMusicNegotiating;
            target_restore = ((er - self.er_bg_ema) / (er + 1e-6)).clamp(0.0, 0.55);
        }

        if next_verdict == ConsensusVerdict::SfxVetoRestore
            && prev_verdict != ConsensusVerdict::SfxVetoRestore
        {
            self.sfx_protected_count = self.sfx_protected_count.saturating_add(1);
        }
        self.verdict = next_verdict;

        if target_restore > self.sfx_restore_target {
            self.sfx_restore_target = target_restore;
        } else if self.sfx_hold_sub > 0 {
            self.sfx_hold_sub -= 1;
        } else {
            self.sfx_restore_target = target_restore;
        }
        self.prev_er = er;
    }
}
