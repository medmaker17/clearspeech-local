//! Zero-allocation, causal, 16-state Audio Scene & Operational State Machine.
//!
//! Combines real-time audio scene classification (clean speech auto-bypass with
//! 50 ms delay-line lookahead wakeup, human singing/chant protection, speech
//! collapse repair, quiet background music bed guard, sudden music onset fast
//! attack, music-only suppression, post-music cooldown, silence standby, and
//! warmup sync) with operational/protection state metadata (manual bypass,
//! peak limiter protection, underrun recovery, model switching, dual-mono/stereo,
//! and browser WASM auto-fallback).
//!
//! All buffers are fixed-size and pre-allocated for real-time audio threads.

use crate::sanitize::sanitize_f32;
use crate::sfx_arbiter::{ConsensusVerdict, SfxArbiter, SfxProtectionMode};

const SHELL_GAPS: [usize; 5] = [57, 23, 10, 4, 1];
const WIN_EX: usize = 150;
const WIN_ER: usize = 40;
const MONO_DEC_CAP: usize = 128;
const PROFILE_WIN: usize = 600;
/// Number of recent state transitions retained in the fixed telemetry ring.
pub const SCENE_HISTORY_CAP: usize = 6;

/// Complete 16-state taxonomy covering 10 audio scene states and 6 operational states.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AudioSceneState {
    /// Initial delay-line warmup (`ex <= 1e-4` before active history).
    WarmupSync,
    /// Prolonged silence (`RMS < 0.002` / `ex <= 1e-4` for >= 250 ms).
    SilenceStandby,
    /// Verified clean speech with no music bed — smoothly crossfades to 100% original audio
    /// while keeping neural monitoring active for <10 ms lookahead music wakeup.
    CleanSpeechPassthrough,
    /// Sustained human singing / acapella chanting without instruments — preserved untouched.
    SingingOrChant,
    /// Active speech/laughter/shout frame attenuated by the neural model — repaired toward dry.
    SpeechCollapseRepair,
    /// Sudden music onset interrupting clean passthrough — snaps wet back within 1 hop.
    MusicOnsetFastAttack,
    /// Faint background music bed (+10/+20 dB SNR) — locks passthrough out so bed stays removed.
    QuietBedGuard,
    /// Simultaneous active speech and music suppression.
    SpeechPlusMusic,
    /// Continuous music-only suppression with minimal speech peaks.
    MusicOnlySuppress,
    /// Post-music cooldown / reverb tail allowing model normalizers to relax cleanly.
    PostMusicTail,
    /// Dual-engine cross-check vetoed music suppression to preserve an SFX event.
    SfxVetoRestore,
    /// Dual-engine arbitration during simultaneous music bed and transient SFX.
    SfxMusicNegotiating,
    /// User-triggered Instant Bypass (operational overlay).
    ManualBypass,
    /// Live model switch in progress (operational overlay).
    ModelWarmSwitching,
    /// Buffer underrun fallback & smooth dry recovery (operational overlay).
    UnderrunRecovery,
    /// Hyperbolic peak limiter actively compressing peaks > 0.98 (operational overlay).
    PeakLimiterActive,
    /// Browser WebGPU auto-fallback to WASM SIMD (operational overlay).
    AutoFallbackWasm,
    /// Dual-mono deduplication active saving 50% neural compute (operational overlay).
    DualMonoDedup,
    /// Full independent stereo neural processing active (operational overlay).
    StereoSceneActive,
}

