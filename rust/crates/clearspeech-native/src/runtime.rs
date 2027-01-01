//! Neural audio runtime engine (`NativeEngine`), model resolution, and offline WAV / self-test runners.

use crate::settings::user_models_dir;
use crate::wav::{read_stereo_wav, write_stereo_wav_f32};
use clearspeech_dsp::audio_scene::{AudioSceneEngine, SceneTelemetry};
use clearspeech_dsp::auto_leveler::AutoLeveler;
use clearspeech_dsp::delay_mix::{BlockAudioMetrics, DelayCompensatedMixer};
use clearspeech_dsp::model_dsp::{DpdfNetDsp, FastEnhancerDsp, GtcrnDsp};
use clearspeech_dsp::onnx_meta::{extract_dpdfnet_meta, DpdfNetMeta};
use clearspeech_dsp::sfx_arbiter::SfxProtectionMode;
use clearspeech_dsp::{ModelId, MusicStrength};
use sha2::{Digest, Sha256};

/// Engine audio post-processing & SFX protection options.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EngineAudioConfig {
    pub music_strength: MusicStrength,
    pub sfx_mode: SfxProtectionMode,
    pub voice_clarity: bool,
}

impl Default for EngineAudioConfig {
    fn default() -> Self {
        Self {
            music_strength: MusicStrength::Balanced,
            sfx_mode: SfxProtectionMode::Standard,
            voice_clarity: false,
        }
    }
}
use clearspeech_ort::{OrtRuntime, OrtSession, TensorSpec};
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Instant;

const MAX_DELAY_SAMPLES: usize = 4096;
const MAX_HOST_HOP: usize = 768;

/// Parses a permissive model identifier string.
///
/// Never accepts `stemgen_rt` or any non-commercial model.
pub fn parse_model_id(raw: &str) -> Option<ModelId> {
    match raw.trim() {
        "dpdfnet_hr" => Some(ModelId::DpdfNetHr),
        "dpdfnet8_hr" => Some(ModelId::DpdfNet8Hr),
        "fastenhancer_s" => Some(ModelId::FastEnhancerS),
        "fastenhancer_t" => Some(ModelId::FastEnhancerT),
        "fastenhancer_m" => Some(ModelId::FastEnhancerM),
        "gtcrn" => Some(ModelId::Gtcrn),
        _ => None,
    }
}

/// Returns whether Smart Audio Scene Modes default to enabled for `id` (`true` for all models).
pub const fn default_guard_for_model(_id: ModelId) -> bool {
    true
}

fn model_filenames(id: ModelId) -> Result<(&'static str, Option<&'static str>), String> {
    match id {
        ModelId::DpdfNetHr => Ok((
            "dpdfnet2_48khz_hr.onnx",
            Some("dpdfnet2_48khz_hr.meta.json"),
        )),
        ModelId::DpdfNet8Hr => Ok((
            "dpdfnet8_48khz_hr.onnx",
            Some("dpdfnet8_48khz_hr.meta.json"),
        )),
        ModelId::FastEnhancerS => Ok(("fastenhancer_s.onnx", None)),
        ModelId::FastEnhancerT => Ok(("fastenhancer_t.onnx", None)),
        ModelId::FastEnhancerM => Ok(("fastenhancer_m.onnx", None)),
        ModelId::Gtcrn => Ok(("gtcrn_simple.onnx", None)),
        ModelId::StemgenRt => Err("non-commercial stemgen_rt model is not supported".to_string()),
    }
}

fn is_forbidden_model_path(path: &Path) -> bool {
    let s = path.to_string_lossy().to_ascii_lowercase();
    s.contains("non-commercial") || s.contains("stemgen") || s.contains("cc-by-nc")
}

/// Resolves the permissive models directory from AppImage or repo-dev locations.
///
/// Never resolves `models/non-commercial/`.
pub fn resolve_models_dir(exe_dir: Option<&Path>) -> Result<PathBuf, String> {
    if let Some(env_dir) = std::env::var_os("CLEARSPEECH_MODELS_DIR") {
        if !env_dir.is_empty() {
            let p = PathBuf::from(env_dir);
            if is_forbidden_model_path(&p) {
                return Err("refusing non-commercial models directory".to_string());
            }
            if p.is_dir() {
                return Ok(p);
            }
        }
    }

    let resolved_exe_dir = exe_dir.map(Path::to_path_buf).or_else(|| {
        std::env::current_exe()
            .ok()
            .and_then(|p| p.parent().map(Path::to_path_buf))
    });

    if let Some(dir) = resolved_exe_dir {
        let candidates = [
            dir.join("../share/clearspeech/models"),
            dir.join("models/permissive"),
            dir.join("../models/permissive"),
            dir.join("../../models/permissive"),
            dir.join("../../../models/permissive"),
        ];
        for cand in candidates {
            if cand.is_dir() && !is_forbidden_model_path(&cand) {
                return Ok(cand);
            }
        }
    }

    let cwd_models = PathBuf::from("models/permissive");
    if cwd_models.is_dir() {
        return Ok(cwd_models);
    }

    Err("could not locate permissive models directory".to_string())
}

