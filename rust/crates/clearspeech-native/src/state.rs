//! Shared application control state & telemetry.

use crate::recorder::LiveWavRecorder;
use crate::runtime::default_guard_for_model;
use clearspeech_dsp::audio_scene::{AudioSceneState, SceneTelemetry};
use clearspeech_dsp::sfx_arbiter::SfxProtectionMode;
use clearspeech_dsp::{ModelId, MusicStrength};
use serde_json::{json, Value};
use std::sync::Arc;

/// Number of recent hops kept in the lock-free visualizer ring buffer.
pub const WAVE_HIST_LEN: usize = 96;

/// Shared runtime state exposed over `/api/state` and mutated by `/api/control`, `/api/start`, `/api/stop`.
#[derive(Debug, Clone)]
pub struct AppState {
    /// Whether the live audio processing loop is currently running.
    pub running: bool,
    /// Active (or desired) model identifier.
    pub model: ModelId,
    /// Instant Bypass flag.
    pub bypass: bool,
    /// Dry/Wet mix in `[0.0, 1.0]`.
    pub wet_mix: f32,
    /// Smart Audio Scene State Machine enabled flag (default `true`).
    pub smart_scenes: bool,
    /// Alias kept in sync with `smart_scenes` for backwards compatibility.
    pub clean_speech_guard: bool,
    /// Coherent residual music suppression strength (`Gentle`, `Balanced`, `Ultra`, `Off`).
    pub music_strength: MusicStrength,
    /// Long-duration SFX protection mode (`Off`, `Standard`, `Extended`).
    pub sfx_mode: SfxProtectionMode,
    /// Optional +2 dB @ 2.8 kHz Voice Clarity presence boost.
    pub voice_clarity: bool,
    /// Live measured music reduction in dB.
    pub music_reduction_db: f64,
    /// Output gain trim in dB (`[-6.0, +6.0]`).
    pub output_gain_db: f32,
    /// Active Smart Preset identifier (`"auto"`, `"cinema_sfx"`, `"strong"`, `"gentle"`, `"custom"`).
    pub active_preset: String,
    /// Active live WAV recorder handle (when recording).
    pub active_recorder: Option<Arc<LiveWavRecorder>>,
    /// True while live WAV recording is active.
    pub recording: bool,
    /// Live recording duration in seconds.
    pub recording_secs: f64,
    /// Path of the last saved live WAV recording.
    pub last_recording_path: Option<String>,
    /// Pre-allocated visualizer history: dry RMS.
    pub dry_rms_hist: [f32; WAVE_HIST_LEN],
    /// Pre-allocated visualizer history: cleaned output RMS.
    pub out_rms_hist: [f32; WAVE_HIST_LEN],
    /// Pre-allocated visualizer history: music reduction in dB.
    pub red_db_hist: [f32; WAVE_HIST_LEN],
    /// Pre-allocated visualizer history: SFX restore `[0, 1]`.
    pub sfx_hist: [f32; WAVE_HIST_LEN],
    /// Next write index into visualizer ring.
    pub hist_pos: usize,
    /// Latest hop input RMS.
    pub last_in_rms: f32,
    /// Latest hop output RMS.
    pub last_out_rms: f32,
    /// Total processed hops in current session.
    pub total_hops: u64,
    /// Total buffer underruns observed.
    pub underrun_count: u64,
    /// True while a live model switch is in progress.
    pub model_switching: bool,
    /// True if the hyperbolic peak limiter compressed audio in the last hop/window.
    pub peak_limiter_active: bool,
    /// True when dual-mono deduplication is active.
    pub dual_mono_active: bool,
    /// True during buffer underrun recovery.
    pub underrun_recovery: bool,
    /// Last hop inference+DSP time in ms.
    pub last_infer_ms: f64,
    /// Last Real-Time Factor (`infer_ms / hop_duration_ms`).
    pub last_rtf: f64,
    /// Algorithmic latency in ms.
    pub latency_ms: f64,
    /// Latest Smart Scene telemetry snapshot.
    pub scene_telemetry: Option<SceneTelemetry>,
    /// Last non-fatal or startup error message.
    pub error: String,
    /// Active physical output sink name on Linux (never `clearspeech_in`).
    pub active_output_sink: String,
    /// Number of active app streams automatically routed into `clearspeech_in`.
    pub routed_app_count: usize,
    /// Cached latest release check result.
    pub update_info: Option<crate::updater::UpdateCheckResult>,
    /// Update version dismissed by the user.
    pub dismissed_update_version: String,
}