impl AudioSceneState {
    /// Returns the stable snake_case identifier for JSON/API serialization.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::WarmupSync => "warmup_sync",
            Self::SilenceStandby => "silence_standby",
            Self::CleanSpeechPassthrough => "clean_speech_passthrough",
            Self::SingingOrChant => "singing_or_chant",
            Self::SpeechCollapseRepair => "speech_collapse_repair",
            Self::MusicOnsetFastAttack => "music_onset_fast_attack",
            Self::QuietBedGuard => "quiet_bed_guard",
            Self::SpeechPlusMusic => "speech_plus_music",
            Self::MusicOnlySuppress => "music_only_suppress",
            Self::PostMusicTail => "post_music_tail",
            Self::SfxVetoRestore => "sfx_veto_restore",
            Self::SfxMusicNegotiating => "sfx_music_negotiating",
            Self::ManualBypass => "manual_bypass",
            Self::ModelWarmSwitching => "model_warm_switching",
            Self::UnderrunRecovery => "underrun_recovery",
            Self::PeakLimiterActive => "peak_limiter_active",
            Self::AutoFallbackWasm => "auto_fallback_wasm",
            Self::DualMonoDedup => "dual_mono_dedup",
            Self::StereoSceneActive => "stereo_scene_active",
        }
    }

    /// Returns the concise Arabic UI label.
    pub const fn label_ar(self) -> &'static str {
        match self {
            Self::WarmupSync => "تحمية ومزامنة",
            Self::SilenceStandby => "صمت / انتظار",
            Self::CleanSpeechPassthrough => "كلام نظيف (تجاوز تلقائي)",
            Self::SingingOrChant => "غناء بشري / ترتيل (محمي)",
            Self::SpeechCollapseRepair => "ترميم نبرة الكلام",
            Self::MusicOnsetFastAttack => "بداية موسيقى مفاجئة",
            Self::QuietBedGuard => "موسيقى هادئة بالخلفية",
            Self::SpeechPlusMusic => "عزل نشط (كلام + موسيقى)",
            Self::MusicOnlySuppress => "عزل موسيقى فقط",
            Self::PostMusicTail => "انتهاء الموسيقى (تهدئة)",
            Self::SfxVetoRestore => "حماية مؤثر صوتي",
            Self::SfxMusicNegotiating => "تفاهم المحركين (موسيقى + مؤثر)",
            Self::ManualBypass => "تجاوز يدوي (أصلي)",
            Self::ModelWarmSwitching => "تبديل النموذج بسلاسة",
            Self::UnderrunRecovery => "تعافي من التقطع",
            Self::PeakLimiterActive => "حماية الصوت من التشويش",
            Self::AutoFallbackWasm => "تحويل تلقائي إلى WASM",
            Self::DualMonoDedup => "مونو موفّر",
            Self::StereoSceneActive => "ستيريو كامل",
        }
    }

    /// Returns the concise English UI label.
    pub const fn label_en(self) -> &'static str {
        match self {
            Self::WarmupSync => "Warmup & Sync",
            Self::SilenceStandby => "Silence Standby",
            Self::CleanSpeechPassthrough => "Clean Speech (Auto-Bypass)",
            Self::SingingOrChant => "Human Singing / Chant (Protected)",
            Self::SpeechCollapseRepair => "Speech Collapse Repair",
            Self::MusicOnsetFastAttack => "Music Onset (Fast Attack)",
            Self::QuietBedGuard => "Quiet Music Bed Guard",
            Self::SpeechPlusMusic => "Active Separation (Speech + Music)",
            Self::MusicOnlySuppress => "Music-Only Suppression",
            Self::PostMusicTail => "Post-Music Cooldown",
            Self::SfxVetoRestore => "SFX Protected (Veto)",
            Self::SfxMusicNegotiating => "Dual-Engine Arbitration",
            Self::ManualBypass => "Manual Bypass",
            Self::ModelWarmSwitching => "Model Switching",
            Self::UnderrunRecovery => "Underrun Recovery",
            Self::PeakLimiterActive => "Peak Limiter Active",
            Self::AutoFallbackWasm => "Auto-Fallback to WASM",
            Self::DualMonoDedup => "Dual-Mono Saver",
            Self::StereoSceneActive => "Full Stereo",
        }
    }

    /// Returns `true` if this state is an operational/protection overlay rather than an audio scene.
    pub const fn is_operational(self) -> bool {
        matches!(
            self,
            Self::ManualBypass
                | Self::ModelWarmSwitching
                | Self::UnderrunRecovery
                | Self::PeakLimiterActive
                | Self::AutoFallbackWasm
                | Self::DualMonoDedup
                | Self::StereoSceneActive
        )
    }
}

/// Recorded transition between two scene states.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SceneTransition {
    /// Previous state.
    pub from: AudioSceneState,
    /// New active state.
    pub to: AudioSceneState,
    /// Elapsed audio stream time in milliseconds when the transition occurred.
    pub elapsed_ms: u64,
    /// Effective wet gain at the transition boundary in `[0, 1]`.
    pub wet_gain: f64,
}

/// Rolling 4-8 s audio content profile classification.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ContentProfile {
    /// Predominantly clean spoken dialogue.
    Speech,
    /// Frequent broadband/impulsive sound effects.
    SfxRich,
    /// Heavy or continuous background music bed.
    MusicHeavy,
    /// Mixed speech, SFX, and music.
    Balanced,
}

impl ContentProfile {
    /// Returns the stable snake_case identifier for JSON/API serialization.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Speech => "speech",
            Self::SfxRich => "sfx_rich",
            Self::MusicHeavy => "music_heavy",
            Self::Balanced => "balanced",
        }
    }
}