fn parse_dpdfnet_meta_json(raw: &str) -> Result<DpdfNetMeta, String> {
    let val: Value =
        serde_json::from_str(raw).map_err(|e| format!("invalid DPDFNet .meta.json: {e}"))?;
    let state_size = val
        .get("state_size")
        .and_then(Value::as_u64)
        .and_then(|v| usize::try_from(v).ok())
        .ok_or_else(|| "missing state_size in .meta.json".to_string())?;
    let erb_arr = val
        .get("erb_norm_init")
        .and_then(Value::as_array)
        .ok_or_else(|| "missing erb_norm_init in .meta.json".to_string())?;
    let spec_arr = val
        .get("spec_norm_init")
        .and_then(Value::as_array)
        .ok_or_else(|| "missing spec_norm_init in .meta.json".to_string())?;

    let mut erb_norm_init = Vec::with_capacity(erb_arr.len());
    for item in erb_arr {
        let f = item
            .as_f64()
            .ok_or_else(|| "non-numeric erb_norm_init entry".to_string())? as f32;
        if !f.is_finite() {
            return Err("non-finite erb_norm_init entry".to_string());
        }
        erb_norm_init.push(f);
    }

    let mut spec_norm_init = Vec::with_capacity(spec_arr.len());
    for item in spec_arr {
        let f = item
            .as_f64()
            .ok_or_else(|| "non-numeric spec_norm_init entry".to_string())? as f32;
        if !f.is_finite() {
            return Err("non-finite spec_norm_init entry".to_string());
        }
        spec_norm_init.push(f);
    }

    let erb_norm_state_size = val
        .get("erb_norm_state_size")
        .and_then(Value::as_u64)
        .and_then(|v| usize::try_from(v).ok())
        .unwrap_or(erb_norm_init.len());
    let spec_norm_state_size = val
        .get("spec_norm_state_size")
        .and_then(Value::as_u64)
        .and_then(|v| usize::try_from(v).ok())
        .unwrap_or(spec_norm_init.len());

    Ok(DpdfNetMeta {
        state_size,
        erb_norm_state_size,
        spec_norm_state_size,
        erb_norm_init,
        spec_norm_init,
    })
}

enum DspBackend {
    Dpdf(Box<DpdfNetDsp>),
    FastEnhancer(Box<FastEnhancerDsp>),
    Gtcrn(Box<GtcrnDsp>),
}

fn resolve_model_file(models_dir: &Path, file_name: &str) -> PathBuf {
    let primary = models_dir.join(file_name);
    if primary.is_file() {
        return primary;
    }
    let user_cand = user_models_dir().join(file_name);
    if user_cand.is_file() && !is_forbidden_model_path(&user_cand) {
        return user_cand;
    }
    primary
}

/// Returns whether the permissive `.onnx` file for `id` is available locally.
pub fn is_model_available(models_dir: &Path, id: ModelId) -> bool {
    let Ok((onnx_file, _)) = model_filenames(id) else {
        return false;
    };
    let p = resolve_model_file(models_dir, onnx_file);
    p.is_file() && !is_forbidden_model_path(&p)
}

fn model_catalog_sha_and_cap(id: ModelId) -> Result<(&'static str, &'static str, u64), String> {
    match id {
        ModelId::DpdfNetHr => Ok((
            "dpdfnet2_48khz_hr.onnx",
            "7f0575a5cec0ba4ffd8f8bd657e06d007e4ccdd955d76faab922b9d3291dc14b",
            16 * 1024 * 1024,
        )),
        ModelId::DpdfNet8Hr => Ok((
            "dpdfnet8_48khz_hr.onnx",
            "7b3afbb260a08fe9af3d16e3bda992971be1e7e951d1dee7c2d235f5c43f5631",
            32 * 1024 * 1024,
        )),
        ModelId::FastEnhancerS => Ok((
            "fastenhancer_s.onnx",
            "f04ece2beed330da367264c54cedded62f65a117fbde5c005d3a88fc796d0ba3",
            4 * 1024 * 1024,
        )),
        ModelId::FastEnhancerT => Ok((
            "fastenhancer_t.onnx",
            "1993a3f58ae95d959123b3d28779c2800e0f016d6f4e1177f1213144f301b89c",
            2 * 1024 * 1024,
        )),
        ModelId::FastEnhancerM => Ok((
            "fastenhancer_m.onnx",
            "c7da800810b583f4734d757c6e14d235f3eec81476121b595743e5866b66efa2",
            8 * 1024 * 1024,
        )),
        ModelId::Gtcrn => Ok((
            "gtcrn_simple.onnx",
            "b4718df6228e7bdf1a8a435cf98f838636eb2fd331acabf86ba87c5192ebcb87",
            4 * 1024 * 1024,
        )),
        ModelId::StemgenRt => Err("non-commercial stemgen_rt model is not supported".to_string()),
    }
}

/// Verifies size + SHA-256 and imports an optional permissive `.onnx` model into `user_models_dir()`.
pub fn verify_and_import_model(id: ModelId, src_path: &Path) -> Result<PathBuf, String> {
    let (file_name, expected_sha, max_bytes) = model_catalog_sha_and_cap(id)?;
    let meta = fs::metadata(src_path)
        .map_err(|e| format!("failed to read '{}': {e}", src_path.display()))?;
    if meta.len() > max_bytes {
        return Err(format!(
            "model file exceeds max allowed size ({} > {max_bytes} bytes)",
            meta.len()
        ));
    }
    let bytes = fs::read(src_path)
        .map_err(|e| format!("failed to read model bytes: {e}"))?;
    let mut hasher = Sha256::new();
    hasher.update(&bytes);
    let got_sha = hex::encode(hasher.finalize());
    if got_sha != expected_sha {
        return Err(format!(
            "SHA-256 mismatch for {file_name}: expected {expected_sha}, got {got_sha}"
        ));
    }
    let dest_dir = user_models_dir();
    fs::create_dir_all(&dest_dir)
        .map_err(|e| format!("failed to create models directory: {e}"))?;
    let dest = dest_dir.join(file_name);
    fs::write(&dest, &bytes).map_err(|e| format!("failed to save model: {e}"))?;
    Ok(dest)
}

