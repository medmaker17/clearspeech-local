//! Audio backend abstraction for ClearSpeech Native.

#[cfg(target_os = "linux")]
pub mod linux_pulse;

#[cfg(target_os = "windows")]
pub mod windows_wasapi;

use crate::runtime::NativeEngine;
use crate::state::AppState;
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};

/// Pre-allocated stereo ring buffer for zero-allocation audio hop framing.
pub(crate) struct StereoRing {
    buf_l: Box<[f32]>,
    buf_r: Box<[f32]>,
    read_pos: usize,
    write_pos: usize,
    len: usize,
}

impl StereoRing {
    pub(crate) fn new(capacity: usize) -> Self {
        Self {
            buf_l: vec![0.0_f32; capacity].into_boxed_slice(),
            buf_r: vec![0.0_f32; capacity].into_boxed_slice(),
            read_pos: 0,
            write_pos: 0,
            len: 0,
        }
    }

    pub(crate) fn len(&self) -> usize {
        self.len
    }

    pub(crate) fn push_interleaved(&mut self, samples: &[f32]) {
        let cap = self.buf_l.len();
        let (pairs, _) = samples.as_chunks::<2>();
        for pair in pairs {
            if self.len == cap {
                self.read_pos = (self.read_pos + 1) % cap;
                self.len -= 1;
            }
            self.buf_l[self.write_pos] = pair[0];
            self.buf_r[self.write_pos] = pair[1];
            self.write_pos = (self.write_pos + 1) % cap;
            self.len += 1;
        }
    }

    pub(crate) fn pop_hop(&mut self, out_l: &mut [f32], out_r: &mut [f32], hop: usize) -> bool {
        if self.len < hop {
            return false;
        }
        let cap = self.buf_l.len();
        for i in 0..hop {
            out_l[i] = self.buf_l[self.read_pos];
            out_r[i] = self.buf_r[self.read_pos];
            self.read_pos = (self.read_pos + 1) % cap;
        }
        self.len -= hop;
        true
    }
}

/// Output audio device descriptor.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AudioDevice {
    /// Backend device identifier (e.g. PulseAudio sink name or WASAPI endpoint ID).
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
        capture_dev: Option<&str>,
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
    #[cfg(target_os = "windows")]
    {
        Box::new(windows_wasapi::WindowsWasapiBackend::new())
    }
    #[cfg(not(any(target_os = "linux", target_os = "windows")))]
    {
        Box::new(UnsupportedAudioBackend)
    }
}

#[cfg(not(any(target_os = "linux", target_os = "windows")))]
struct UnsupportedAudioBackend;

#[cfg(not(any(target_os = "linux", target_os = "windows")))]
impl AudioBackend for UnsupportedAudioBackend {
    fn list_output_devices(&self) -> Result<Vec<AudioDevice>, String> {
        Ok(Vec::new())
    }

    fn start(
        &mut self,
        _capture_dev: Option<&str>,
        _output_dev: Option<&str>,
        _state: Arc<Mutex<AppState>>,
        _engine: NativeEngine,
    ) -> Result<(), String> {
        Err("audio backend is only implemented for Linux and Windows".to_string())
    }

    fn stop(&mut self) {}

    fn is_running(&self) -> bool {
        false
    }
}