/// Diagnostic telemetry snapshot from [`AudioSceneEngine`].
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SceneTelemetry {
    /// Current classified audio scene state.
    pub state: AudioSceneState,
    /// Effective wet fraction applied by the scene engine (`0.0` = passthrough, `1.0` = full neural).
    pub wet_gain: f64,
    /// Clean-speech passthrough depth in `[0, 1]`.
    pub passthrough: f64,
    /// Clean-speech context confidence in `[0, 1]`.
    pub clean_context: f64,
    /// Speech-collapse repair depth in `[0, 1]`.
    pub repair: f64,
    /// Adaptive input RMS envelope.
    pub active_ex: f64,
    /// 15th percentile relative input energy over 1.5 s.
    pub p15_ex: f64,
    /// 25th percentile relative residual energy over 400 ms.
    pub p25_er: f64,
    /// 50th percentile frame residual ratio over 400 ms.
    pub p50_ratio: f64,
    /// Whether smart scene adaptation is enabled.
    pub smart_scenes_enabled: bool,
    /// Music bed activity in `[0, 1]`.
    pub music_activity: f64,
    /// SFX restoration fraction in `[0, 1]`.
    pub sfx_restore: f64,
    /// Active speech activity in `[0, 1]`.
    pub speech_activity: f64,
    /// Cumulative count of `SfxVetoRestore` rising-edge events.
    pub sfx_protected_count: u64,
    /// True when sustained/long-tail SFX protection is active.
    pub sustained_sfx: bool,
    /// Sustained SFX bed integrator in `[0, 1]`.
    pub sfx_bed: f64,
    /// Measured live music reduction in dB.
    pub music_reduction_db: f64,
    /// Rolling 6 s content profile classification.
    pub content_profile: ContentProfile,
    /// Recent transitions ordered oldest-to-newest (up to [`SCENE_HISTORY_CAP`]).
    pub history: [Option<SceneTransition>; SCENE_HISTORY_CAP],
    /// Number of valid entries in `history`.
    pub history_len: usize,
}

#[inline]
fn clamp01(v: f64) -> f64 {
    v.clamp(0.0, 1.0)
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
    let pos = (pct / 100.0) * ((count - 1) as f64);
    let lo = pos.floor() as usize;
    let hi = (count - 1).min(lo + 1);
    let frac = pos - (lo as f64);
    (scratch[lo] as f64) * (1.0 - frac) + (scratch[hi] as f64) * frac
}

/// Real-time-safe, zero-allocation 10-scene audio classifier & adaptive crossfader.
#[derive(Debug, Clone)]
pub struct AudioSceneEngine {
    sample_rate: u32,
    hop_samples: usize,
    sub_hop_samples: usize,
    smart_scenes_enabled: bool,

    ex_ring: [f32; WIN_EX],
    ex_scratch: [f32; WIN_EX],
    er_ring: [f32; WIN_ER],
    er_scratch: [f32; WIN_ER],
    ratio_ring: [f32; WIN_ER],
    ratio_scratch: [f32; WIN_ER],
    mono_dec_buf: [f32; MONO_DEC_CAP],
    dec_len: usize,

    sample_count: usize,
    sum_x_sq: f64,
    sum_r_sq: f64,
    sum_w_sq: f64,
    sub_count: usize,
    sub_sum_x_sq: f64,
    sub_sum_r_sq: f64,

    i_ex: usize,
    f_ex: usize,
    i_er: usize,
    f_er: usize,

    active_ex: f64,
    clean_ctx: f64,
    repair: f64,
    passthrough: f64,
    current_gain: f64,

    hops_since_quiet: usize,
    consec_music: usize,
    consec_strong: usize,
    silence_hops: usize,
    clean_hold: usize,
    onset_hops: usize,
    post_music_hops: usize,
    vocal_hops: usize,
    sub_strong: usize,
    prev_pitch_lag: i32,
    was_music: bool,
    fast_sub_attack: bool,

    last_p15_ex: f64,
    last_p25_er: f64,
    last_p50_ratio: f64,

    state: AudioSceneState,
    elapsed_ms: u64,
    history: [Option<SceneTransition>; SCENE_HISTORY_CAP],
    history_head: usize,
    history_len: usize,

    sfx_arbiter: SfxArbiter,
    speech_activity: f64,
    profile_ring: [u8; PROFILE_WIN],
    profile_idx: usize,
    profile_fill: usize,
    profile_speech: usize,
    profile_music: usize,
    profile_sfx: usize,
}