fn build_dsp_and_session(
    ort: &OrtRuntime,
    models_dir: &Path,
    id: ModelId,
) -> Result<(DspBackend, OrtSession), String> {
    let (onnx_file, meta_file) = model_filenames(id)?;
    let onnx_path = resolve_model_file(models_dir, onnx_file);
    if is_forbidden_model_path(&onnx_path) {
        return Err("refusing non-commercial model path".to_string());
    }
    let model_bytes = fs::read(&onnx_path)
        .map_err(|e| format!("failed to load model '{}': {e}", onnx_path.display()))?;

    match id {
        ModelId::DpdfNetHr | ModelId::DpdfNet8Hr => {
            let meta = if let Some(mf) = meta_file {
                let meta_path = resolve_model_file(models_dir, mf);
                if let Ok(raw) = fs::read_to_string(&meta_path) {
                    parse_dpdfnet_meta_json(&raw)?
                } else {
                    extract_dpdfnet_meta(&model_bytes)
                        .map_err(|e| format!("failed to extract DPDFNet metadata: {e}"))?
                }
            } else {
                extract_dpdfnet_meta(&model_bytes)
                    .map_err(|e| format!("failed to extract DPDFNet metadata: {e}"))?
            };

            let dsp = DpdfNetDsp::new(id, &meta).map_err(|e| e.to_string())?;
            let state_dim = i64::try_from(meta.state_size)
                .map_err(|_| "DPDFNet state_size overflows i64".to_string())?;
            let in_specs = [
                TensorSpec::new("spec", vec![1, 1, 481, 2]).map_err(|e| e.to_string())?,
                TensorSpec::new("state_in", vec![state_dim]).map_err(|e| e.to_string())?,
            ];
            let out_specs = [
                TensorSpec::new("spec_e", vec![1, 1, 481, 2]).map_err(|e| e.to_string())?,
                TensorSpec::new("state_out", vec![state_dim]).map_err(|e| e.to_string())?,
            ];
            let sess = ort
                .new_session(&model_bytes, &in_specs, &out_specs)
                .map_err(|e| e.to_string())?;
            Ok((DspBackend::Dpdf(Box::new(dsp)), sess))
        }
        ModelId::FastEnhancerS | ModelId::FastEnhancerT | ModelId::FastEnhancerM => {
            let dsp = FastEnhancerDsp::new(id).map_err(|e| e.to_string())?;
            let (hop, caches): (i64, Vec<Vec<i64>>) = match id {
                ModelId::FastEnhancerS => (
                    512,
                    vec![
                        vec![1, 512],
                        vec![1, 512],
                        vec![1, 48, 48],
                        vec![1, 48, 48],
                        vec![1, 48, 48],
                    ],
                ),
                ModelId::FastEnhancerT => (
                    512,
                    vec![vec![1, 512], vec![1, 512], vec![1, 24, 20], vec![1, 24, 20]],
                ),
                ModelId::FastEnhancerM => (
                    320,
                    vec![
                        vec![1, 704],
                        vec![1, 704],
                        vec![1, 72, 72],
                        vec![1, 72, 72],
                        vec![1, 72, 72],
                        vec![1, 72, 72],
                    ],
                ),
                _ => return Err("unexpected FastEnhancer variant".to_string()),
            };

            let mut in_specs = Vec::with_capacity(1 + caches.len());
            let mut out_specs = Vec::with_capacity(1 + caches.len());
            in_specs.push(TensorSpec::new("wav_in", vec![1, hop]).map_err(|e| e.to_string())?);
            out_specs.push(TensorSpec::new("wav_out", vec![1, hop]).map_err(|e| e.to_string())?);
            for (i, shape) in caches.into_iter().enumerate() {
                in_specs.push(
                    TensorSpec::new(format!("cache_in_{i}"), shape.clone())
                        .map_err(|e| e.to_string())?,
                );
                out_specs.push(
                    TensorSpec::new(format!("cache_out_{i}"), shape).map_err(|e| e.to_string())?,
                );
            }
            let sess = ort
                .new_session(&model_bytes, &in_specs, &out_specs)
                .map_err(|e| e.to_string())?;
            Ok((DspBackend::FastEnhancer(Box::new(dsp)), sess))
        }
        ModelId::Gtcrn => {
            let dsp = GtcrnDsp::new();
            let in_specs = [
                TensorSpec::new("mix", vec![1, 257, 1, 2]).map_err(|e| e.to_string())?,
                TensorSpec::new("conv_cache", vec![2, 1, 16, 16, 33]).map_err(|e| e.to_string())?,
                TensorSpec::new("tra_cache", vec![2, 3, 1, 1, 16]).map_err(|e| e.to_string())?,
                TensorSpec::new("inter_cache", vec![2, 1, 33, 16]).map_err(|e| e.to_string())?,
            ];
            let out_specs = [
                TensorSpec::new("enh", vec![1, 257, 1, 2]).map_err(|e| e.to_string())?,
                TensorSpec::new("conv_cache_out", vec![2, 1, 16, 16, 33])
                    .map_err(|e| e.to_string())?,
                TensorSpec::new("tra_cache_out", vec![2, 3, 1, 1, 16])
                    .map_err(|e| e.to_string())?,
                TensorSpec::new("inter_cache_out", vec![2, 1, 33, 16])
                    .map_err(|e| e.to_string())?,
            ];
            let sess = ort
                .new_session(&model_bytes, &in_specs, &out_specs)
                .map_err(|e| e.to_string())?;
            Ok((DspBackend::Gtcrn(Box::new(dsp)), sess))
        }
        ModelId::StemgenRt => Err("non-commercial stemgen_rt model is not supported".to_string()),
    }
}

#[inline]
const fn is_dpdf_model(id: ModelId) -> bool {
    matches!(id, ModelId::DpdfNetHr | ModelId::DpdfNet8Hr)
}

/// Real-time-safe stereo neural speech enhancement engine.
pub struct NativeEngine {
    ort: OrtRuntime,
    models_dir: PathBuf,
    model_id: ModelId,
    dsp: DspBackend,
    session: OrtSession,
    mixer: DelayCompensatedMixer,
    guard_enabled: bool,
    music_strength: MusicStrength,
    sfx_mode: SfxProtectionMode,
    voice_clarity: bool,
    last_scene: Option<SceneTelemetry>,
    last_peak_limited: bool,
    last_dual_mono: bool,
    hop_size: usize,
    wet_l: Box<[f32]>,
    wet_r: Box<[f32]>,
}