impl Default for AppState {
    fn default() -> Self {
        Self::new(ModelId::DpdfNetHr)
    }
}

impl AppState {
    /// Creates initial state for `model`.
    pub fn new(model: ModelId) -> Self {
        let enabled = default_guard_for_model(model);
        Self {
            running: false,
            model,
            bypass: false,
            wet_mix: 1.0,
            smart_scenes: enabled,
            clean_speech_guard: enabled,
            music_strength: if enabled {
                MusicStrength::Balanced
            } else {
                MusicStrength::Off
            },
            sfx_mode: SfxProtectionMode::Standard,
            voice_clarity: false,
            music_reduction_db: 0.0,
            output_gain_db: 0.0,
            active_preset: "auto".to_string(),
            active_recorder: None,
            recording: false,
            recording_secs: 0.0,
            last_recording_path: None,
            dry_rms_hist: [0.0; WAVE_HIST_LEN],
            out_rms_hist: [0.0; WAVE_HIST_LEN],
            red_db_hist: [0.0; WAVE_HIST_LEN],
            sfx_hist: [0.0; WAVE_HIST_LEN],
            hist_pos: 0,
            last_in_rms: 0.0,
            last_out_rms: 0.0,
            total_hops: 0,
            underrun_count: 0,
            model_switching: false,
            peak_limiter_active: false,
            dual_mono_active: false,
            underrun_recovery: false,
            last_infer_ms: 0.0,
            last_rtf: 0.0,
            latency_ms: model.spec().algorithmic_delay_samples as f64 / 48.0,
            scene_telemetry: None,
            error: String::new(),
            active_output_sink: String::new(),
            routed_app_count: 0,
            update_info: None,
            dismissed_update_version: String::new(),
        }
    }

    /// Pushes one audio hop into the fixed-size visualizer ring buffer (zero allocations).
    pub fn push_visualizer_hop(&mut self, in_rms: f32, out_rms: f32, red_db: f32, sfx_restore: f32) {
        let idx = self.hist_pos % WAVE_HIST_LEN;
        self.dry_rms_hist[idx] = in_rms;
        self.out_rms_hist[idx] = out_rms;
        self.red_db_hist[idx] = red_db;
        self.sfx_hist[idx] = sfx_restore;
        self.hist_pos = (idx + 1) % WAVE_HIST_LEN;
        self.last_in_rms = in_rms;
        self.last_out_rms = out_rms;
        self.total_hops = self.total_hops.saturating_add(1);
    }

    /// Applies one of the 4 Smart Presets (`"auto"`, `"cinema_sfx"`, `"strong"`, `"gentle"`).
    pub fn apply_preset(&mut self, preset: &str) -> bool {
        match preset {
            "auto" => {
                self.smart_scenes = true;
                self.clean_speech_guard = true;
                self.wet_mix = 1.0;
                self.music_strength = MusicStrength::Balanced;
                self.sfx_mode = SfxProtectionMode::Standard;
                self.voice_clarity = false;
                self.active_preset = "auto".to_string();
                true
            }
            "cinema_sfx" => {
                self.smart_scenes = true;
                self.clean_speech_guard = true;
                self.wet_mix = 1.0;
                self.music_strength = MusicStrength::Balanced;
                self.sfx_mode = SfxProtectionMode::Extended;
                self.voice_clarity = true;
                self.active_preset = "cinema_sfx".to_string();
                true
            }
            "strong" => {
                self.smart_scenes = false;
                self.clean_speech_guard = false;
                self.wet_mix = 1.0;
                self.music_strength = MusicStrength::Ultra;
                self.sfx_mode = SfxProtectionMode::Off;
                self.voice_clarity = true;
                self.active_preset = "strong".to_string();
                true
            }
            "gentle" => {
                self.smart_scenes = true;
                self.clean_speech_guard = true;
                self.wet_mix = 0.85;
                self.music_strength = MusicStrength::Gentle;
                self.sfx_mode = SfxProtectionMode::Standard;
                self.voice_clarity = false;
                self.active_preset = "gentle".to_string();
                true
            }
            _ => false,
        }
    }

