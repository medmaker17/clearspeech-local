//! Dual-Engine Cross-Check (`MusicEngine` vs `SfxEngine`) for real-time SFX preservation.
//!
//! Runs a 512-point Hann-windowed, zero-padded FFT every 10 ms hop on the residual
//! `r = d - w` to distinguish continuous tonal/periodic music beds from broadband
//! or impulsive sound effects (claps, impacts, explosions, applause, rain).

use core::f64::consts::PI;

use crate::fft512::{Fft512, FFT_LEN_512, FREQ_BINS_512};
use crate::sanitize::sanitize_f32;

const MAX_HOP: usize = FFT_LEN_512;
const DEC_CAP: usize = 128;
const DUTY_WIN: usize = 80;
const BINS_END: usize = 128;

/// Consensus verdict produced by [`SfxArbiter`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ConsensusVerdict {
    /// Music bed dominates or no SFX detected; neural suppression proceeds normally.
    MusicWins,
    /// Clear broadband or impulsive SFX without dominant music bed; wet signal is restored toward dry.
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
    /// Normalized spectral entropy in `[0.0, 1.0]`.
    pub entropy: f64,
    /// Residual autocorrelation peak in `[0.0, 1.0]`.
    pub autocorr: f64,
    /// Residual crest factor.
    pub crest: f64,
    /// Rolling 800 ms duty cycle of significant residual hops in `[0.0, 1.0]`.
    pub duty: f64,
    /// Cumulative count of `SfxVetoRestore` rising-edge events.
    pub sfx_protected_count: u64,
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
    hann: [f32; MAX_HOP],
    r_buf: [f32; MAX_HOP],
    fft_in: [f32; FFT_LEN_512],
    spec_ri: [f32; FREQ_BINS_512 * 2],
    power: [f64; BINS_END],
    prev_mag: [f64; BINS_END],
    has_prev_mag: bool,
    fft: Fft512,

    r_dec_buf: [f32; DEC_CAP],
    dec_len: usize,

    sample_count: usize,
    sum_d_sq: f64,
    sum_r_sq: f64,
    max_abs_r: f64,

    sub_count: usize,
    sub_sum_d_sq: f64,
    sub_sum_r_sq: f64,
    sub_max_abs_r: f64,
    sfx_hold_sub: usize,
    warmup_hops: usize,

    duty_ring: [u8; DUTY_WIN],
    duty_idx: usize,
    duty_fill: usize,
    duty_sum: usize,
    burst_hops: usize,

    er_bg_ema: f64,
    ac_ema: f64,
    ent_ema: f64,
    tonal_ema: f64,

    music_bed: f64,
    sfx_restore: f64,
    verdict: ConsensusVerdict,
    sfx_protected_count: u64,

    last_tonal: f64,
    last_ent: f64,
    last_ac: f64,
    last_crest: f64,
    last_duty: f64,
}

impl core::fmt::Debug for SfxArbiter {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        f.debug_struct("SfxArbiter")
            .field("hop_samples", &self.hop_samples)
            .field("verdict", &self.verdict)
            .field("sfx_restore", &self.sfx_restore)
            .field("music_bed", &self.music_bed)
            .field("sfx_protected_count", &self.sfx_protected_count)
            .finish()
    }
}