impl NativeEngine {
    /// Creates a new [`NativeEngine`] for `model_id` with pre-allocated hop buffers.
    pub fn new(
        ort: OrtRuntime,
        models_dir: PathBuf,
        model_id: ModelId,
        guard_enabled: bool,
    ) -> Result<Self, String> {
        let (mut dsp, session) = build_dsp_and_session(&ort, &models_dir, model_id)?;
        let spec = model_id.spec();
        let music_strength = if guard_enabled {
            MusicStrength::Balanced
        } else {
            MusicStrength::Off
        };
        let sfx_mode = SfxProtectionMode::Standard;
        if let DspBackend::Dpdf(ref mut dpdf) = dsp {
            dpdf.set_music_strength(music_strength);
        }
        let mut mixer =
            DelayCompensatedMixer::new(spec.algorithmic_delay_samples, MAX_DELAY_SAMPLES);
        mixer.set_music_strength(music_strength);
        mixer.set_voice_clarity(false);
        let mut scene = AudioSceneEngine::new(48_000);
        scene.set_enabled(guard_enabled);
        scene.set_sfx_mode(sfx_mode);
        mixer.set_audio_scene(Some(scene));
        mixer.set_auto_leveler(Some(AutoLeveler::new(48_000)));
        mixer.set_enhanced_auto_dsp(is_dpdf_model(model_id) && guard_enabled);

        Ok(Self {
            ort,
            models_dir,
            model_id,
            dsp,
            session,
            mixer,
            guard_enabled,
            music_strength,
            sfx_mode,
            voice_clarity: false,
            last_scene: None,
            last_peak_limited: false,
            last_dual_mono: false,
            hop_size: spec.host_hop_size,
            wet_l: vec![0.0_f32; MAX_HOST_HOP].into_boxed_slice(),
            wet_r: vec![0.0_f32; MAX_HOST_HOP].into_boxed_slice(),
        })
    }

    /// Returns the active [`ModelId`].
    pub fn model_id(&self) -> ModelId {
        self.model_id
    }

    /// Returns the active 48 kHz host hop size in samples.
    pub fn hop_size(&self) -> usize {
        self.hop_size
    }

    /// Returns the algorithmic latency in milliseconds at 48 kHz.
    pub fn latency_ms(&self) -> f64 {
        self.mixer.measured_latency_ms(48_000)
    }

    /// Sets Instant Bypass.
    pub fn set_bypass(&mut self, bypass: bool) {
        self.mixer.set_bypass(bypass);
    }

    /// Sets Dry/Wet mix in `[0.0, 1.0]`.
    pub fn set_wet_mix(&mut self, wet_mix: f32) {
        self.mixer.set_wet_mix(wet_mix);
    }

    /// Sets the coherent music suppression strength without reallocating.
    pub fn set_music_strength(&mut self, strength: MusicStrength) {
        self.music_strength = strength;
        self.mixer.set_music_strength(strength);
        if let DspBackend::Dpdf(ref mut dpdf) = self.dsp {
            dpdf.set_music_strength(strength);
        }
    }

    /// Sets the SFX protection mode (`Off`, `Standard`, or `Extended`).
    pub fn set_sfx_mode(&mut self, mode: SfxProtectionMode) {
        self.sfx_mode = mode;
        if let Some(scene) = self.mixer.audio_scene_mut() {
            scene.set_sfx_mode(mode);
        }
    }

    /// Enables or disables the +2 dB @ 2.8 kHz Voice Clarity presence boost.
    pub fn set_voice_clarity(&mut self, enabled: bool) {
        self.voice_clarity = enabled;
        self.mixer.set_voice_clarity(enabled);
    }

    /// Returns the live measured music reduction in dB.
    pub fn music_reduction_db(&self) -> f64 {
        self.mixer.music_reduction_db()
    }

    /// Enables or disables the Smart Audio Scene Engine without reallocating on disable.
    pub fn set_guard_enabled(&mut self, enabled: bool) {
        self.guard_enabled = enabled;
        if let Some(scene) = self.mixer.audio_scene_mut() {
            scene.set_enabled(enabled);
        } else {
            let mut scene = AudioSceneEngine::new(48_000);
            scene.set_enabled(enabled);
            self.mixer.set_audio_scene(Some(scene));
        }
        if !enabled {
            self.last_scene = self.mixer.audio_scene().map(AudioSceneEngine::telemetry);
        }
        self.mixer
            .set_enhanced_auto_dsp(is_dpdf_model(self.model_id) && enabled);
    }

    /// Returns the latest Smart Audio Scene telemetry snapshot, if active.
    pub fn scene_telemetry(&self) -> Option<SceneTelemetry> {
        self.last_scene
    }

    /// Returns `true` if the most recent hop triggered the peak limiter.
    pub fn peak_limiter_active(&self) -> bool {
        self.last_peak_limited
    }

    /// Returns `true` if dual-mono deduplication was active on the most recent hop.
    pub fn dual_mono_active(&self) -> bool {
        self.last_dual_mono
    }

    /// Switches to `new_id` atomically: if loading the new model fails, leaves the
    /// current engine untouched and returns `Err`.
    pub fn switch_model(&mut self, new_id: ModelId, guard_enabled: bool) -> Result<(), String> {
        if new_id == self.model_id {
            self.set_guard_enabled(guard_enabled);
            return Ok(());
        }
        let (mut new_dsp, new_session) = build_dsp_and_session(&self.ort, &self.models_dir, new_id)?;
        if let DspBackend::Dpdf(ref mut dpdf) = new_dsp {
            dpdf.set_music_strength(self.music_strength);
        }
        let spec = new_id.spec();
        self.dsp = new_dsp;
        self.session = new_session;
        self.model_id = new_id;
        self.hop_size = spec.host_hop_size;
        self.mixer.set_delay_samples(spec.algorithmic_delay_samples);
        self.mixer.set_music_strength(self.music_strength);
        self.mixer.set_voice_clarity(self.voice_clarity);
        self.set_guard_enabled(guard_enabled);
        if let Some(scene) = self.mixer.audio_scene_mut() {
            scene.set_sfx_mode(self.sfx_mode);
        }
        self.mixer
            .set_enhanced_auto_dsp(is_dpdf_model(self.model_id) && self.guard_enabled);
        self.mixer.reset();
        Ok(())
    }