impl AudioSceneEngine {
    /// Creates a new [`AudioSceneEngine`] for `sample_rate` Hz with smart scenes enabled by default.
    pub fn new(sample_rate: u32) -> Self {
        let sr = sample_rate.max(8_000);
        let hop_samples = ((sr as f64) * 0.01).round().max(128.0) as usize;
        let sub_hop_samples = (hop_samples / 4).max(32);
        Self {
            sample_rate: sr,
            hop_samples,
            sub_hop_samples,
            smart_scenes_enabled: true,
            ex_ring: [0.0; WIN_EX],
            ex_scratch: [0.0; WIN_EX],
            er_ring: [0.0; WIN_ER],
            er_scratch: [0.0; WIN_ER],
            ratio_ring: [0.0; WIN_ER],
            ratio_scratch: [0.0; WIN_ER],
            mono_dec_buf: [0.0; MONO_DEC_CAP],
            dec_len: 0,
            sample_count: 0,
            sum_x_sq: 0.0,
            sum_r_sq: 0.0,
            sum_w_sq: 0.0,
            sub_count: 0,
            sub_sum_x_sq: 0.0,
            sub_sum_r_sq: 0.0,
            i_ex: 0,
            f_ex: 0,
            i_er: 0,
            f_er: 0,
            active_ex: 0.05,
            clean_ctx: 0.0,
            repair: 0.0,
            passthrough: 0.0,
            current_gain: 1.0,
            hops_since_quiet: 0,
            consec_music: 0,
            consec_strong: 0,
            silence_hops: 0,
            clean_hold: 0,
            onset_hops: 0,
            post_music_hops: 0,
            vocal_hops: 0,
            sub_strong: 0,
            prev_pitch_lag: -1,
            was_music: false,
            fast_sub_attack: false,
            last_p15_ex: 0.0,
            last_p25_er: 0.0,
            last_p50_ratio: 0.0,
            state: AudioSceneState::WarmupSync,
            elapsed_ms: 0,
            history: [None; SCENE_HISTORY_CAP],
            history_head: 0,
            history_len: 0,
            sfx_arbiter: SfxArbiter::new(sr),
            speech_activity: 0.0,
            profile_ring: [0; PROFILE_WIN],
            profile_idx: 0,
            profile_fill: 0,
            profile_speech: 0,
            profile_music: 0,
            profile_sfx: 0,
        }
    }

    /// Enables or disables automatic smart scene crossfading/repair.
    pub fn set_enabled(&mut self, enabled: bool) {
        self.smart_scenes_enabled = enabled;
        if !enabled {
            self.passthrough = 0.0;
            self.repair = 0.0;
            self.clean_hold = 0;
        }
    }

    /// Sets the SFX protection mode (`Off`, `Standard`, or `Extended`).
    pub fn set_sfx_mode(&mut self, mode: SfxProtectionMode) {
        self.sfx_arbiter.set_mode(mode);
    }

    /// Returns the active [`SfxProtectionMode`].
    #[inline]
    pub fn sfx_mode(&self) -> SfxProtectionMode {
        self.sfx_arbiter.mode()
    }

    /// Returns `true` when sustained/long-tail SFX protection is active.
    #[inline]
    pub fn is_sustained_sfx(&self) -> bool {
        self.smart_scenes_enabled && self.sfx_arbiter.is_sustained_sfx()
    }

    /// Returns the sustained SFX bed confidence in `[0, 1]`.
    #[inline]
    pub fn sfx_bed(&self) -> f64 {
        if self.smart_scenes_enabled {
            self.sfx_arbiter.sfx_bed()
        } else {
            0.0
        }
    }

    /// Returns whether automatic smart scene adaptation is enabled.
    pub fn is_enabled(&self) -> bool {
        self.smart_scenes_enabled
    }

    /// Resets all internal rings, envelopes, and transition history.
    pub fn reset(&mut self) {
        self.ex_ring.fill(0.0);
        self.er_ring.fill(0.0);
        self.ratio_ring.fill(0.0);
        self.mono_dec_buf.fill(0.0);
        self.dec_len = 0;
        self.sample_count = 0;
        self.sum_x_sq = 0.0;
        self.sum_r_sq = 0.0;
        self.sum_w_sq = 0.0;
        self.sub_count = 0;
        self.sub_sum_x_sq = 0.0;
        self.sub_sum_r_sq = 0.0;
        self.i_ex = 0;
        self.f_ex = 0;
        self.i_er = 0;
        self.f_er = 0;
        self.active_ex = 0.05;
        self.clean_ctx = 0.0;
        self.repair = 0.0;
        self.passthrough = 0.0;
        self.current_gain = 1.0;
        self.hops_since_quiet = 0;
        self.consec_music = 0;
        self.consec_strong = 0;
        self.silence_hops = 0;
        self.clean_hold = 0;
        self.onset_hops = 0;
        self.post_music_hops = 0;
        self.vocal_hops = 0;
        self.sub_strong = 0;
        self.prev_pitch_lag = -1;
        self.was_music = false;
        self.fast_sub_attack = false;
        self.last_p15_ex = 0.0;
        self.last_p25_er = 0.0;
        self.last_p50_ratio = 0.0;
        self.state = AudioSceneState::WarmupSync;
        self.elapsed_ms = 0;
        self.history = [None; SCENE_HISTORY_CAP];
        self.history_head = 0;
        self.history_len = 0;
        self.sfx_arbiter.reset();
        self.speech_activity = 0.0;
        self.profile_ring.fill(0);
        self.profile_idx = 0;
        self.profile_fill = 0;
        self.profile_speech = 0;
        self.profile_music = 0;
        self.profile_sfx = 0;
    }

