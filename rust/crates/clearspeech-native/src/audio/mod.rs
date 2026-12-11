//! Audio backend abstraction for ClearSpeech Native.

#[cfg(target_os = "linux")]
pub mod linux_pulse;

use crate::runtime::NativeEngine;
use crate::state::AppState;
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};

/// Output audio device descriptor.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AudioDevice {
    /// Backend device identifier (e.g. PulseAudio sink name).
    pub id: String,
    /// Human-readable device description.
    pub name: String,
}

impl AudioDevice {
    /// Converts to JSON `{ "id": ..., "name": ... }`.
    pub fn to_json(&self) -> Value {
        json!({
            "id": self.id,
            "name": self.name,
        })
    }
}

/// Platform audio backend interface.
pub trait AudioBackend: Send {
    /// Lists available hardware/virtual output devices (excluding ClearSpeech's own virtual sink).
    fn list_output_devices(&self) -> Result<Vec<AudioDevice>, String>;

    /// Starts real-time capture -> `NativeEngine` -> playback.
    fn start(
        &mut self,
        output_dev: Option<&str>,
        state: Arc<Mutex<AppState>>,
        engine: NativeEngine,
    ) -> Result<(), String>;

    /// Stops any active audio streams and cleans up virtual sinks.
    fn stop(&mut self);

    /// Returns whether the audio loop is currently active.
    fn is_running(&self) -> bool;
}

/// Creates the default platform [`AudioBackend`].
pub fn create_audio_backend() -> Box<dyn AudioBackend> {
    #[cfg(target_os = "linux")]
    {
        Box::new(linux_pulse::LinuxPulseBackend::new())
    }
    #[cfg(not(target_os = "linux"))]
    {
        Box::new(UnsupportedAudioBackend)
    }
}

#[cfg(not(target_os = "linux"))]
struct UnsupportedAudioBackend;

#[cfg(not(target_os = "linux"))]
impl AudioBackend for UnsupportedAudioBackend {
    fn list_output_devices(&self) -> Result<Vec<AudioDevice>, String> {
        Ok(Vec::new())
    }

    fn start(
        &mut self,
        _output_dev: Option<&str>,
        _state: Arc<Mutex<AppState>>,
        _engine: NativeEngine,
    ) -> Result<(), String> {
        Err("audio backend is only implemented for Linux PulseAudio/PipeWire".to_string())
    }

    fn stop(&mut self) {}

    fn is_running(&self) -> bool {
        false
    }
}