    /// Processes exactly one stereo hop of `self.hop_size()` samples with zero heap allocations.
    ///
    /// Returns elapsed processing time in milliseconds.
    pub fn process_hop(
        &mut self,
        in_l: &[f32],
        in_r: &[f32],
        out_l: &mut [f32],
        out_r: &mut [f32],
    ) -> Result<f64, String> {
        let hop = self.hop_size;
        if in_l.len() < hop || in_r.len() < hop || out_l.len() < hop || out_r.len() < hop {
            return Err("hop slice shorter than engine hop_size".to_string());
        }

        let t0 = Instant::now();
        let mut dual_mono = false;
        let wet_opt = if self.mixer.is_bypassed() {
            None
        } else {
            let wl = &mut self.wet_l[..hop];
            let wr = &mut self.wet_r[..hop];
            match &mut self.dsp {
                DspBackend::Dpdf(dsp) => {
                    dual_mono = dsp
                        .process_hop(&mut self.session, &in_l[..hop], &in_r[..hop], wl, wr)
                        .map_err(|e| e.to_string())?;
                }
                DspBackend::FastEnhancer(dsp) => {
                    dual_mono = dsp
                        .process_hop(&mut self.session, &in_l[..hop], &in_r[..hop], wl, wr)
                        .map_err(|e| e.to_string())?;
                }
                DspBackend::Gtcrn(dsp) => {
                    dual_mono = dsp
                        .process_hop_48k(&mut self.session, &in_l[..hop], &in_r[..hop], wl, wr)
                        .map_err(|e| e.to_string())?;
                }
            }
            Some((&self.wet_l[..hop], &self.wet_r[..hop]))
        };

        let mut metrics = BlockAudioMetrics::default();
        self.mixer.process_block(
            &in_l[..hop],
            &in_r[..hop],
            wet_opt,
            &mut out_l[..hop],
            &mut out_r[..hop],
            Some(&mut metrics),
        );
        self.last_peak_limited = metrics.peak_limiter_hits > 0;
        self.last_dual_mono = dual_mono;
        self.last_scene = self.mixer.audio_scene().map(|sc| {
            let mut telem = sc.telemetry();
            telem.music_reduction_db = self.mixer.music_reduction_db();
            telem
        });

        Ok(t0.elapsed().as_secs_f64() * 1000.0)
    }
}

/// Processes a 48 kHz WAV file through `NativeEngine` and writes the enhanced stereo Float32 WAV.
#[allow(dead_code, clippy::too_many_arguments)]
pub fn run_wav_file(
    ort: &OrtRuntime,
    models_dir: &Path,
    model_id: ModelId,
    guard_enabled: bool,
    wet_mix: f32,
    wav_in: &Path,
    wav_out: &Path,
    print_scene_stats: bool,
) -> Result<(), String> {
    let cfg = if guard_enabled {
        EngineAudioConfig::default()
    } else {
        EngineAudioConfig {
            music_strength: MusicStrength::Off,
            sfx_mode: SfxProtectionMode::Off,
            voice_clarity: false,
        }
    };
    run_wav_file_with_config(
        ort,
        models_dir,
        model_id,
        guard_enabled,
        wet_mix,
        cfg,
        wav_in,
        wav_out,
        print_scene_stats,
    )
}

/// Processes a 48 kHz WAV file through `NativeEngine` with explicit [`EngineAudioConfig`].
#[allow(clippy::too_many_arguments)]
pub fn run_wav_file_with_config(
    ort: &OrtRuntime,
    models_dir: &Path,
    model_id: ModelId,
    guard_enabled: bool,
    wet_mix: f32,
    audio_cfg: EngineAudioConfig,
    wav_in: &Path,
    wav_out: &Path,
    print_scene_stats: bool,
) -> Result<(), String> {
    let wav = read_stereo_wav(wav_in)?;
    if wav.sample_rate != 48_000 {
        return Err(format!("expected 48000 Hz WAV, got {} Hz", wav.sample_rate));
    }

    let mut eng = NativeEngine::new(
        ort.clone(),
        models_dir.to_path_buf(),
        model_id,
        guard_enabled,
    )?;
    eng.set_wet_mix(wet_mix);
    eng.set_music_strength(audio_cfg.music_strength);
    eng.set_sfx_mode(audio_cfg.sfx_mode);
    eng.set_voice_clarity(audio_cfg.voice_clarity);

    let hop = eng.hop_size();
    let orig_len = wav.left.len();
    let padded_len = orig_len.div_ceil(hop) * hop;
    let mut in_l = wav.left;
    let mut in_r = wav.right;
    in_l.resize(padded_len, 0.0);
    in_r.resize(padded_len, 0.0);

    let mut out_l = vec![0.0_f32; padded_len];
    let mut out_r = vec![0.0_f32; padded_len];

    let mut total_ms = 0.0_f64;
    let mut hops = 0usize;
    let mut hop_times_ms = Vec::with_capacity(padded_len / hop);
    let mut state_counts = std::collections::BTreeMap::<&'static str, usize>::new();
    let mut passthrough_hops = 0usize;
    let mut peak_limiter_hops = 0usize;
    for off in (0..padded_len).step_by(hop) {
        let ms = eng.process_hop(
            &in_l[off..off + hop],
            &in_r[off..off + hop],
            &mut out_l[off..off + hop],
            &mut out_r[off..off + hop],
        )?;
        total_ms += ms;
        hop_times_ms.push(ms);
        hops += 1;
        if print_scene_stats {
            if let Some(sc) = eng.scene_telemetry() {
                *state_counts.entry(sc.state.as_str()).or_insert(0) += 1;
                if sc.passthrough >= 0.50 {
                    passthrough_hops += 1;
                }
            }
            if eng.peak_limiter_active() {
                peak_limiter_hops += 1;
            }
        }
    }

    out_l.truncate(orig_len);
    out_r.truncate(orig_len);

    let mut sum_sq = 0.0_f64;
    for &v in &out_l {
        if !v.is_finite() {
            return Err("non-finite sample produced".to_string());
        }
        sum_sq += (v as f64) * (v as f64);
    }
    let rms = if orig_len > 0 {
        (sum_sq / orig_len as f64).sqrt()
    } else {
        0.0
    };

    write_stereo_wav_f32(wav_out, 48_000, &out_l, &out_r)?;

    let avg_ms = if hops > 0 {
        total_ms / hops as f64
    } else {
        0.0
    };
    let warmed_start = if hop_times_ms.len() > 100 { 50 } else { 0 };
    let mut warmed = hop_times_ms[warmed_start..].to_vec();
    warmed.sort_by(f64::total_cmp);
    let p95_ms = if warmed.is_empty() {
        0.0
    } else {
        let idx = ((warmed.len() as f64) * 0.95).floor() as usize;
        warmed[idx.min(warmed.len() - 1)]
    };
    let rtf = avg_ms / (hop as f64 / 48.0);
    println!(
        "[NATIVE WAV OK] model={} guard={} hops={} avgHop={:.3}ms p95Hop={:.3}ms RTF={:.4} outRMS={:.4} -> {}",
        model_id.as_str(),
        guard_enabled,
        hops,
        avg_ms,
        p95_ms,
        rtf,
        rms,
        wav_out.display()
    );
    if print_scene_stats {
        let pt_pct = if hops > 0 {
            (passthrough_hops as f64 * 100.0) / (hops as f64)
        } else {
            0.0
        };
        let final_state = eng
            .scene_telemetry()
            .map(|s| s.state.as_str())
            .unwrap_or("warmup_sync");
        let stats = json!({
            "stateCounts": state_counts,
            "truePassthroughPct": pt_pct,
            "peakLimiterHops": peak_limiter_hops,
            "finalState": final_state,
            "hops": hops,
        });
        eprintln!("[SCENE_STATS] {stats}");
    }
    Ok(())
}