    /// Returns the current SFX restoration fraction in `[0, 1]`.
    #[inline]
    pub fn sfx_restore(&self) -> f64 {
        if self.smart_scenes_enabled {
            self.sfx_arbiter.sfx_restore()
        } else {
            0.0
        }
    }

    /// Returns a reference to the internal [`SfxArbiter`].
    #[inline]
    pub fn sfx_arbiter(&self) -> &SfxArbiter {
        &self.sfx_arbiter
    }

    fn content_profile(&self) -> ContentProfile {
        let active = self.profile_speech + self.profile_music + self.profile_sfx;
        if active < 20 {
            return ContentProfile::Balanced;
        }
        let f = active as f64;
        let sfx_r = (self.profile_sfx as f64) / f;
        let mus_r = (self.profile_music as f64) / f;
        let sp_r = (self.profile_speech as f64) / f;
        if sfx_r >= 0.12 {
            ContentProfile::SfxRich
        } else if mus_r >= 0.45 {
            ContentProfile::MusicHeavy
        } else if sp_r >= 0.50 && mus_r < 0.20 {
            ContentProfile::Speech
        } else {
            ContentProfile::Balanced
        }
    }

    /// Returns the current wet fraction in `[0, 1]`.
    #[inline]
    pub fn gate(&self) -> f64 {
        self.current_gain
    }

    /// Returns the active scene state.
    #[inline]
    pub fn state(&self) -> AudioSceneState {
        self.state
    }

    /// Returns a snapshot of scene telemetry and recent transitions (oldest to newest).
    pub fn telemetry(&self) -> SceneTelemetry {
        let mut ordered = [None; SCENE_HISTORY_CAP];
        if self.history_len > 0 {
            let start = if self.history_len < SCENE_HISTORY_CAP {
                0
            } else {
                self.history_head
            };
            for i in 0..self.history_len {
                ordered[i] = self.history[(start + i) % SCENE_HISTORY_CAP];
            }
        }
        SceneTelemetry {
            state: self.state,
            wet_gain: self.current_gain,
            passthrough: self.passthrough,
            clean_context: self.clean_ctx,
            repair: self.repair,
            active_ex: self.active_ex,
            p15_ex: self.last_p15_ex,
            p25_er: self.last_p25_er,
            p50_ratio: self.last_p50_ratio,
            smart_scenes_enabled: self.smart_scenes_enabled,
            music_activity: self.sfx_arbiter.music_bed(),
            sfx_restore: self.sfx_restore(),
            speech_activity: self.speech_activity,
            sfx_protected_count: self.sfx_arbiter.sfx_protected_count(),
            sustained_sfx: self.is_sustained_sfx(),
            sfx_bed: self.sfx_bed(),
            music_reduction_db: 0.0,
            content_profile: self.content_profile(),
            history: ordered,
            history_len: self.history_len,
        }
    }

    fn record_transition(&mut self, next: AudioSceneState) {
        if next == self.state {
            return;
        }
        let tr = SceneTransition {
            from: self.state,
            to: next,
            elapsed_ms: self.elapsed_ms,
            wet_gain: self.current_gain,
        };
        self.history[self.history_head] = Some(tr);
        self.history_head = (self.history_head + 1) % SCENE_HISTORY_CAP;
        if self.history_len < SCENE_HISTORY_CAP {
            self.history_len += 1;
        }
        self.state = next;
    }

