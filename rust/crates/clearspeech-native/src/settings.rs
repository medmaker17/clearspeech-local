//! Persistent desktop user preferences (`settings.json`).

use crate::runtime::parse_model_id;
use clearspeech_dsp::sfx_arbiter::SfxProtectionMode;
use clearspeech_dsp::{ModelId, MusicStrength};
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};

/// UI language.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UiLang {
    Ar,
    En,
}

impl UiLang {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Ar => "ar",
            Self::En => "en",
        }
    }

    pub fn parse(raw: &str) -> Self {
        if raw.trim().eq_ignore_ascii_case("en") {
            Self::En
        } else {
            Self::Ar
        }
    }
}

/// Persistent desktop settings.
#[derive(Debug, Clone, PartialEq)]
pub struct UserSettings {
    pub language: UiLang,
    pub model: ModelId,
    pub preset: String,
    pub music_strength: MusicStrength,
    pub sfx_mode: SfxProtectionMode,
    pub voice_clarity: bool,
    pub smart_scenes: bool,
    pub wet_mix: f32,
    pub output_gain_db: f32,
    pub capture_dev: String,
    pub output_dev: String,
    pub mini_mode: bool,
}

impl Default for UserSettings {
    fn default() -> Self {
        Self {
            language: UiLang::Ar,
            model: ModelId::DpdfNetHr,
            preset: "auto".to_string(),
            music_strength: MusicStrength::Balanced,
            sfx_mode: SfxProtectionMode::Extended,
            voice_clarity: false,
            smart_scenes: true,
            wet_mix: 1.0,
            output_gain_db: 0.0,
            capture_dev: String::new(),
            output_dev: String::new(),
            mini_mode: false,
        }
    }
}

impl UserSettings {
    pub fn to_json_string(&self) -> String {
        let v = json!({
            "language": self.language.as_str(),
            "model": self.model.as_str(),
            "preset": self.preset,
            "musicStrength": self.music_strength.as_str(),
            "sfxMode": self.sfx_mode.as_str(),
            "voiceClarity": self.voice_clarity,
            "smartScenes": self.smart_scenes,
            "wetMix": self.wet_mix,
            "outputGainDb": self.output_gain_db,
            "captureDev": self.capture_dev,
            "outputDev": self.output_dev,
            "miniMode": self.mini_mode,
        });
        serde_json::to_string_pretty(&v).unwrap_or_default()
    }

    pub fn from_json_str(raw: &str) -> Self {
        let mut out = Self::default();
        let Ok(Value::Object(map)) = serde_json::from_str::<Value>(raw) else {
            return out;
        };
        if let Some(s) = map.get("language").and_then(Value::as_str) {
            out.language = UiLang::parse(s);
        }
        if let Some(s) = map.get("model").and_then(Value::as_str) {
            if let Some(m) = parse_model_id(s) {
                out.model = m;
            }
        }
        if let Some(s) = map.get("preset").and_then(Value::as_str) {
            out.preset = s.to_string();
        }
        if let Some(s) = map.get("musicStrength").and_then(Value::as_str) {
            if let Some(ms) = MusicStrength::parse(s) {
                out.music_strength = ms;
            }
        }
        if let Some(s) = map.get("sfxMode").and_then(Value::as_str) {
            out.sfx_mode = match s {
                "off" => SfxProtectionMode::Off,
                "standard" => SfxProtectionMode::Standard,
                _ => SfxProtectionMode::Extended,
            };
        }
        if let Some(b) = map.get("voiceClarity").and_then(Value::as_bool) {
            out.voice_clarity = b;
        }
        if let Some(b) = map.get("smartScenes").and_then(Value::as_bool) {
            out.smart_scenes = b;
        }
        if let Some(w) = map.get("wetMix").and_then(Value::as_f64) {
            if w.is_finite() {
                out.wet_mix = (w as f32).clamp(0.0, 1.0);
            }
        }
        if let Some(g) = map.get("outputGainDb").and_then(Value::as_f64) {
            if g.is_finite() {
                out.output_gain_db = (g as f32).clamp(-6.0, 6.0);
            }
        }
        if let Some(s) = map.get("captureDev").and_then(Value::as_str) {
            out.capture_dev = s.to_string();
        }
        if let Some(s) = map.get("outputDev").and_then(Value::as_str) {
            out.output_dev = s.to_string();
        }
        if let Some(b) = map.get("miniMode").and_then(Value::as_bool) {
            out.mini_mode = b;
        }
        out
    }

    pub fn load_default() -> Self {
        let p = default_settings_path();
        match fs::read_to_string(&p) {
            Ok(raw) => Self::from_json_str(&raw),
            Err(_) => Self::default(),
        }
    }

    pub fn save_default(&self) {
        let _ = self.save_to(&default_settings_path());
    }

    pub fn save_to(&self, path: &Path) -> Result<(), String> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("failed to create config dir: {e}"))?;
        }
        fs::write(path, self.to_json_string())
            .map_err(|e| format!("failed to write settings: {e}"))
    }
}

/// Returns `~/.config/clearspeech-local/settings.json` (Linux) or `%APPDATA%/ClearSpeechLocal/settings.json` (Windows).
pub fn default_settings_path() -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        if let Some(appdata) = std::env::var_os("APPDATA") {
            return PathBuf::from(appdata)
                .join("ClearSpeechLocal")
                .join("settings.json");
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        if let Some(xdg) = std::env::var_os("XDG_CONFIG_HOME") {
            if !xdg.is_empty() {
                return PathBuf::from(xdg)
                    .join("clearspeech-local")
                    .join("settings.json");
            }
        }
        if let Some(home) = std::env::var_os("HOME") {
            return PathBuf::from(home)
                .join(".config")
                .join("clearspeech-local")
                .join("settings.json");
        }
    }
    PathBuf::from("clearspeech_settings.json")
}

/// Returns user-imported permissive models directory.
pub fn user_models_dir() -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        if let Some(appdata) = std::env::var_os("APPDATA") {
            return PathBuf::from(appdata)
                .join("ClearSpeechLocal")
                .join("models");
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        if let Some(xdg) = std::env::var_os("XDG_DATA_HOME") {
            if !xdg.is_empty() {
                return PathBuf::from(xdg)
                    .join("clearspeech-local")
                    .join("models");
            }
        }
        if let Some(home) = std::env::var_os("HOME") {
            return PathBuf::from(home)
                .join(".local/share/clearspeech-local/models");
        }
    }
    PathBuf::from("models/user")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settings_roundtrip_preserves_fields() {
        let s = UserSettings {
            language: UiLang::En,
            model: ModelId::FastEnhancerS,
            preset: "cinema_sfx".to_string(),
            music_strength: MusicStrength::Ultra,
            sfx_mode: SfxProtectionMode::Standard,
            voice_clarity: true,
            smart_scenes: false,
            wet_mix: 0.85,
            output_gain_db: 2.5,
            capture_dev: "cap".to_string(),
            output_dev: "out".to_string(),
            mini_mode: true,
        };
        let raw = s.to_json_string();
        let decoded = UserSettings::from_json_str(&raw);
        assert_eq!(decoded, s);
    }
}