/// Runs a 2-pass zero-lag (`0`-sample delay) pre-clean on 48 kHz stereo PCM buffers.
///
/// Pass 1 warms up the neural model, scene classifier, SFX arbiter, and auto-leveler
/// using up to 2 seconds of audio plus a delay flush; Pass 2 processes the full buffer
/// and trims the exact algorithmic delay `D` so the output has `0`-sample lag.
#[allow(dead_code, clippy::too_many_arguments)]
pub fn run_preclean_2pass_samples(
    ort: &OrtRuntime,
    models_dir: &Path,
    model_id: ModelId,
    guard_enabled: bool,
    wet_mix: f32,
    in_l: &[f32],
    in_r: &[f32],
) -> Result<(Vec<f32>, Vec<f32>, Value), String> {
    run_preclean_2pass_samples_with_config(
        ort,
        models_dir,
        model_id,
        guard_enabled,
        wet_mix,
        EngineAudioConfig::default(),
        in_l,
        in_r,
    )
}

/// Runs a 2-pass zero-lag (`0`-sample delay) pre-clean on 48 kHz stereo PCM buffers with [`EngineAudioConfig`].
#[allow(clippy::too_many_arguments)]
pub fn run_preclean_2pass_samples_with_config(
    ort: &OrtRuntime,
    models_dir: &Path,
    model_id: ModelId,
    guard_enabled: bool,
    wet_mix: f32,
    audio_cfg: EngineAudioConfig,
    in_l: &[f32],
    in_r: &[f32],
) -> Result<(Vec<f32>, Vec<f32>, Value), String> {
    let orig_len = in_l.len().min(in_r.len());
    let mut eng = NativeEngine::new(
        ort.clone(),
        models_dir.to_path_buf(),
        model_id,
        guard_enabled,
    )?;
    eng.set_wet_mix(wet_mix);
    eng.set_music_strength(audio_cfg.music_strength);
    eng.set_sfx_mode(audio_cfg.sfx_mode);
    eng.set_voice_clarity(audio_cfg.voice_clarity);

    let hop = eng.hop_size();
    let delay = model_id.spec().algorithmic_delay_samples;
    let flush_hops = delay.div_ceil(hop).max(1);
    let zeros = vec![0.0_f32; hop];
    let mut scratch_l = vec![0.0_f32; hop];
    let mut scratch_r = vec![0.0_f32; hop];

    // Pass 1: warmup up to 2 seconds + delay flush
    let warmup_len = orig_len.min(48_000 * 2);
    let warmup_padded = warmup_len.div_ceil(hop) * hop;
    for off in (0..warmup_padded).step_by(hop) {
        let end = (off + hop).min(warmup_len);
        let chunk_len = end.saturating_sub(off);
        let mut wl = vec![0.0_f32; hop];
        let mut wr = vec![0.0_f32; hop];
        if chunk_len > 0 {
            wl[..chunk_len].copy_from_slice(&in_l[off..end]);
            wr[..chunk_len].copy_from_slice(&in_r[off..end]);
        }
        eng.process_hop(&wl, &wr, &mut scratch_l, &mut scratch_r)?;
    }
    for _ in 0..flush_hops {
        eng.process_hop(&zeros, &zeros, &mut scratch_l, &mut scratch_r)?;
    }

    // Pass 2: full signal + trailing delay padding, then slice [delay .. delay + orig_len]
    let total_needed = orig_len + delay;
    let padded_len = total_needed.div_ceil(hop) * hop;
    let mut p2_l = Vec::with_capacity(padded_len);
    let mut p2_r = Vec::with_capacity(padded_len);
    p2_l.extend_from_slice(&in_l[..orig_len]);
    p2_r.extend_from_slice(&in_r[..orig_len]);
    p2_l.resize(padded_len, 0.0);
    p2_r.resize(padded_len, 0.0);

    let mut out_l = vec![0.0_f32; padded_len];
    let mut out_r = vec![0.0_f32; padded_len];
    let mut total_ms = 0.0_f64;
    let mut hops = 0usize;
    let mut peak_limiter_hops = 0usize;

    for off in (0..padded_len).step_by(hop) {
        let ms = eng.process_hop(
            &p2_l[off..off + hop],
            &p2_r[off..off + hop],
            &mut out_l[off..off + hop],
            &mut out_r[off..off + hop],
        )?;
        total_ms += ms;
        hops += 1;
        if eng.peak_limiter_active() {
            peak_limiter_hops += 1;
        }
    }

    let aligned_l = out_l[delay..delay + orig_len].to_vec();
    let aligned_r = out_r[delay..delay + orig_len].to_vec();

    let mut in_sq = 0.0_f64;
    let mut out_sq = 0.0_f64;
    for i in 0..orig_len {
        let il = in_l[i] as f64;
        let ir = in_r[i] as f64;
        let ol = aligned_l[i] as f64;
        let or = aligned_r[i] as f64;
        if !ol.is_finite() || !or.is_finite() {
            return Err("non-finite sample produced in 2-pass preclean".to_string());
        }
        in_sq += 0.5 * (il * il + ir * ir);
        out_sq += 0.5 * (ol * ol + or * or);
    }
    let denom = orig_len.max(1) as f64;
    let in_rms = (in_sq / denom).sqrt();
    let out_rms = (out_sq / denom).sqrt();
    let music_removed_db = (10.0 * ((in_sq + 1e-12) / (out_sq + 1e-12)).log10()).max(0.0);
    let avg_ms = if hops > 0 { total_ms / hops as f64 } else { 0.0 };
    let rtf = avg_ms / (hop as f64 / 48.0);
    let sc = eng.scene_telemetry();

    let report = json!({
        "model": model_id.as_str(),
        "sampleRate": 48_000,
        "samples": orig_len,
        "lagSamples": 0,
        "algorithmicDelaySamples": delay,
        "inRms": in_rms,
        "outRms": out_rms,
        "musicRemovedDb": music_removed_db,
        "rtf": rtf,
        "sfxProtectedCount": sc.map_or(0, |s| s.sfx_protected_count),
        "contentProfile": sc.map_or("balanced", |s| s.content_profile.as_str()),
        "peakLimiterHops": peak_limiter_hops,
    });

    Ok((aligned_l, aligned_r, report))
}