    /// Advances the scene engine by one stereo sample `(d_l, d_r)` vs neural `(w_l, w_r)`.
    #[inline]
    pub fn step_sample(&mut self, d_l: f32, d_r: f32, w_l: f32, w_r: f32) -> f64 {
        let dl = sanitize_f32(d_l) as f64;
        let dr = sanitize_f32(d_r) as f64;
        let wl = sanitize_f32(w_l) as f64;
        let wr = sanitize_f32(w_r) as f64;

        let x_sq = 0.5 * (dl * dl + dr * dr);
        let w_sq = 0.5 * (wl * wl + wr * wr);
        let rl = dl - wl;
        let rr = dr - wr;
        let r_sq = 0.5 * (rl * rl + rr * rr);

        self.sum_x_sq += x_sq;
        self.sum_r_sq += r_sq;
        self.sum_w_sq += w_sq;
        self.sub_sum_x_sq += x_sq;
        self.sub_sum_r_sq += r_sq;

        if self.sample_count.is_multiple_of(4) && self.dec_len < MONO_DEC_CAP {
            self.mono_dec_buf[self.dec_len] = (0.5 * (dl + dr)) as f32;
            self.dec_len += 1;
        }

        self.sfx_arbiter.step_sample(d_l, d_r, w_l, w_r);
        let sfx_veto_now = matches!(
            self.sfx_arbiter.verdict(),
            ConsensusVerdict::SfxVetoRestore | ConsensusVerdict::SfxMusicNegotiating
        );

        self.sub_count += 1;
        if self.sub_count >= self.sub_hop_samples {
            let n_sub = self.sub_count as f64;
            let s_ex = (self.sub_sum_x_sq / n_sub + 1e-12).sqrt();
            let s_er = (self.sub_sum_r_sq / n_sub + 1e-12).sqrt();
            self.sub_sum_x_sq = 0.0;
            self.sub_sum_r_sq = 0.0;
            self.sub_count = 0;

            if self.smart_scenes_enabled && self.passthrough > 0.05 && !sfx_veto_now {
                let s_rf = s_er / (s_ex + 1e-5);
                let s_rr = s_er / (self.active_ex + 1e-5);
                if s_ex > 0.008 && s_rf > 0.85 && s_rr > 0.30 {
                    self.sub_strong = self.sub_strong.saturating_add(1);
                    if self.sub_strong >= 3 {
                        self.fast_sub_attack = true;
                        self.passthrough = 0.0;
                        self.clean_hold = 0;
                        self.clean_ctx = 0.0;
                        self.repair = 0.0;
                    }
                } else {
                    self.sub_strong = 0;
                }
            } else {
                self.sub_strong = 0;
            }
        }

        let target_gain = if self.smart_scenes_enabled {
            clamp01((1.0 - self.repair) * (1.0 - self.passthrough))
        } else {
            1.0
        };
        if target_gain > self.current_gain {
            self.current_gain = target_gain.min(self.current_gain + 1.0 / 64.0);
        } else if target_gain < self.current_gain {
            self.current_gain = target_gain.max(self.current_gain - 1.0 / 240.0);
        }

        self.sample_count += 1;
        if self.sample_count >= self.hop_samples {
            self.update_hop();
        }
        self.current_gain
    }

    fn detect_pitch_periodicity(&self) -> (f64, i32) {
        let len = self.dec_len;
        if len < 96 {
            return (0.0, -1);
        }
        let mut best_ac = 0.0_f64;
        let mut best_lag = -1_i32;
        let mut lag = 24_usize;
        while lag < 96 && lag + 16 < len {
            let valid = len - lag;
            let mut num = 0.0_f64;
            let mut e1 = 0.0_f64;
            let mut e2 = 0.0_f64;
            for i in 0..valid {
                let a = self.mono_dec_buf[i + lag] as f64;
                let b = self.mono_dec_buf[i] as f64;
                num += a * b;
                e1 += a * a;
                e2 += b * b;
            }
            let den = (e1 * e2).sqrt() + 1e-12;
            let ac = num / den;
            if ac > best_ac {
                best_ac = ac;
                best_lag = lag as i32;
            }
            lag += 3;
        }
        (best_ac, best_lag)
    }

