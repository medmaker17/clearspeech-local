//! Shared application control state & telemetry.

use crate::runtime::default_guard_for_model;
use clearspeech_dsp::audio_scene::{AudioSceneState, SceneTelemetry};
use clearspeech_dsp::ModelId;
use serde_json::{json, Value};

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
            model_switching: false,
            peak_limiter_active: false,
            dual_mono_active: false,
            underrun_recovery: false,
            last_infer_ms: 0.0,
            last_rtf: 0.0,
            latency_ms: model.spec().algorithmic_delay_samples as f64 / 48.0,
            scene_telemetry: None,
            error: String::new(),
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
        })
    }
}