/// Processes a 48 kHz WAV file with 2-pass zero-lag pre-clean and writes the aligned Float32 WAV.
#[allow(clippy::too_many_arguments)]
pub fn run_preclean_2pass_wav(
    ort: &OrtRuntime,
    models_dir: &Path,
    model_id: ModelId,
    guard_enabled: bool,
    wet_mix: f32,
    audio_cfg: EngineAudioConfig,
    wav_in: &Path,
    wav_out: &Path,
) -> Result<Value, String> {
    let wav = read_stereo_wav(wav_in)?;
    if wav.sample_rate != 48_000 {
        return Err(format!("expected 48000 Hz WAV, got {} Hz", wav.sample_rate));
    }
    let (out_l, out_r, report) = run_preclean_2pass_samples_with_config(
        ort,
        models_dir,
        model_id,
        guard_enabled,
        wet_mix,
        audio_cfg,
        &wav.left,
        &wav.right,
    )?;
    write_stereo_wav_f32(wav_out, 48_000, &out_l, &out_r)?;
    println!(
        "[NATIVE PRECLEAN OK] model={} samples={} lagSamples=0 rtf={:.4} -> {}",
        model_id.as_str(),
        out_l.len(),
        report["rtf"].as_f64().unwrap_or(0.0),
        wav_out.display()
    );
    Ok(report)
}

/// Runs a built-in synthetic 48 kHz self-test (no external WAV required).
pub fn run_builtin_self_test(
    ort: &OrtRuntime,
    models_dir: &Path,
    model_id: ModelId,
    guard_enabled: bool,
) -> Result<(), String> {
    let mut eng = NativeEngine::new(
        ort.clone(),
        models_dir.to_path_buf(),
        model_id,
        guard_enabled,
    )?;
    let hop = eng.hop_size();
    let total_samples = 48_000usize.div_ceil(hop) * hop;
    let mut in_l = vec![0.0_f32; total_samples];
    let mut in_r = vec![0.0_f32; total_samples];
    for i in 0..total_samples {
        let t = i as f32 / 48_000.0;
        let s = (2.0 * std::f32::consts::PI * 220.0 * t).sin() * 0.1
            + (2.0 * std::f32::consts::PI * 1000.0 * t).sin() * 0.05;
        in_l[i] = s;
        in_r[i] = s;
    }

    let mut out_l = vec![0.0_f32; total_samples];
    let mut out_r = vec![0.0_f32; total_samples];
    let mut total_ms = 0.0_f64;
    let mut hops = 0usize;
    for off in (0..total_samples).step_by(hop) {
        total_ms += eng.process_hop(
            &in_l[off..off + hop],
            &in_r[off..off + hop],
            &mut out_l[off..off + hop],
            &mut out_r[off..off + hop],
        )?;
        hops += 1;
    }

    let mut sum_sq = 0.0_f64;
    for (&l, &r) in out_l.iter().zip(out_r.iter()) {
        if !l.is_finite() || !r.is_finite() {
            return Err("self-test produced non-finite sample".to_string());
        }
        sum_sq += (l as f64) * (l as f64);
    }
    let rms = (sum_sq / total_samples as f64).sqrt();
    let avg_ms = total_ms / hops as f64;
    let rtf = avg_ms / (hop as f64 / 48.0);
    println!(
        "[NATIVE SELF-TEST OK] model={} guard={} hops={} avgHop={:.3}ms RTF={:.4} outRMS={:.4}",
        model_id.as_str(),
        guard_enabled,
        hops,
        avg_ms,
        rtf,
        rms
    );
    Ok(())
}

/// Measured CPU benchmark result for a neural model.
#[derive(Debug, Clone)]
pub struct BenchmarkResult {
    pub model: ModelId,
    pub avg_hop_ms: f64,
    pub rtf: f64,
    pub latency_ms: f64,
    pub realtime_safe: bool,
}