    fn update_hop(&mut self) {
        let n = self.sample_count.max(1);
        let ex = (self.sum_x_sq / (n as f64) + 1e-12).sqrt();
        let er = (self.sum_r_sq / (n as f64) + 1e-12).sqrt();
        let ew = (self.sum_w_sq / (n as f64) + 1e-12).sqrt();
        self.elapsed_ms = self
            .elapsed_ms
            .saturating_add(((n as u64) * 1000) / (self.sample_rate as u64));
        self.sum_x_sq = 0.0;
        self.sum_r_sq = 0.0;
        self.sum_w_sq = 0.0;
        self.sample_count = 0;
        let dec_len = self.dec_len;
        self.dec_len = 0;

        if ex <= 1e-4 {
            self.silence_hops = (self.silence_hops + 1).min(1000);
            self.repair = (self.repair - 1.0 / 6.0).max(0.0);
            self.vocal_hops = self.vocal_hops.saturating_sub(3);
            if self.silence_hops >= 30 {
                self.passthrough = (self.passthrough - 0.15).max(0.0);
                self.clean_hold = 0;
            }
            let next_state = if self.f_ex == 0 {
                AudioSceneState::WarmupSync
            } else if self.was_music && self.silence_hops < 35 {
                AudioSceneState::PostMusicTail
            } else {
                if self.silence_hops >= 35 {
                    self.was_music = false;
                }
                AudioSceneState::SilenceStandby
            };
            self.record_transition(next_state);
            self.fast_sub_attack = false;
            return;
        }

        self.silence_hops = 0;
        let a = if ex > self.active_ex { 0.10 } else { 0.008 };
        self.active_ex = (1.0 - a) * self.active_ex + a * ex;

        let rx = ex / (self.active_ex + 1e-5);
        let rr = er / (self.active_ex + 1e-5);
        let rf = er / (ex + 1e-5);

        self.ex_ring[self.i_ex] = rx as f32;
        self.i_ex = (self.i_ex + 1) % WIN_EX;
        if self.f_ex < WIN_EX {
            self.f_ex += 1;
        }

        self.er_ring[self.i_er] = rr as f32;
        self.ratio_ring[self.i_er] = rf as f32;
        self.i_er = (self.i_er + 1) % WIN_ER;
        if self.f_er < WIN_ER {
            self.f_er += 1;
        }

        let sfx_verdict = self.sfx_arbiter.verdict();
        let sfx_veto = sfx_verdict == ConsensusVerdict::SfxVetoRestore;
        let sfx_neg = sfx_verdict == ConsensusVerdict::SfxMusicNegotiating;
        let music_bed = self.sfx_arbiter.music_bed();

        if rx < 0.085 {
            self.hops_since_quiet = 0;
            self.consec_music = 0;
            self.consec_strong = 0;
        } else {
            self.hops_since_quiet += 1;
            if !sfx_veto {
                if (rf > 0.60 && rr > 0.12) || (rf > 0.35 && rr > 0.18) {
                    self.consec_music = (self.consec_music + 1).min(30);
                } else {
                    self.consec_music = self.consec_music.saturating_sub(3);
                }
                if rf > 0.78 && rr > 0.25 {
                    self.consec_strong = (self.consec_strong + 1).min(20);
                } else {
                    self.consec_strong = self.consec_strong.saturating_sub(3);
                }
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
        let cont_music = strong_onset
            || (self.hops_since_quiet >= 20 && self.consec_music >= 16 && p25_er > 0.08);
        let steady_bed = p15_ex >= 0.095 && (p25_er > 0.10 || p50_ratio > 0.42);
        let quiet_bed = self.f_ex >= 40 && p15_ex >= 0.095 && p25_er >= 0.044 && p50_ratio >= 0.22;
        let no_bed = p15_ex < 0.075 || (p25_er < 0.07 && p50_ratio < 0.35);

        if !sfx_veto && ex > 0.005 && rf > 0.75 && rr > 0.22 {
            self.onset_hops = (self.onset_hops + 1).min(20);
        } else if !sfx_veto {
            self.onset_hops = self.onset_hops.saturating_sub(2);
        }

        let is_clean = !cont_music && !steady_bed && no_bed;
        if self.fast_sub_attack || self.onset_hops >= 3 {
            self.clean_ctx = 0.0;
        } else if is_clean && self.onset_hops == 0 {
            self.clean_ctx = (self.clean_ctx + 0.10).min(1.0);
        } else if !is_clean && !sfx_veto {
            self.clean_ctx = (self.clean_ctx - 0.10).max(0.0);
        }

        if is_clean && !quiet_bed && rx > 0.22 && rf < 0.50 && dec_len >= 96 {
            self.dec_len = dec_len;
            let (best_ac, best_lag) = self.detect_pitch_periodicity();
            self.dec_len = 0;
            if best_ac > 0.84
                && self.prev_pitch_lag > 0
                && (best_lag - self.prev_pitch_lag).abs() <= 5
            {
                self.vocal_hops = (self.vocal_hops + 1).min(60);
            } else {
                self.vocal_hops = self.vocal_hops.saturating_sub(3);
            }
            self.prev_pitch_lag = if best_ac > 0.72 { best_lag } else { -1 };
        } else {
            self.vocal_hops = self.vocal_hops.saturating_sub(3);
            self.prev_pitch_lag = -1;
        }

        let instant_music = !sfx_veto
            && (self.fast_sub_attack
                || self.onset_hops >= 6
                || cont_music
                || steady_bed
                || quiet_bed);
        let was_pass = self.passthrough > 0.25 || self.fast_sub_attack;

        if self.smart_scenes_enabled {
            if instant_music {
                self.clean_hold = 0;
                self.passthrough = 0.0;
                if self.onset_hops >= 6 {
                    self.clean_ctx = 0.0;
                    self.repair = 0.0;
                }
            } else if self.passthrough > 0.05
                && is_clean
                && p25_er < 0.044
                && p50_ratio < 0.22
                && music_bed < 0.25
            {
                self.passthrough = (self.passthrough + 0.08).min(1.0);
            } else if is_clean
                && !quiet_bed
                && music_bed < 0.25
                && self.clean_ctx >= 0.85
                && self.f_ex >= 45
                && p25_er < 0.044
                && p50_ratio < 0.22
            {
                self.clean_hold = (self.clean_hold + 1).min(200);
                if self.clean_hold >= 18 {
                    self.passthrough = (self.passthrough + 0.08).min(1.0);
                }
            } else if !sfx_veto {
                self.clean_hold = self.clean_hold.saturating_sub(2);
                self.passthrough = (self.passthrough - 0.10).max(0.0);
            }

            let is_collapse = !sfx_veto && rx > 0.10 && rf > 0.50 && self.onset_hops < 6;
            let target_repair = if is_collapse { self.clean_ctx } else { 0.0 };
            if target_repair > self.repair {
                self.repair = target_repair;
            } else {
                self.repair = target_repair.max(self.repair - 1.0 / 6.0);
            }
        } else {
            self.passthrough = 0.0;
            self.repair = 0.0;
            self.clean_hold = 0;
        }

        let sp_target = if ex > 0.005 && !cont_music && !sfx_veto && rx > 0.15 {
            1.0
        } else {
            0.0
        };
        self.speech_activity = 0.92 * self.speech_activity + 0.08 * sp_target;

        let prof_tag = if sfx_veto || sfx_neg {
            3_u8
        } else if cont_music || steady_bed || quiet_bed || music_bed >= 0.45 {
            2_u8
        } else if ex > 0.005 {
            1_u8
        } else {
            0_u8
        };
        if self.profile_fill == PROFILE_WIN {
            match self.profile_ring[self.profile_idx] {
                1 => self.profile_speech = self.profile_speech.saturating_sub(1),
                2 => self.profile_music = self.profile_music.saturating_sub(1),
                3 => self.profile_sfx = self.profile_sfx.saturating_sub(1),
                _ => {}
            }
        } else {
            self.profile_fill += 1;
        }
        self.profile_ring[self.profile_idx] = prof_tag;
        match prof_tag {
            1 => self.profile_speech += 1,
            2 => self.profile_music += 1,
            3 => self.profile_sfx += 1,
            _ => {}
        }
        self.profile_idx = (self.profile_idx + 1) % PROFILE_WIN;

        let has_active_speech = ew > 0.018 && ew > 0.14 * er;
        let next_state = if instant_music && was_pass {
            self.was_music = true;
            self.post_music_hops = 0;
            AudioSceneState::MusicOnsetFastAttack
        } else if sfx_veto && self.passthrough < 0.50 {
            AudioSceneState::SfxVetoRestore
        } else if sfx_neg {
            self.was_music = true;
            self.post_music_hops = 0;
            AudioSceneState::SfxMusicNegotiating
        } else if !has_active_speech
            && (cont_music || (ex > 0.005 && rf > 0.75 && rr > 0.25 && !is_clean && !sfx_veto))
        {
            self.was_music = true;
            self.post_music_hops = 0;
            AudioSceneState::MusicOnlySuppress
        } else if quiet_bed && !steady_bed {
            self.was_music = true;
            self.post_music_hops = 0;
            AudioSceneState::QuietBedGuard
        } else if steady_bed || !is_clean {
            self.was_music = true;
            self.post_music_hops = 0;
            AudioSceneState::SpeechPlusMusic
        } else if self.was_music && self.post_music_hops < 30 {
            self.post_music_hops += 1;
            if self.post_music_hops >= 30 {
                self.was_music = false;
            }
            AudioSceneState::PostMusicTail
        } else if self.vocal_hops >= 30 {
            AudioSceneState::SingingOrChant
        } else if self.passthrough >= 0.50 {
            AudioSceneState::CleanSpeechPassthrough
        } else if self.repair > 0.15 {
            AudioSceneState::SpeechCollapseRepair
        } else if is_clean && self.clean_ctx >= 0.80 {
            AudioSceneState::CleanSpeechPassthrough
        } else {
            AudioSceneState::SpeechPlusMusic
        };

        self.record_transition(next_state);
        self.fast_sub_attack = false;
    }
}