    /// Resolves the highest-priority active state across operational overlays and audio scene.
    pub fn active_state(&self) -> AudioSceneState {
        if self.bypass {
            AudioSceneState::ManualBypass
        } else if self.model_switching {
            AudioSceneState::ModelWarmSwitching
        } else if self.underrun_recovery {
            AudioSceneState::UnderrunRecovery
        } else if let Some(ref sc) = self.scene_telemetry {
            sc.state
        } else {
            AudioSceneState::WarmupSync
        }
    }

    /// Serializes state to the JSON schema expected by the web UI and tests.
    pub fn to_json(&self) -> Value {
        let active = self.active_state();
        let scene_json = self.scene_telemetry.map(|sc| {
            let mut hist = Vec::new();
            for tr in sc.history.iter().take(sc.history_len).flatten() {
                hist.push(json!({
                    "from": tr.from.as_str(),
                    "fromAr": tr.from.label_ar(),
                    "fromEn": tr.from.label_en(),
                    "to": tr.to.as_str(),
                    "toAr": tr.to.label_ar(),
                    "toEn": tr.to.label_en(),
                    "elapsedMs": tr.elapsed_ms,
                    "wetGain": tr.wet_gain,
                }));
            }
            json!({
                "state": sc.state.as_str(),
                "stateAr": sc.state.label_ar(),
                "stateEn": sc.state.label_en(),
                "wetGain": sc.wet_gain,
                "passthrough": sc.passthrough,
                "cleanContext": sc.clean_context,
                "repair": sc.repair,
                "activeEx": sc.active_ex,
                "p15Ex": sc.p15_ex,
                "p25Er": sc.p25_er,
                "p50Ratio": sc.p50_ratio,
                "smartScenesEnabled": sc.smart_scenes_enabled,
                "musicActivity": sc.music_activity,
                "sfxRestore": sc.sfx_restore,
                "speechActivity": sc.speech_activity,
                "sfxProtectedCount": sc.sfx_protected_count,
                "sustainedSfx": sc.sustained_sfx,
                "sfxBed": sc.sfx_bed,
                "musicReductionDb": sc.music_reduction_db,
                "contentProfile": sc.content_profile.as_str(),
                "history": hist,
            })
        });
        let legacy_guard = self.scene_telemetry.map(|sc| {
            json!({
                "guardGain": sc.wet_gain,
                "cleanContext": sc.clean_context,
                "repair": sc.repair,
                "activeEx": sc.active_ex,
                "p15Ex": sc.p15_ex,
                "p25Er": sc.p25_er,
                "p50Ratio": sc.p50_ratio,
            })
        });
        json!({
            "platform": if cfg!(target_os = "windows") { "windows" } else { "linux" },
            "running": self.running,
            "model": self.model.as_str(),
            "bypass": self.bypass,
            "wetMix": self.wet_mix,
            "smartScenes": self.smart_scenes,
            "cleanSpeechGuard": self.clean_speech_guard,
            "musicStrength": self.music_strength.as_str(),
            "sfxMode": self.sfx_mode.as_str(),
            "voiceClarity": self.voice_clarity,
            "musicReductionDb": self.music_reduction_db,
            "activeState": active.as_str(),
            "activeStateAr": active.label_ar(),
            "activeStateEn": active.label_en(),
            "peakLimiterActive": self.peak_limiter_active,
            "dualMonoActive": self.dual_mono_active,
            "modelSwitching": self.model_switching,
            "underrunRecovery": self.underrun_recovery,
            "lastInferMs": self.last_infer_ms,
            "lastRtf": self.last_rtf,
            "latencyMs": self.latency_ms,
            "sceneTelemetry": scene_json,
            "guardTelemetry": legacy_guard,
            "error": self.error,
            "update": self.update_info.as_ref().map(|u| {
                let dismissed = u.update_available
                    && !self.dismissed_update_version.is_empty()
                    && !crate::updater::is_newer_version(
                        &self.dismissed_update_version,
                        &u.latest_version,
                    );
                json!({
                    "currentVersion": u.current_version,
                    "latestVersion": u.latest_version,
                    "releaseUrl": u.release_url,
                    "updateAvailable": u.update_available,
                    "dismissed": dismissed,
                })
            }),
        })
    }
}