/// Benchmarks `model_id` over `hops` synthetic 48 kHz hops using `ort`.
pub fn benchmark_model(
    ort: &OrtRuntime,
    models_dir: &Path,
    model_id: ModelId,
    hops: usize,
) -> Result<BenchmarkResult, String> {
    let mut eng = NativeEngine::new(ort.clone(), models_dir.to_path_buf(), model_id, true)?;
    let hop = eng.hop_size();
    let n_hops = hops.max(10);
    let mut in_l = vec![0.0_f32; hop];
    let mut in_r = vec![0.0_f32; hop];
    let mut out_l = vec![0.0_f32; hop];
    let mut out_r = vec![0.0_f32; hop];

    let mut total_ms = 0.0_f64;
    for h in 0..n_hops {
        for i in 0..hop {
            let t = ((h * hop + i) as f32) / 48_000.0;
            let s = 0.12 * (2.0 * std::f32::consts::PI * 220.0 * t).sin()
                + 0.06 * (2.0 * std::f32::consts::PI * 880.0 * t).sin();
            in_l[i] = s;
            in_r[i] = s;
        }
        let ms = eng.process_hop(&in_l, &in_r, &mut out_l, &mut out_r)?;
        if h >= 4 {
            total_ms += ms;
        }
    }
    let measured_hops = (n_hops - 4).max(1) as f64;
    let avg_hop_ms = total_ms / measured_hops;
    let hop_dur_ms = hop as f64 / 48.0;
    let rtf = if hop_dur_ms > 0.0 {
        avg_hop_ms / hop_dur_ms
    } else {
        0.0
    };
    Ok(BenchmarkResult {
        model: model_id,
        avg_hop_ms,
        rtf,
        latency_ms: eng.latency_ms(),
        realtime_safe: rtf < 0.80,
    })
}

/// Summary of a 0-ms 2-pass pre-cleaned audio/video file.
#[derive(Debug, Clone)]
pub struct PrecleanMediaReport {
    pub output_path: PathBuf,
    pub music_removed_db: f64,
    pub sfx_protected_count: u64,
    #[allow(dead_code)]
    pub lag_ms: f64,
}

/// Pre-cleans any `.wav` or `ffmpeg`-supported audio/video file with 0-sample lag.
pub fn clean_media_file(
    ort: &OrtRuntime,
    models_dir: &Path,
    model_id: ModelId,
    guard_enabled: bool,
    wet_mix: f32,
    audio_cfg: EngineAudioConfig,
    input_path: &Path,
) -> Result<PrecleanMediaReport, String> {
    use std::process::{Command, Stdio};

    let ext = input_path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let stem = input_path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("cleaned");
    let parent = input_path.parent().unwrap_or_else(|| Path::new("."));
    let is_video = matches!(ext.as_str(), "mp4" | "mkv" | "webm" | "mov" | "avi");
    let out_ext = if is_video { ext.as_str() } else { "wav" };
    let out_path = parent.join(format!("{stem}_clearspeech.{out_ext}"));

    if ext == "wav" {
        let rep = run_preclean_2pass_wav(
            ort,
            models_dir,
            model_id,
            guard_enabled,
            wet_mix,
            audio_cfg,
            input_path,
            &out_path,
        )?;
        return Ok(PrecleanMediaReport {
            output_path: out_path,
            music_removed_db: rep.get("musicRemovedDb").and_then(Value::as_f64).unwrap_or(0.0),
            sfx_protected_count: rep
                .get("sfxProtectedCount")
                .and_then(Value::as_u64)
                .unwrap_or(0),
            lag_ms: 0.0,
        });
    }

    let tmp_dir = std::env::temp_dir().join(format!(
        "cs_gui_clean_{}_{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0)
    ));
    fs::create_dir_all(&tmp_dir).map_err(|e| format!("temp dir failed: {e}"))?;
    let wav_in = tmp_dir.join("in.wav");
    let wav_out = tmp_dir.join("out.wav");

    let dec = Command::new("ffmpeg")
        .args([
            "-y",
            "-i",
            &input_path.to_string_lossy(),
            "-vn",
            "-c:a",
            "pcm_f32le",
            "-ar",
            "48000",
            "-ac",
            "2",
            &wav_in.to_string_lossy(),
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    if !dec.map(|s| s.success()).unwrap_or(false) {
        let _ = fs::remove_dir_all(&tmp_dir);
        return Err("ffmpeg failed to decode input media (ensure ffmpeg is installed)".to_string());
    }

    let rep = match run_preclean_2pass_wav(
        ort,
        models_dir,
        model_id,
        guard_enabled,
        wet_mix,
        audio_cfg,
        &wav_in,
        &wav_out,
    ) {
        Ok(r) => r,
        Err(e) => {
            let _ = fs::remove_dir_all(&tmp_dir);
            return Err(e);
        }
    };

    if is_video {
        let audio_codec = if ext == "webm" { "libopus" } else { "aac" };
        let mux = Command::new("ffmpeg")
            .args([
                "-y",
                "-i",
                &input_path.to_string_lossy(),
                "-i",
                &wav_out.to_string_lossy(),
                "-map",
                "0:v:0",
                "-map",
                "1:a:0",
                "-c:v",
                "copy",
                "-c:a",
                audio_codec,
                "-b:a",
                "192k",
                "-shortest",
                &out_path.to_string_lossy(),
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
        if !mux.map(|s| s.success()).unwrap_or(false) {
            let _ = fs::remove_dir_all(&tmp_dir);
            return Err("ffmpeg failed to remux cleaned video".to_string());
        }
    } else {
        fs::copy(&wav_out, &out_path)
            .map_err(|e| format!("failed to write cleaned wav: {e}"))?;
    }

    let _ = fs::remove_dir_all(&tmp_dir);
    Ok(PrecleanMediaReport {
        output_path: out_path,
        music_removed_db: rep.get("musicRemovedDb").and_then(Value::as_f64).unwrap_or(0.0),
        sfx_protected_count: rep
            .get("sfxProtectedCount")
            .and_then(Value::as_u64)
            .unwrap_or(0),
        lag_ms: 0.0,
    })
}