impl Clone for SfxArbiter {
    fn clone(&self) -> Self {
        Self {
            hop_samples: self.hop_samples,
            sub_hop_samples: self.sub_hop_samples,
            hann: self.hann,
            r_buf: self.r_buf,
            fft_in: self.fft_in,
            spec_ri: self.spec_ri,
            power: self.power,
            prev_mag: self.prev_mag,
            has_prev_mag: self.has_prev_mag,
            fft: Fft512::new(),
            r_dec_buf: self.r_dec_buf,
            dec_len: self.dec_len,
            sample_count: self.sample_count,
            sum_d_sq: self.sum_d_sq,
            sum_r_sq: self.sum_r_sq,
            max_abs_r: self.max_abs_r,
            sub_count: self.sub_count,
            sub_sum_d_sq: self.sub_sum_d_sq,
            sub_sum_r_sq: self.sub_sum_r_sq,
            sub_max_abs_r: self.sub_max_abs_r,
            sfx_hold_sub: self.sfx_hold_sub,
            warmup_hops: self.warmup_hops,
            duty_ring: self.duty_ring,
            duty_idx: self.duty_idx,
            duty_fill: self.duty_fill,
            duty_sum: self.duty_sum,
            burst_hops: self.burst_hops,
            er_bg_ema: self.er_bg_ema,
            ac_ema: self.ac_ema,
            ent_ema: self.ent_ema,
            tonal_ema: self.tonal_ema,
            music_bed: self.music_bed,
            sfx_restore: self.sfx_restore,
            verdict: self.verdict,
            sfx_protected_count: self.sfx_protected_count,
            last_tonal: self.last_tonal,
            last_ent: self.last_ent,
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
        let mut hann = [0.0_f32; MAX_HOP];
        for (i, slot) in hann.iter_mut().take(hop_samples).enumerate() {
            *slot = (0.5 - 0.5 * ((2.0 * PI * i as f64) / hop_samples as f64).cos()) as f32;
        }
        Self {
            hop_samples,
            sub_hop_samples,
            hann,
            r_buf: [0.0; MAX_HOP],
            fft_in: [0.0; FFT_LEN_512],
            spec_ri: [0.0; FREQ_BINS_512 * 2],
            power: [0.0; BINS_END],
            prev_mag: [0.0; BINS_END],
            has_prev_mag: false,
            fft: Fft512::new(),
            r_dec_buf: [0.0; DEC_CAP],
            dec_len: 0,
            sample_count: 0,
            sum_d_sq: 0.0,
            sum_r_sq: 0.0,
            max_abs_r: 0.0,
            sub_count: 0,
            sub_sum_d_sq: 0.0,
            sub_sum_r_sq: 0.0,
            sub_max_abs_r: 0.0,
            sfx_hold_sub: 0,
            warmup_hops: 0,
            duty_ring: [0; DUTY_WIN],
            duty_idx: 0,
            duty_fill: 0,
            duty_sum: 0,
            burst_hops: 0,
            er_bg_ema: 0.004,
            ac_ema: 0.0,
            ent_ema: 0.5,
            tonal_ema: 0.0,
            music_bed: 0.0,
            sfx_restore: 0.0,
            verdict: ConsensusVerdict::MusicWins,
            sfx_protected_count: 0,
            last_tonal: 0.0,
            last_ent: 0.0,
            last_ac: 0.0,
            last_crest: 0.0,
            last_duty: 0.0,
        }
    }

    /// Resets all internal buffers, EMAs, and counters.
    pub fn reset(&mut self) {
        self.r_buf.fill(0.0);
        self.fft_in.fill(0.0);
        self.spec_ri.fill(0.0);
        self.power.fill(0.0);
        self.prev_mag.fill(0.0);
        self.has_prev_mag = false;
        self.r_dec_buf.fill(0.0);
        self.dec_len = 0;
        self.sample_count = 0;
        self.sum_d_sq = 0.0;
        self.sum_r_sq = 0.0;
        self.max_abs_r = 0.0;
        self.sub_count = 0;
        self.sub_sum_d_sq = 0.0;
        self.sub_sum_r_sq = 0.0;
        self.sub_max_abs_r = 0.0;
        self.sfx_hold_sub = 0;
        self.warmup_hops = 0;
        self.duty_ring.fill(0);
        self.duty_idx = 0;
        self.duty_fill = 0;
        self.duty_sum = 0;
        self.burst_hops = 0;
        self.er_bg_ema = 0.004;
        self.ac_ema = 0.0;
        self.ent_ema = 0.5;
        self.tonal_ema = 0.0;
        self.music_bed = 0.0;
        self.sfx_restore = 0.0;
        self.verdict = ConsensusVerdict::MusicWins;
        self.sfx_protected_count = 0;
        self.last_tonal = 0.0;
        self.last_ent = 0.0;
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

    /// Returns a diagnostic snapshot of the arbiter.
    pub fn snapshot(&self) -> ArbiterSnapshot {
        ArbiterSnapshot {
            verdict: self.verdict,
            sfx_restore: self.sfx_restore,
            music_bed: self.music_bed,
            tonal: self.last_tonal,
            entropy: self.last_ent,
            autocorr: self.last_ac,
            crest: self.last_crest,
            duty: self.last_duty,
            sfx_protected_count: self.sfx_protected_count,
        }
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
            self.r_buf[self.sample_count] = r_mono as f32;
        }
        if self.sample_count.is_multiple_of(4) && self.dec_len < DEC_CAP {
            self.r_dec_buf[self.dec_len] = r_mono as f32;
            self.dec_len += 1;
        }

        self.sub_count += 1;
        if self.sub_count >= self.sub_hop_samples {
            let n_sub = self.sub_count as f64;
            let s_ex = (self.sub_sum_d_sq / n_sub + 1e-12).sqrt();
            let s_er = (self.sub_sum_r_sq / n_sub + 1e-12).sqrt();
            let s_rf = s_er / (s_ex + 1e-5);
            let s_jump = s_er / (self.er_bg_ema + 0.005);
            let s_crest = self.sub_max_abs_r / (s_er + 1e-6);
            self.sub_sum_d_sq = 0.0;
            self.sub_sum_r_sq = 0.0;
            self.sub_max_abs_r = 0.0;
            self.sub_count = 0;

            if self.warmup_hops >= 3
                && s_er >= 0.0055
                && s_rf >= 0.24
                && s_crest >= 2.35
                && s_jump >= 2.1
            {
                if self.music_bed < 0.55 {
                    self.sfx_restore = self.sfx_restore.max(0.92);
                    self.sfx_hold_sub = 2;
                    if self.verdict != ConsensusVerdict::SfxVetoRestore {
                        self.sfx_protected_count = self.sfx_protected_count.saturating_add(1);
                    }
                    self.verdict = ConsensusVerdict::SfxVetoRestore;
                } else if s_crest >= 2.75 && s_jump >= 2.4 {
                    let excess = ((s_er - self.er_bg_ema) / (s_er + 1e-6)).clamp(0.0, 0.90);
                    self.sfx_restore = self.sfx_restore.max(excess);
                    self.sfx_hold_sub = 2;
                    self.verdict = ConsensusVerdict::SfxMusicNegotiating;
                }
            }
        }

        self.sample_count += 1;
        if self.sample_count >= self.hop_samples {
            self.evaluate_hop();
            true
        } else {
            false
        }
    }

    fn residual_autocorr(&self, len: usize) -> f64 {
        if len < 30 {
            return 0.0;
        }
        let max_lag = 96.min(len.saturating_sub(16));
        if max_lag <= 12 {
            return 0.0;
        }
        let mut best_ac = 0.0_f64;
        let mut lag = 12_usize;
        while lag < max_lag {
            let valid = len - lag;
            let mut num = 0.0_f64;
            let mut e1 = 0.0_f64;
            let mut e2 = 0.0_f64;
            for i in 0..valid {
                let a = self.r_dec_buf[i + lag] as f64;
                let b = self.r_dec_buf[i] as f64;
                num += a * b;
                e1 += a * a;
                e2 += b * b;
            }
            let den = (e1 * e2).sqrt() + 1e-12;
            let ac = (num / den).clamp(0.0, 1.0);
            if ac > best_ac {
                best_ac = ac;
            }
            lag += 2;
        }
        best_ac
    }

    fn evaluate_hop(&mut self) {
        let n = self.sample_count.max(1);
        let ex = (self.sum_d_sq / (n as f64) + 1e-12).sqrt();
        let er = (self.sum_r_sq / (n as f64) + 1e-12).sqrt();
        let rf = er / (ex + 1e-5);
        let crest = self.max_abs_r / (er + 1e-6);

        self.sum_d_sq = 0.0;
        self.sum_r_sq = 0.0;
        self.max_abs_r = 0.0;
        self.sample_count = 0;
        let dec_len = self.dec_len;
        self.dec_len = 0;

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

        if is_sig {
            self.burst_hops = self.burst_hops.saturating_add(1);
        } else {
            self.burst_hops = 0;
        }

        let jump = er / (self.er_bg_ema + 0.005);
        if jump < 1.8 {
            self.er_bg_ema = 0.90 * self.er_bg_ema + 0.10 * er;
        } else {
            self.er_bg_ema = 0.985 * self.er_bg_ema + 0.015 * er;
        }

        if ex <= 1e-4 || er < 0.003 {
            if ex <= 1e-4 {
                self.warmup_hops = 0;
            }
            self.music_bed = (self.music_bed - 0.03).max(0.0);
            self.ac_ema *= 0.93;
            self.tonal_ema *= 0.93;
            self.has_prev_mag = false;
            self.verdict = ConsensusVerdict::MusicWins;
            if self.sfx_hold_sub > 0 {
                self.sfx_hold_sub -= 1;
            } else {
                self.sfx_restore = (self.sfx_restore - 0.30).max(0.0);
            }
            self.last_tonal = 0.0;
            self.last_ent = 0.0;
            self.last_ac = 0.0;
            self.last_crest = crest;
            self.last_duty = duty;
            return;
        }

        for i in 0..self.hop_samples {
            self.fft_in[i] = self.r_buf[i] * self.hann[i];
        }
        for slot in self.fft_in[self.hop_samples..FFT_LEN_512].iter_mut() {
            *slot = 0.0;
        }
        self.fft.rfft(&self.fft_in, &mut self.spec_ri);

        let mut tot_e = 0.0_f64;
        self.power[0] = (self.spec_ri[0] as f64).powi(2) + (self.spec_ri[1] as f64).powi(2) + 1e-12;
        for k in 1..BINS_END {
            let re = self.spec_ri[k * 2] as f64;
            let im = self.spec_ri[k * 2 + 1] as f64;
            let pk = re * re + im * im + 1e-12;
            self.power[k] = pk;
            tot_e += pk;
        }

        let mut flux_num = 0.0_f64;
        let mut mag_sum = 0.0_f64;
        let mut dot_p = 0.0_f64;
        let mut norm_cur = 0.0_f64;
        let mut norm_prev = 0.0_f64;
        for k in 1..BINS_END {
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

        let mut tonal_e = 0.0_f64;
        for k in 1..126 {
            let pk = self.power[k];
            if pk >= self.power[k - 1] && pk >= self.power[k + 1] && pk > 0.008 * tot_e {
                let left_start = k.saturating_sub(5);
                let left_med = if k > 1 {
                    median_slice(&self.power[left_start..k - 1])
                } else {
                    0.0
                };
                let right_end = 127.min(k + 6);
                let right_med = if k + 2 < right_end {
                    median_slice(&self.power[k + 2..right_end])
                } else {
                    0.0
                };
                if pk > 5.0 * left_med.max(right_med) {
                    tonal_e += self.power[k - 1] + pk + self.power[k + 1];
                }
            }
        }
        let tonal = (tonal_e / (tot_e + 1e-12)).clamp(0.0, 1.0);

        let mut ent_sum = 0.0_f64;
        for &pk in self.power.iter().take(BINS_END).skip(1) {
            let q = pk / (tot_e + 1e-12);
            ent_sum -= q * (q + 1e-12).ln();
        }
        let ent = (ent_sum / 127.0_f64.ln()).clamp(0.0, 1.0);
        let ac_r = self.residual_autocorr(dec_len);

        self.ac_ema = 0.80 * self.ac_ema + 0.20 * ac_r;
        self.ent_ema = 0.80 * self.ent_ema + 0.20 * ent;
        self.tonal_ema = 0.80 * self.tonal_ema + 0.20 * tonal;

        self.last_tonal = tonal;
        self.last_ent = ent;
        self.last_ac = ac_r;
        self.last_crest = crest;
        self.last_duty = duty;
        self.warmup_hops = (self.warmup_hops + 1).min(10);

        let music_frame = is_sig
            && rf >= 0.35
            && ((ac_r >= 0.56 && ent <= 0.53 && crest < 3.1)
                || (tonal >= 0.22 && ent <= 0.56)
                || (self.ac_ema >= 0.62 && self.ent_ema <= 0.50 && duty > 0.55));

        if music_frame {
            let step = if ac_r >= 0.65 || tonal >= 0.32 {
                0.16
            } else {
                0.08
            };
            self.music_bed = (self.music_bed + step).min(1.0);
        } else {
            self.music_bed = (self.music_bed - 0.08).max(0.0);
        }

        let broadband_sfx = is_sig
            && ((ent >= 0.52 && ac_r <= 0.50 && tonal < 0.22)
                || (ent >= 0.63 && tonal < 0.25));
        let isolated_resonant_transient =
            self.duty_fill >= 25 && duty < 0.22 && crest >= 2.35 && jump >= 2.0;
        let transient_sfx = is_sig
            && (jump >= 1.80 || crest >= 2.35 || flux >= 0.36)
            && ((tonal < 0.28 || spec_corr < 0.68) || isolated_resonant_transient)
            && (!music_frame || isolated_resonant_transient);
        let unsteady_nonmusic = is_sig
            && !music_frame
            && duty < 0.65
            && self.tonal_ema < 0.18
            && self.ac_ema < 0.54
            && ent >= 0.45;

        let prev_verdict = self.verdict;
        let (next_verdict, target_restore) = if (broadband_sfx || transient_sfx || unsteady_nonmusic)
            && ((self.music_bed < 0.55 && !music_frame)
                || (self.music_bed < 0.75 && isolated_resonant_transient))
        {
            (ConsensusVerdict::SfxVetoRestore, 0.94)
        } else if music_frame {
            self.sfx_hold_sub = 0;
            (ConsensusVerdict::MusicWins, 0.0)
        } else if self.music_bed >= 0.55
            && ((broadband_sfx && crest >= 2.65 && jump >= 2.0)
                || (jump >= 2.25 && (crest >= 2.75 || flux >= 0.42)))
        {
            let r = ((er - self.er_bg_ema) / (er + 1e-6)).clamp(0.0, 0.90);
            (ConsensusVerdict::SfxMusicNegotiating, r)
        } else {
            (ConsensusVerdict::MusicWins, 0.0)
        };

        if next_verdict == ConsensusVerdict::SfxVetoRestore
            && prev_verdict != ConsensusVerdict::SfxVetoRestore
        {
            self.sfx_protected_count = self.sfx_protected_count.saturating_add(1);
        }
        self.verdict = next_verdict;

        if target_restore > self.sfx_restore {
            self.sfx_restore = target_restore.min(self.sfx_restore + 0.85);
        } else if self.sfx_hold_sub > 0 {
            self.sfx_hold_sub -= 1;
        } else {
            self.sfx_restore = target_restore.max(self.sfx_restore - 0.32);
        }
    }
}
