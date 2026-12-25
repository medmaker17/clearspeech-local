//! Lightweight pure-Rust native desktop GUI (`iced` 0.13 + `tiny-skia` software renderer).

pub mod i18n;
pub mod theme;
pub mod visualizer;

use crate::app_router::{list_active_app_streams, set_app_stream_routed, AppStreamInfo};
use crate::audio::{AudioBackend, AudioDevice};
use crate::gui::i18n::{content_profile_label, engine_meta, strings};
use crate::gui::theme::{
    badge_style, card_pad, card_style, centered_text, dir_heading, dir_row, meter_bar_style,
    primary_btn_style, raised_style, seg_btn_style, studio_slider_style, studio_theme,
    tab_btn_style, txt, txt_bold, ACCENT_AMBER, BG_BASE, DANGER_CORAL, OK_EMERALD, SFX_GOLD,
    TEXT_PRIMARY, TEXT_SECONDARY,
};
use crate::gui::visualizer::{DualEngineScope, ScopeSnapshot};
use crate::licenses::load_license_notices;
use crate::recorder::{default_recording_path, LiveWavRecorder};
use crate::runtime::{
    benchmark_model, clean_media_file, is_model_available, verify_and_import_model,
    BenchmarkResult, EngineAudioConfig, NativeEngine, PrecleanMediaReport,
};
use crate::settings::{UiLang, UserSettings};
use crate::state::AppState;
use crate::updater::{
    download_and_apply_update, fetch_latest_release, is_newer_version, notify_desktop_update,
    now_epoch_secs, open_release_url, sanitize_download_url, sanitize_release_url,
    UpdateCheckResult, UpdateInstallOutcome, CURRENT_VERSION, UPDATE_CACHE_TTL_SECS,
};
use clearspeech_dsp::audio_scene::{AudioSceneState, SceneTransition};
use clearspeech_dsp::sfx_arbiter::SfxProtectionMode;
use clearspeech_dsp::{ModelId, MusicStrength};
use clearspeech_ort::OrtRuntime;
use iced::alignment::Horizontal;
use iced::keyboard;
use iced::widget::{
    button, column, container, pick_list, progress_bar, scrollable, slider, Canvas, Space,
};
use iced::window;
use iced::{Alignment, Element, Length, Size, Subscription, Task};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

const FONT_REGULAR_BYTES: &[u8] = include_bytes!("../../assets/fonts/ReadexPro-Regular.ttf");
const FONT_SEMIBOLD_BYTES: &[u8] = include_bytes!("../../assets/fonts/ReadexPro-SemiBold.ttf");
const APP_ICON_PNG: &[u8] = include_bytes!("../../../../../public/icons/icon128.png");

async fn run_blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> Option<T> {
    let (tx, rx) = iced::futures::channel::oneshot::channel();
    std::thread::spawn(move || {
        let _ = tx.send(f());
    });
    rx.await.ok()
}

const ALL_PERMISSIVE_MODELS: [ModelId; 6] = [
    ModelId::DpdfNetHr,
    ModelId::FastEnhancerS,
    ModelId::FastEnhancerT,
    ModelId::Gtcrn,
    ModelId::DpdfNet8Hr,
    ModelId::FastEnhancerM,
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TabId {
    Live,
    Engines,
    Preclean,
    Routing,
}

#[derive(Debug, Clone)]
struct DeviceChoice {
    id: String,
    label: String,
}

impl std::fmt::Display for DeviceChoice {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.label)
    }
}

impl PartialEq for DeviceChoice {
    fn eq(&self, other: &Self) -> bool {
        self.id == other.id
    }
}
impl Eq for DeviceChoice {}

#[derive(Debug, Clone)]
enum PrecleanStatus {
    Queued,
    Processing,
    Done(PrecleanMediaReport),
    Failed(String),
}

#[derive(Debug, Clone)]
struct PrecleanJob {
    id: usize,
    input_path: PathBuf,
    status: PrecleanStatus,
}

#[derive(Debug, Clone)]
enum Message {
    Tick,
    WindowIdResolved(Option<window::Id>),
    SwitchTab(TabId),
    ToggleLang,
    ToggleMiniMode,
    ToggleCapture,
    CaptureStartFinished(Result<(), String>),
    CaptureStopFinished,
    ToggleBypass,
    ToggleRecording,
    SelectPreset(&'static str),
    SetMusicStrength(MusicStrength),
    SetSfxMode(SfxProtectionMode),
    ToggleVoiceClarity,
    ToggleSmartScenes,
    SetWetMix(f32),
    SetOutputGainDb(f32),
    SelectModel(ModelId),
    RequestImportModel(ModelId),
    ModelImported(ModelId, Result<PathBuf, String>),
    RunBenchmark,
    BenchmarkFinished(Result<Vec<BenchmarkResult>, String>),
    PickPrecleanFiles,
    FilesDropped(Vec<PathBuf>),
    ClearPrecleanQueue,
    PrecleanFinished(usize, Result<PrecleanMediaReport, String>),
    OpenFolder(PathBuf),
    SelectCaptureDevice(DeviceChoice),
    SelectOutputDevice(DeviceChoice),
    RefreshDevicesAndApps,
    ToggleAppRoute(u32, bool),
    ToggleLicenses,
    CyclePresetShortcut,
    CheckForUpdates,
    UpdateCheckFinished(Result<UpdateCheckResult, String>),
    AcceptAndInstallUpdate,
    UpdateInstallFinished(Result<UpdateInstallOutcome, String>),
    OpenUpdateUrl,
    DismissUpdate,
    CloseRequested(window::Id),
}

struct SharedBackend {
    state: Arc<Mutex<AppState>>,
    backend: Mutex<Box<dyn AudioBackend>>,
    ort: Option<OrtRuntime>,
    models_dir: PathBuf,
    doc_dir: Option<PathBuf>,
}

struct DesktopApp {
    shared: Arc<SharedBackend>,
    window_id: Option<window::Id>,
    lang: UiLang,
    tab: TabId,
    mini_mode: bool,
    settings: UserSettings,
    scope: ScopeSnapshot,

    // Cached snapshot of AppState for rendering
    running: bool,
    capture_busy: bool,
    active_output_sink: String,
    routed_app_count: usize,
    model: ModelId,
    bypass: bool,
    wet_mix: f32,
    output_gain_db: f32,
    smart_scenes: bool,
    music_strength: MusicStrength,
    sfx_mode: SfxProtectionMode,
    voice_clarity: bool,
    active_preset: String,
    active_state: AudioSceneState,
    speech_pct: f32,
    music_pct: f32,
    sfx_pct: f32,
    music_reduction_db: f64,
    sfx_protected_count: u64,
    sustained_sfx: bool,
    content_profile: &'static str,
    last_rtf: f64,
    last_infer_ms: f64,
    latency_ms: f64,
    last_in_rms: f32,
    last_out_rms: f32,
    underrun_count: u64,
    peak_limiter_active: bool,
    dual_mono_active: bool,
    model_switching: bool,
    recording: bool,
    recording_secs: f64,
    last_recording_path: Option<String>,
    history: Vec<SceneTransition>,
    error_msg: String,

    // Devices, Per-App Router, Models, Pre-Clean Queue, Benchmark, Licenses
    devices: Vec<AudioDevice>,
    capture_dev: String,
    output_dev: String,
    app_streams: Vec<AppStreamInfo>,
    app_router_err: Option<String>,
    model_avail: HashMap<ModelId, bool>,
    bench_running: bool,
    bench_results: HashMap<ModelId, BenchmarkResult>,
    preclean_jobs: Vec<PrecleanJob>,
    next_job_id: usize,
    preclean_busy: bool,
    show_licenses: bool,
    licenses_text: String,
    update_info: Option<UpdateCheckResult>,
    update_checking: bool,
    update_installing: bool,
    update_manual_check: bool,
    update_status_note: Option<String>,
}

fn load_app_icon() -> Option<window::Icon> {
    let img = image::load_from_memory(APP_ICON_PNG).ok()?.into_rgba8();
    let (w, h) = img.dimensions();
    window::icon::from_rgba(img.into_raw(), w, h).ok()
}

/// Launches the native `iced` desktop window.
pub fn run_desktop_app(
    state: Arc<Mutex<AppState>>,
    backend: Box<dyn AudioBackend>,
    ort: Option<OrtRuntime>,
    models_dir: PathBuf,
    doc_dir: Option<PathBuf>,
) -> Result<(), String> {
    let settings = UserSettings::load_default();
    if let Ok(mut st) = state.lock() {
        st.model = settings.model;
        st.smart_scenes = settings.smart_scenes;
        st.clean_speech_guard = settings.smart_scenes;
        st.wet_mix = settings.wet_mix;
        st.music_strength = settings.music_strength;
        st.sfx_mode = settings.sfx_mode;
        st.voice_clarity = settings.voice_clarity;
        st.output_gain_db = settings.output_gain_db;
        st.active_preset = settings.preset.clone();
        st.latency_ms = settings.model.spec().algorithmic_delay_samples as f64 / 48.0;
    }

    let shared = Arc::new(SharedBackend {
        state,
        backend: Mutex::new(backend),
        ort,
        models_dir,
        doc_dir,
    });

    let init_size = if settings.mini_mode {
        Size::new(390.0, 184.0)
    } else {
        Size::new(840.0, 680.0)
    };

    #[cfg(target_os = "linux")]
    let platform_specific = window::settings::PlatformSpecific {
        application_id: "clearspeech-local".to_string(),
        ..Default::default()
    };
    #[cfg(not(target_os = "linux"))]
    let platform_specific = window::settings::PlatformSpecific::default();

    let shared_for_boot = Arc::clone(&shared);
    let res = iced::application(
        DesktopApp::title,
        DesktopApp::update,
        DesktopApp::view,
    )
    .theme(|_| studio_theme())
    .subscription(DesktopApp::subscription)
    .font(FONT_REGULAR_BYTES)
    .font(FONT_SEMIBOLD_BYTES)
    .default_font(theme::FONT_REGULAR)
    .window(window::Settings {
        size: init_size,
        min_size: Some(Size::new(560.0, 480.0)),
        icon: load_app_icon(),
        exit_on_close_request: false,
        platform_specific,
        ..Default::default()
    })
    .run_with(move || DesktopApp::new(shared_for_boot, settings));

    res.map_err(|e| format!("GUI error: {e}"))
}

impl DesktopApp {
    fn new(shared: Arc<SharedBackend>, settings: UserSettings) -> (Self, Task<Message>) {
        let licenses_text = load_license_notices(shared.doc_dir.as_deref());
        let cached_update = if !settings.cached_latest_version.is_empty()
            && is_newer_version(CURRENT_VERSION, &settings.cached_latest_version)
        {
            Some(UpdateCheckResult {
                current_version: CURRENT_VERSION.to_string(),
                latest_version: settings.cached_latest_version.clone(),
                release_url: sanitize_release_url(&settings.cached_release_url),
                update_available: true,
                checked_at_secs: settings.last_update_check_secs,
                asset_download_url: sanitize_download_url(&settings.cached_asset_url),
                checksums_url: sanitize_download_url(&settings.cached_checksums_url),
            })
        } else {
            None
        };
        let needs_check = now_epoch_secs().saturating_sub(settings.last_update_check_secs)
            >= UPDATE_CACHE_TTL_SECS;
        if let Ok(mut st) = shared.state.lock() {
            st.dismissed_update_version = settings.dismissed_update_version.clone();
            st.update_info = cached_update.clone();
        }
        let mut app = Self {
            shared,
            window_id: None,
            lang: settings.language,
            tab: TabId::Live,
            mini_mode: settings.mini_mode,
            capture_dev: settings.capture_dev.clone(),
            output_dev: settings.output_dev.clone(),
            settings,
            scope: ScopeSnapshot::default(),
            running: false,
            capture_busy: false,
            active_output_sink: String::new(),
            routed_app_count: 0,
            model: ModelId::DpdfNetHr,
            bypass: false,
            wet_mix: 1.0,
            output_gain_db: 0.0,
            smart_scenes: true,
            music_strength: MusicStrength::Balanced,
            sfx_mode: SfxProtectionMode::Standard,
            voice_clarity: false,
            active_preset: "auto".to_string(),
            active_state: AudioSceneState::WarmupSync,
            speech_pct: 0.0,
            music_pct: 0.0,
            sfx_pct: 0.0,
            music_reduction_db: 0.0,
            sfx_protected_count: 0,
            sustained_sfx: false,
            content_profile: "balanced",
            last_rtf: 0.0,
            last_infer_ms: 0.0,
            latency_ms: 50.0,
            last_in_rms: 0.0,
            last_out_rms: 0.0,
            underrun_count: 0,
            peak_limiter_active: false,
            dual_mono_active: false,
            model_switching: false,
            recording: false,
            recording_secs: 0.0,
            last_recording_path: None,
            history: Vec::new(),
            error_msg: String::new(),
            devices: Vec::new(),
            app_streams: Vec::new(),
            app_router_err: None,
            model_avail: HashMap::new(),
            bench_running: false,
            bench_results: HashMap::new(),
            preclean_jobs: Vec::new(),
            next_job_id: 1,
            preclean_busy: false,
            show_licenses: false,
            licenses_text,
            update_info: cached_update,
            update_checking: needs_check,
            update_installing: false,
            update_manual_check: false,
            update_status_note: None,
        };
        app.refresh_devices_and_apps();
        app.refresh_model_availability();
        app.sync_from_shared();
        let win_task = window::get_oldest().map(Message::WindowIdResolved);
        let task = if needs_check {
            Task::batch([
                win_task,
                Task::perform(run_blocking(fetch_latest_release), |opt| {
                    Message::UpdateCheckFinished(
                        opt.unwrap_or_else(|| Err("worker closed".to_string())),
                    )
                }),
            ])
        } else {
            win_task
        };
        (app, task)
    }

    fn title(&self) -> String {
        strings(self.lang).app_title.to_string()
    }

    fn refresh_model_availability(&mut self) {
        self.model_avail.clear();
        for m in ALL_PERMISSIVE_MODELS {
            self.model_avail
                .insert(m, is_model_available(&self.shared.models_dir, m));
        }
    }

    fn refresh_devices_and_apps(&mut self) {
        if let Ok(b) = self.shared.backend.lock() {
            if let Ok(devs) = b.list_output_devices() {
                self.devices = devs;
            }
        }
        match list_active_app_streams() {
            Ok(streams) => {
                self.app_streams = streams;
                self.app_router_err = None;
            }
            Err(e) => {
                self.app_router_err = Some(e);
            }
        }
    }

    fn persist_settings(&mut self) {
        self.settings.language = self.lang;
        self.settings.model = self.model;
        self.settings.preset = self.active_preset.clone();
        self.settings.music_strength = self.music_strength;
        self.settings.sfx_mode = self.sfx_mode;
        self.settings.voice_clarity = self.voice_clarity;
        self.settings.smart_scenes = self.smart_scenes;
        self.settings.wet_mix = self.wet_mix;
        self.settings.output_gain_db = self.output_gain_db;
        self.settings.capture_dev = self.capture_dev.clone();
        self.settings.output_dev = self.output_dev.clone();
        self.settings.mini_mode = self.mini_mode;
        self.settings.save_default();
    }

    fn sync_from_shared(&mut self) {
        if let Ok(st) = self.shared.state.try_lock() {
            self.running = st.running;
            self.active_output_sink = st.active_output_sink.clone();
            self.routed_app_count = st.routed_app_count;
            self.model = st.model;
            self.bypass = st.bypass;
            self.wet_mix = st.wet_mix;
            self.output_gain_db = st.output_gain_db;
            self.smart_scenes = st.smart_scenes;
            self.music_strength = st.music_strength;
            self.sfx_mode = st.sfx_mode;
            self.voice_clarity = st.voice_clarity;
            self.active_preset = st.active_preset.clone();
            self.active_state = st.active_state();
            self.music_reduction_db = st.music_reduction_db;
            self.last_rtf = st.last_rtf;
            self.last_infer_ms = st.last_infer_ms;
            self.latency_ms = st.latency_ms;
            self.last_in_rms = st.last_in_rms;
            self.last_out_rms = st.last_out_rms;
            self.underrun_count = st.underrun_count;
            self.peak_limiter_active = st.peak_limiter_active;
            self.dual_mono_active = st.dual_mono_active;
            self.model_switching = st.model_switching;
            self.recording = st.recording;
            self.recording_secs = st.recording_secs;
            self.last_recording_path = st.last_recording_path.clone();
            self.error_msg = st.error.clone();

            self.scope = ScopeSnapshot {
                dry: st.dry_rms_hist,
                out: st.out_rms_hist,
                red_db: st.red_db_hist,
                sfx: st.sfx_hist,
                pos: st.hist_pos,
                running: st.running,
                bypass: st.bypass,
            };

            if let Some(ref sc) = st.scene_telemetry {
                self.speech_pct = if st.running {
                    (sc.speech_activity as f32 * 100.0).clamp(0.0, 100.0)
                } else {
                    0.0
                };
                self.music_pct = if st.running && !st.bypass {
                    (sc.music_activity as f32 * 100.0).clamp(0.0, 100.0)
                } else {
                    0.0
                };
                self.sfx_pct = if st.running && !st.bypass {
                    (sc.sfx_restore as f32 * 100.0).clamp(0.0, 100.0)
                } else {
                    0.0
                };
                self.sfx_protected_count = sc.sfx_protected_count;
                self.sustained_sfx = sc.sustained_sfx;
                self.content_profile = sc.content_profile.as_str();
                self.history.clear();
                for tr in sc.history.iter().take(sc.history_len).flatten() {
                    self.history.push(*tr);
                }
            } else {
                self.speech_pct = 0.0;
                self.music_pct = 0.0;
                self.sfx_pct = 0.0;
                self.sustained_sfx = false;
            }
        }
    }

    fn start_or_stop_capture_task(&mut self) -> Task<Message> {
        if self.capture_busy {
            return Task::none();
        }
        self.capture_busy = true;
        self.error_msg.clear();

        if self.running {
            self.stop_recording_if_active();
            let shared = Arc::clone(&self.shared);
            return Task::perform(
                async move {
                    let _ = run_blocking(move || {
                        if let Ok(mut b) = shared.backend.lock() {
                            b.stop();
                        }
                        if let Ok(mut st) = shared.state.lock() {
                            st.running = false;
                            st.active_output_sink.clear();
                            st.routed_app_count = 0;
                        }
                    })
                    .await;
                },
                |()| Message::CaptureStopFinished,
            );
        }

        let Some(ort) = self.shared.ort.clone() else {
            self.capture_busy = false;
            self.error_msg = "ONNX Runtime unavailable".to_string();
            return Task::none();
        };
        let (model, guard, ms, sm, vc) = if let Ok(mut st) = self.shared.state.lock() {
            st.error.clear();
            (
                st.model,
                st.smart_scenes && st.clean_speech_guard,
                st.music_strength,
                st.sfx_mode,
                st.voice_clarity,
            )
        } else {
            self.capture_busy = false;
            return Task::none();
        };

        let shared = Arc::clone(&self.shared);
        let capture_dev = self.capture_dev.clone();
        let output_dev = self.output_dev.clone();
        Task::perform(
            async move {
                run_blocking(move || {
                    let mut eng = NativeEngine::new(ort, shared.models_dir.clone(), model, guard)?;
                    eng.set_music_strength(ms);
                    eng.set_sfx_mode(sm);
                    eng.set_voice_clarity(vc);
                    let cap_opt = if capture_dev.is_empty() {
                        None
                    } else {
                        Some(capture_dev.as_str())
                    };
                    let out_opt = if output_dev.is_empty() {
                        None
                    } else {
                        Some(output_dev.as_str())
                    };
                    let mut b = shared
                        .backend
                        .lock()
                        .map_err(|_| "audio backend mutex poisoned".to_string())?;
                    b.start(cap_opt, out_opt, Arc::clone(&shared.state), eng)?;
                    if let Ok(mut st) = shared.state.lock() {
                        st.running = true;
                        st.error.clear();
                    }
                    Ok(())
                })
                .await
                .unwrap_or_else(|| Err("capture worker thread exited".to_string()))
            },
            Message::CaptureStartFinished,
        )
    }

    fn stop_recording_if_active(&mut self) {
        let rec_opt = if let Ok(mut st) = self.shared.state.lock() {
            st.recording = false;
            st.recording_secs = 0.0;
            st.active_recorder.take()
        } else {
            None
        };
        if let Some(rec) = rec_opt {
            match rec.stop() {
                Ok((path, _dur)) => {
                    if let Ok(mut st) = self.shared.state.lock() {
                        st.last_recording_path = Some(path.to_string_lossy().into_owned());
                    }
                }
                Err(e) => {
                    if let Ok(mut st) = self.shared.state.lock() {
                        st.error = e;
                    }
                }
            }
        }
    }

    fn toggle_recording(&mut self) {
        if self.recording {
            self.stop_recording_if_active();
            self.sync_from_shared();
            return;
        }
        let path = default_recording_path();
        match LiveWavRecorder::start(path) {
            Ok(rec) => {
                if let Ok(mut st) = self.shared.state.lock() {
                    st.active_recorder = Some(rec);
                    st.recording = true;
                    st.recording_secs = 0.0;
                    st.error.clear();
                }
            }
            Err(e) => {
                if let Ok(mut st) = self.shared.state.lock() {
                    st.error = e;
                }
            }
        }
        self.sync_from_shared();
    }

    fn enqueue_preclean_paths(&mut self, paths: Vec<PathBuf>) -> Task<Message> {
        for p in paths {
            if p.is_file() {
                let id = self.next_job_id;
                self.next_job_id += 1;
                self.preclean_jobs.push(PrecleanJob {
                    id,
                    input_path: p,
                    status: PrecleanStatus::Queued,
                });
            }
        }
        self.start_next_preclean_job()
    }

    fn start_next_preclean_job(&mut self) -> Task<Message> {
        if self.preclean_busy {
            return Task::none();
        }
        let Some(idx) = self
            .preclean_jobs
            .iter()
            .position(|j| matches!(j.status, PrecleanStatus::Queued))
        else {
            return Task::none();
        };
        let Some(ort) = self.shared.ort.clone() else {
            self.preclean_jobs[idx].status =
                PrecleanStatus::Failed("ONNX Runtime unavailable".to_string());
            return Task::none();
        };

        self.preclean_busy = true;
        self.preclean_jobs[idx].status = PrecleanStatus::Processing;
        let job_id = self.preclean_jobs[idx].id;
        let input_path = self.preclean_jobs[idx].input_path.clone();
        let models_dir = self.shared.models_dir.clone();
        let model = self.model;
        let guard = self.smart_scenes;
        let wet_mix = self.wet_mix;
        let cfg = EngineAudioConfig {
            music_strength: self.music_strength,
            sfx_mode: self.sfx_mode,
            voice_clarity: self.voice_clarity,
        };

        Task::perform(
            async move {
                let res = run_blocking(move || {
                    clean_media_file(&ort, &models_dir, model, guard, wet_mix, cfg, &input_path)
                })
                .await
                .unwrap_or_else(|| Err("worker thread exited".to_string()));
                (job_id, res)
            },
            |(id, res)| Message::PrecleanFinished(id, res),
        )
    }

    fn update(&mut self, message: Message) -> Task<Message> {
        match message {
            Message::Tick => {
                self.sync_from_shared();
                Task::none()
            }
            Message::WindowIdResolved(id) => {
                self.window_id = id;
                Task::none()
            }
            Message::SwitchTab(t) => {
                self.tab = t;
                if t == TabId::Routing {
                    self.refresh_devices_and_apps();
                }
                Task::none()
            }
            Message::ToggleLang => {
                self.lang = match self.lang {
                    UiLang::Ar => UiLang::En,
                    UiLang::En => UiLang::Ar,
                };
                self.persist_settings();
                Task::none()
            }
            Message::ToggleMiniMode => {
                self.mini_mode = !self.mini_mode;
                self.persist_settings();
                if let Some(wid) = self.window_id {
                    let sz = if self.mini_mode {
                        Size::new(390.0, 184.0)
                    } else {
                        Size::new(840.0, 680.0)
                    };
                    return window::resize(wid, sz);
                }
                Task::none()
            }
            Message::ToggleCapture => self.start_or_stop_capture_task(),
            Message::CaptureStartFinished(res) => {
                self.capture_busy = false;
                if let Err(e) = res {
                    if let Ok(mut st) = self.shared.state.lock() {
                        st.running = false;
                        st.error = e.clone();
                    }
                    self.error_msg = e;
                }
                self.refresh_devices_and_apps();
                self.sync_from_shared();
                Task::none()
            }
            Message::CaptureStopFinished => {
                self.capture_busy = false;
                self.refresh_devices_and_apps();
                self.sync_from_shared();
                Task::none()
            }
            Message::ToggleBypass => {
                if let Ok(mut st) = self.shared.state.lock() {
                    st.bypass = !st.bypass;
                }
                self.sync_from_shared();
                Task::none()
            }
            Message::ToggleRecording => {
                self.toggle_recording();
                Task::none()
            }
            Message::SelectPreset(p) => {
                if let Ok(mut st) = self.shared.state.lock() {
                    st.apply_preset(p);
                }
                self.sync_from_shared();
                self.persist_settings();
                Task::none()
            }
            Message::CyclePresetShortcut => {
                let next = match self.active_preset.as_str() {
                    "auto" => "cinema_sfx",
                    "cinema_sfx" => "strong",
                    "strong" => "gentle",
                    _ => "auto",
                };
                if let Ok(mut st) = self.shared.state.lock() {
                    st.apply_preset(next);
                }
                self.sync_from_shared();
                self.persist_settings();
                Task::none()
            }
            Message::SetMusicStrength(ms) => {
                if let Ok(mut st) = self.shared.state.lock() {
                    st.music_strength = ms;
                    st.active_preset = "custom".to_string();
                }
                self.sync_from_shared();
                self.persist_settings();
                Task::none()
            }
            Message::SetSfxMode(sm) => {
                if let Ok(mut st) = self.shared.state.lock() {
                    st.sfx_mode = sm;
                    st.active_preset = "custom".to_string();
                }
                self.sync_from_shared();
                self.persist_settings();
                Task::none()
            }
            Message::ToggleVoiceClarity => {
                if let Ok(mut st) = self.shared.state.lock() {
                    st.voice_clarity = !st.voice_clarity;
                    st.active_preset = "custom".to_string();
                }
                self.sync_from_shared();
                self.persist_settings();
                Task::none()
            }
            Message::ToggleSmartScenes => {
                if let Ok(mut st) = self.shared.state.lock() {
                    let next = !st.smart_scenes;
                    st.smart_scenes = next;
                    st.clean_speech_guard = next;
                    st.active_preset = "custom".to_string();
                }
                self.sync_from_shared();
                self.persist_settings();
                Task::none()
            }
            Message::SetWetMix(val) => {
                let clamped = val.clamp(0.0, 1.0);
                if let Ok(mut st) = self.shared.state.lock() {
                    st.wet_mix = clamped;
                    st.active_preset = "custom".to_string();
                }
                self.sync_from_shared();
                self.persist_settings();
                Task::none()
            }
            Message::SetOutputGainDb(db) => {
                let clamped = db.clamp(-6.0, 6.0);
                if let Ok(mut st) = self.shared.state.lock() {
                    st.output_gain_db = clamped;
                }
                self.sync_from_shared();
                self.persist_settings();
                Task::none()
            }
            Message::SelectModel(m) => {
                if m == ModelId::StemgenRt {
                    return Task::none();
                }
                if !self.model_avail.get(&m).copied().unwrap_or(false) {
                    return Task::none();
                }
                if let Ok(mut st) = self.shared.state.lock() {
                    st.model = m;
                    st.error.clear();
                    if !st.running {
                        st.latency_ms = m.spec().algorithmic_delay_samples as f64 / 48.0;
                    }
                }
                self.sync_from_shared();
                self.persist_settings();
                Task::none()
            }
            Message::RequestImportModel(m) => Task::perform(
                async move {
                    let picked = rfd::AsyncFileDialog::new()
                        .add_filter("ONNX Model", &["onnx"])
                        .pick_file()
                        .await;
                    let Some(fh) = picked else {
                        return (m, Err("cancelled".to_string()));
                    };
                    let path = fh.path().to_path_buf();
                    let res = run_blocking(move || verify_and_import_model(m, &path))
                        .await
                        .unwrap_or_else(|| Err("import thread exited".to_string()));
                    (m, res)
                },
                |(m, res)| Message::ModelImported(m, res),
            ),
            Message::ModelImported(m, res) => {
                match res {
                    Ok(_) => {
                        self.refresh_model_availability();
                        if let Ok(mut st) = self.shared.state.lock() {
                            st.model = m;
                            st.error.clear();
                        }
                        self.sync_from_shared();
                        self.persist_settings();
                    }
                    Err(e) if e == "cancelled" => {}
                    Err(e) => {
                        self.error_msg = e;
                    }
                }
                Task::none()
            }
            Message::RunBenchmark => {
                if self.bench_running {
                    return Task::none();
                }
                let Some(ort) = self.shared.ort.clone() else {
                    self.error_msg = "ONNX Runtime unavailable".to_string();
                    return Task::none();
                };
                self.bench_running = true;
                let models_dir = self.shared.models_dir.clone();
                let available: Vec<ModelId> = ALL_PERMISSIVE_MODELS
                    .into_iter()
                    .filter(|m| self.model_avail.get(m).copied().unwrap_or(false))
                    .collect();
                Task::perform(
                    async move {
                        run_blocking(move || {
                            let mut out = Vec::new();
                            for m in available {
                                if let Ok(r) = benchmark_model(&ort, &models_dir, m, 60) {
                                    out.push(r);
                                }
                            }
                            Ok(out)
                        })
                        .await
                        .unwrap_or_else(|| Err("benchmark thread exited".to_string()))
                    },
                    Message::BenchmarkFinished,
                )
            }
            Message::BenchmarkFinished(res) => {
                self.bench_running = false;
                if let Ok(list) = res {
                    self.bench_results.clear();
                    for item in list {
                        self.bench_results.insert(item.model, item);
                    }
                }
                Task::none()
            }
            Message::PickPrecleanFiles => Task::perform(
                async {
                    let files = rfd::AsyncFileDialog::new()
                        .add_filter(
                            "Audio / Video",
                            &["wav", "mp4", "mkv", "webm", "mp3", "m4a", "flac", "ogg"],
                        )
                        .pick_files()
                        .await;
                    files
                        .unwrap_or_default()
                        .into_iter()
                        .map(|f| f.path().to_path_buf())
                        .collect()
                },
                Message::FilesDropped,
            ),
            Message::FilesDropped(paths) => {
                if !paths.is_empty() {
                    self.tab = TabId::Preclean;
                    self.mini_mode = false;
                }
                self.enqueue_preclean_paths(paths)
            }
            Message::ClearPrecleanQueue => {
                self.preclean_jobs
                    .retain(|j| matches!(j.status, PrecleanStatus::Processing));
                Task::none()
            }
            Message::PrecleanFinished(job_id, res) => {
                self.preclean_busy = false;
                if let Some(job) = self.preclean_jobs.iter_mut().find(|j| j.id == job_id) {
                    job.status = match res {
                        Ok(r) => PrecleanStatus::Done(r),
                        Err(e) => PrecleanStatus::Failed(e),
                    };
                }
                self.start_next_preclean_job()
            }
            Message::OpenFolder(path) => {
                let target = if path.is_file() {
                    path.parent().unwrap_or(&path).to_path_buf()
                } else {
                    path
                };
                open_folder_in_os(&target);
                Task::none()
            }
            Message::SelectCaptureDevice(choice) => {
                self.capture_dev = choice.id;
                self.persist_settings();
                Task::none()
            }
            Message::SelectOutputDevice(choice) => {
                self.output_dev = choice.id;
                self.persist_settings();
                Task::none()
            }
            Message::RefreshDevicesAndApps => {
                self.refresh_devices_and_apps();
                Task::none()
            }
            Message::ToggleAppRoute(stream_id, target_route) => {
                let restore = if self.active_output_sink.is_empty() {
                    None
                } else {
                    Some(self.active_output_sink.as_str())
                };
                match set_app_stream_routed(stream_id, target_route, restore) {
                    Ok(()) => self.refresh_devices_and_apps(),
                    Err(e) => self.app_router_err = Some(e),
                }
                Task::none()
            }
            Message::ToggleLicenses => {
                self.show_licenses = !self.show_licenses;
                Task::none()
            }
            Message::CheckForUpdates => {
                if self.update_checking {
                    return Task::none();
                }
                self.update_checking = true;
                self.update_manual_check = true;
                self.update_status_note = None;
                Task::perform(run_blocking(fetch_latest_release), |opt| {
                    Message::UpdateCheckFinished(
                        opt.unwrap_or_else(|| Err("worker closed".to_string())),
                    )
                })
            }
            Message::UpdateCheckFinished(res) => {
                self.update_checking = false;
                let was_manual = self.update_manual_check;
                self.update_manual_check = false;
                match res {
                    Ok(info) => {
                        self.settings.last_update_check_secs = info.checked_at_secs;
                        self.settings.cached_latest_version = info.latest_version.clone();
                        self.settings.cached_release_url = info.release_url.clone();
                        self.settings.cached_asset_url =
                            info.asset_download_url.clone().unwrap_or_default();
                        self.settings.cached_checksums_url =
                            info.checksums_url.clone().unwrap_or_default();
                        self.settings.save_default();
                        if let Ok(mut st) = self.shared.state.lock() {
                            st.update_info = Some(info.clone());
                        }
                        if info.update_available {
                            self.update_status_note = None;
                            let dismissed = !self.settings.dismissed_update_version.is_empty()
                                && !is_newer_version(
                                    &self.settings.dismissed_update_version,
                                    &info.latest_version,
                                );
                            if !dismissed && !was_manual {
                                notify_desktop_update(&info.latest_version, self.lang == UiLang::Ar);
                            }
                        } else if was_manual {
                            self.update_status_note =
                                Some(strings(self.lang).update_up_to_date.to_string());
                        }
                        self.update_info = Some(info);
                    }
                    Err(_) => {
                        if was_manual {
                            self.update_status_note =
                                Some(strings(self.lang).update_offline.to_string());
                        }
                    }
                }
                Task::none()
            }
            Message::AcceptAndInstallUpdate => {
                if self.update_installing {
                    return Task::none();
                }
                let Some(info) = self.update_info.clone() else {
                    return Task::none();
                };
                if info.asset_download_url.is_none() {
                    open_release_url(&info.release_url);
                    return Task::none();
                }
                self.update_installing = true;
                self.update_status_note =
                    Some(strings(self.lang).update_installing.to_string());
                Task::perform(
                    run_blocking(move || download_and_apply_update(&info)),
                    |opt| {
                        Message::UpdateInstallFinished(
                            opt.unwrap_or_else(|| Err("update worker closed".to_string())),
                        )
                    },
                )
            }
            Message::UpdateInstallFinished(res) => {
                self.update_installing = false;
                let t = strings(self.lang);
                match res {
                    Ok(UpdateInstallOutcome::Relaunching(_)) => {
                        self.update_status_note = Some(t.update_relaunching.to_string());
                        self.stop_recording_if_active();
                        if let Ok(mut b) = self.shared.backend.lock() {
                            b.stop();
                        }
                        self.persist_settings();
                        std::process::exit(0);
                    }
                    Ok(UpdateInstallOutcome::DownloadedTo(path)) => {
                        self.update_status_note =
                            Some(format!("{} {}", t.update_saved_prefix, path.display()));
                        if let Some(parent) = path.parent() {
                            open_folder_in_os(parent);
                        }
                    }
                    Err(err) => {
                        self.update_status_note = Some(err);
                    }
                }
                Task::none()
            }
            Message::OpenUpdateUrl => {
                if let Some(ref info) = self.update_info {
                    open_release_url(&info.release_url);
                }
                Task::none()
            }
            Message::DismissUpdate => {
                if let Some(ref info) = self.update_info {
                    self.settings.dismissed_update_version = info.latest_version.clone();
                    self.settings.save_default();
                    if let Ok(mut st) = self.shared.state.lock() {
                        st.dismissed_update_version = info.latest_version.clone();
                    }
                }
                Task::none()
            }
            Message::CloseRequested(wid) => {
                self.stop_recording_if_active();
                if let Ok(mut b) = self.shared.backend.lock() {
                    b.stop();
                }
                self.persist_settings();
                window::close(wid)
            }
        }
    }

    fn subscription(&self) -> Subscription<Message> {
        let tick = iced::time::every(Duration::from_millis(80)).map(|_| Message::Tick);
        let events = iced::event::listen_with(|event, _status, wid| match event {
            iced::Event::Window(window::Event::CloseRequested) => {
                Some(Message::CloseRequested(wid))
            }
            iced::Event::Window(window::Event::FileDropped(path)) => {
                Some(Message::FilesDropped(vec![path]))
            }
            iced::Event::Keyboard(keyboard::Event::KeyPressed {
                key, modifiers, ..
            }) => {
                if modifiers.control() && key == keyboard::Key::Named(keyboard::key::Named::Space) {
                    return Some(Message::ToggleCapture);
                }
                if let keyboard::Key::Character(ref ch) = key {
                    let c = ch.to_ascii_lowercase();
                    if modifiers.control() && modifiers.shift() && c == "m" {
                        return Some(Message::ToggleMiniMode);
                    }
                    if modifiers.alt() && modifiers.shift() && c == "m" {
                        return Some(Message::CyclePresetShortcut);
                    }
                    if modifiers.control() && c == "b" {
                        return Some(Message::ToggleBypass);
                    }
                    if modifiers.control() && c == "r" {
                        return Some(Message::ToggleRecording);
                    }
                    if modifiers.control() && c == "1" {
                        return Some(Message::SwitchTab(TabId::Live));
                    }
                    if modifiers.control() && c == "2" {
                        return Some(Message::SwitchTab(TabId::Engines));
                    }
                    if modifiers.control() && c == "3" {
                        return Some(Message::SwitchTab(TabId::Preclean));
                    }
                    if modifiers.control() && c == "4" {
                        return Some(Message::SwitchTab(TabId::Routing));
                    }
                }
                None
            }
            _ => None,
        });
        Subscription::batch([tick, events])
    }

    fn view(&self) -> Element<'_, Message> {
        let t = strings(self.lang);
        if self.mini_mode {
            return self.view_mini_mode(t);
        }

        let state_label = if !self.running {
            if self.lang == UiLang::Ar {
                "متوقف"
            } else {
                "Idle"
            }
        } else if self.lang == UiLang::Ar {
            self.active_state.label_ar()
        } else {
            self.active_state.label_en()
        };
        let state_color = if !self.running {
            TEXT_SECONDARY
        } else if self.bypass {
            ACCENT_AMBER
        } else {
            OK_EMERALD
        };

        let header = container(
            dir_row(
                self.lang,
                vec![
                    txt_bold(t.app_title)
                        .size(16)
                        .color(TEXT_PRIMARY)
                        .into(),
                    container(txt(state_label).size(12).color(state_color))
                        .padding([4, 10])
                        .style(badge_style(state_color))
                        .into(),
                    Space::with_width(Length::Fill).into(),
                    button(txt(t.mini_off).size(12))
                        .padding([6, 12])
                        .style(seg_btn_style(false))
                        .on_press(Message::ToggleMiniMode)
                        .into(),
                    button(txt_bold(t.lang_switch).size(12))
                        .padding([6, 12])
                        .style(seg_btn_style(false))
                        .on_press(Message::ToggleLang)
                        .into(),
                ],
                8,
            ),
        )
        .padding([10, 14])
        .width(Length::Fill)
        .style(card_style);

        let tabs = dir_row(
            self.lang,
            vec![
                button(
                    container(txt_bold(t.tab_live).size(13))
                        .width(Length::Fill)
                        .align_x(Horizontal::Center),
                )
                .padding([8, 10])
                .width(Length::Fill)
                .style(tab_btn_style(self.tab == TabId::Live))
                .on_press(Message::SwitchTab(TabId::Live))
                .into(),
                button(
                    container(txt_bold(t.tab_engines).size(13))
                        .width(Length::Fill)
                        .align_x(Horizontal::Center),
                )
                .padding([8, 10])
                .width(Length::Fill)
                .style(tab_btn_style(self.tab == TabId::Engines))
                .on_press(Message::SwitchTab(TabId::Engines))
                .into(),
                button(
                    container(txt_bold(t.tab_preclean).size(13))
                        .width(Length::Fill)
                        .align_x(Horizontal::Center),
                )
                .padding([8, 10])
                .width(Length::Fill)
                .style(tab_btn_style(self.tab == TabId::Preclean))
                .on_press(Message::SwitchTab(TabId::Preclean))
                .into(),
                button(
                    container(txt_bold(t.tab_routing).size(13))
                        .width(Length::Fill)
                        .align_x(Horizontal::Center),
                )
                .padding([8, 10])
                .width(Length::Fill)
                .style(tab_btn_style(self.tab == TabId::Routing))
                .on_press(Message::SwitchTab(TabId::Routing))
                .into(),
            ],
            8,
        );

        let body: Element<'_, Message> = match self.tab {
            TabId::Live => self.view_live_tab(t),
            TabId::Engines => self.view_engines_tab(t),
            TabId::Preclean => self.view_preclean_tab(t),
            TabId::Routing => self.view_routing_tab(t),
        };

        let mut root_col = column![header, tabs]
            .spacing(10)
            .padding(12)
            .width(Length::Fill)
            .height(Length::Fill);
        if let Some(ref info) = self.update_info {
            let dismissed = !self.settings.dismissed_update_version.is_empty()
                && !is_newer_version(&self.settings.dismissed_update_version, &info.latest_version);
            if info.update_available && !dismissed {
                let banner_msg = format!(
                    "{} v{}  ({}: v{})",
                    t.update_banner_prefix,
                    info.latest_version,
                    t.update_current_prefix,
                    info.current_version
                );
                let install_label = if self.update_installing {
                    t.update_installing
                } else {
                    t.update_install_btn
                };
                let mut install_btn = button(txt_bold(install_label).size(12))
                    .padding([5, 12])
                    .style(primary_btn_style(false));
                if !self.update_installing {
                    install_btn = install_btn.on_press(Message::AcceptAndInstallUpdate);
                }
                let mut banner_col = column![dir_row(
                    self.lang,
                    vec![
                        txt_bold(banner_msg).size(12).color(ACCENT_AMBER).into(),
                        Space::with_width(Length::Fill).into(),
                        install_btn.into(),
                        button(txt(t.update_release_page_btn).size(12))
                            .padding([5, 10])
                            .style(seg_btn_style(false))
                            .on_press(Message::OpenUpdateUrl)
                            .into(),
                        button(txt(t.update_dismiss_btn).size(12))
                            .padding([5, 10])
                            .style(seg_btn_style(false))
                            .on_press(Message::DismissUpdate)
                            .into(),
                    ],
                    8,
                )]
                .spacing(4);
                if let Some(ref note) = self.update_status_note {
                    banner_col = banner_col.push(
                        dir_heading(self.lang, txt(note).size(11).color(TEXT_SECONDARY)),
                    );
                }
                let banner = container(banner_col)
                    .padding([8, 12])
                    .width(Length::Fill)
                    .style(badge_style(ACCENT_AMBER));
                root_col = root_col.push(banner);
            }
        }
        if !self.error_msg.is_empty() {
            root_col = root_col.push(
                container(dir_heading(
                    self.lang,
                    txt(&self.error_msg).size(12).color(DANGER_CORAL),
                ))
                .padding([8, 12])
                .width(Length::Fill)
                .style(badge_style(DANGER_CORAL)),
            );
        }
        root_col = root_col.push(scrollable(body).width(Length::Fill).height(Length::Fill));

        let centered_console = container(root_col)
            .max_width(860.0)
            .width(Length::Fill)
            .height(Length::Fill);

        container(centered_console)
            .width(Length::Fill)
            .height(Length::Fill)
            .align_x(Horizontal::Center)
            .style(|_| container::Style {
                background: Some(BG_BASE.into()),
                ..Default::default()
            })
            .into()
    }

    fn view_mini_mode(&self, t: &'static i18n::GuiText) -> Element<'_, Message> {
        let start_label = if self.capture_busy {
            if self.running {
                t.stopping_btn
            } else {
                t.starting_btn
            }
        } else if self.running {
            t.stop_btn
        } else {
            t.start_btn
        };
        let bypass_label = if self.bypass { t.bypass_on } else { t.bypass_off };
        let db_str = if self.running && !self.bypass && self.music_reduction_db > 0.2 {
            format!("-{:.1} dB", self.music_reduction_db)
        } else {
            "0.0 dB".to_string()
        };

        let col = column![
            dir_row(
                self.lang,
                vec![
                    txt_bold("ClearSpeech").size(14).color(TEXT_PRIMARY).into(),
                    container(txt(db_str).size(12).color(ACCENT_AMBER))
                        .padding([3, 8])
                        .style(badge_style(ACCENT_AMBER))
                        .into(),
                    Space::with_width(Length::Fill).into(),
                    button(txt(t.mini_on).size(12))
                        .padding([5, 9])
                        .style(seg_btn_style(false))
                        .on_press(Message::ToggleMiniMode)
                        .into(),
                ],
                8,
            ),
            dir_row(
                self.lang,
                vec![
                    button(centered_text(txt_bold(start_label).size(13)))
                        .padding([10, 14])
                        .width(Length::Fill)
                        .style(primary_btn_style(self.running))
                        .on_press_maybe(if self.capture_busy {
                            None
                        } else {
                            Some(Message::ToggleCapture)
                        })
                        .into(),
                    button(txt_bold(bypass_label).size(12))
                        .padding([10, 12])
                        .style(seg_btn_style(self.bypass))
                        .on_press(Message::ToggleBypass)
                        .into(),
                ],
                8,
            ),
            dir_row(
                self.lang,
                vec![
                    button(centered_text(txt(t.preset_auto).size(11)))
                        .padding([5, 8])
                        .width(Length::Fill)
                        .style(seg_btn_style(self.active_preset == "auto"))
                        .on_press(Message::SelectPreset("auto"))
                        .into(),
                    button(centered_text(txt(t.preset_strong).size(11)))
                        .padding([5, 8])
                        .width(Length::Fill)
                        .style(seg_btn_style(self.active_preset == "strong"))
                        .on_press(Message::SelectPreset("strong"))
                        .into(),
                    button(centered_text(txt(t.preset_cinema).size(11)))
                        .padding([5, 8])
                        .width(Length::Fill)
                        .style(seg_btn_style(self.active_preset == "cinema_sfx"))
                        .on_press(Message::SelectPreset("cinema_sfx"))
                        .into(),
                ],
                6,
            ),
        ]
        .spacing(10)
        .padding(12);

        container(col)
            .width(Length::Fill)
            .height(Length::Fill)
            .style(|_| container::Style {
                background: Some(BG_BASE.into()),
                ..Default::default()
            })
            .into()
    }

    fn view_live_tab(&self, t: &'static i18n::GuiText) -> Element<'_, Message> {
        let start_label = if self.capture_busy {
            if self.running {
                t.stopping_btn
            } else {
                t.starting_btn
            }
        } else if self.running {
            t.stop_btn
        } else {
            t.start_btn
        };
        let bypass_label = if self.bypass { t.bypass_on } else { t.bypass_off };
        let rec_label = if self.recording {
            format!("{} ({:.1}s)", t.rec_stop, self.recording_secs)
        } else {
            t.rec_start.to_string()
        };

        let routing_strip = if self.running && !self.active_output_sink.is_empty() {
            Some(
                container(dir_heading(
                    self.lang,
                    txt(format!(
                        "{} {} ({} {})",
                        t.routing_active_prefix,
                        self.active_output_sink,
                        self.routed_app_count,
                        t.apps_routed_suffix
                    ))
                    .size(11)
                    .color(OK_EMERALD),
                ))
                .padding([5, 10])
                .width(Length::Fill)
                .style(badge_style(OK_EMERALD)),
            )
        } else {
            None
        };

        let actions = container(
            column![
                dir_row(
                    self.lang,
                    vec![
                        button(centered_text(txt_bold(start_label).size(14)))
                            .padding([11, 16])
                            .width(Length::FillPortion(2))
                            .style(primary_btn_style(self.running))
                            .on_press_maybe(if self.capture_busy {
                                None
                            } else {
                                Some(Message::ToggleCapture)
                            })
                            .into(),
                        button(centered_text(txt_bold(bypass_label).size(13)))
                            .padding([11, 14])
                            .width(Length::FillPortion(1))
                            .style(seg_btn_style(self.bypass))
                            .on_press(Message::ToggleBypass)
                            .into(),
                        button(centered_text(txt_bold(rec_label).size(13)))
                            .padding([11, 14])
                            .width(Length::FillPortion(1))
                            .style(seg_btn_style(self.recording))
                            .on_press(Message::ToggleRecording)
                            .into(),
                    ],
                    8,
                ),
            ]
            .push_maybe(routing_strip)
            .push_maybe(self.last_recording_path.as_ref().map(|p| {
                dir_row(
                    self.lang,
                    vec![
                        txt(format!("{} {p}", t.rec_saved_prefix))
                            .size(12)
                            .color(OK_EMERALD)
                            .into(),
                        button(txt(t.preclean_open_dir).size(11))
                            .padding([4, 8])
                            .style(seg_btn_style(false))
                            .on_press(Message::OpenFolder(PathBuf::from(p)))
                            .into(),
                    ],
                    8,
                )
            }))
            .spacing(8),
        )
        .padding(card_pad())
        .width(Length::Fill)
        .style(card_style);

        let music_val_str = if self.running && !self.bypass && self.music_reduction_db > 0.2 {
            format!("{:.0}% (-{:.1} dB)", self.music_pct, self.music_reduction_db)
        } else {
            format!("{:.0}%", self.music_pct)
        };

        let mut meta_items: Vec<Element<'_, Message>> = vec![
            txt(format!("{} {}", t.sfx_protected_prefix, self.sfx_protected_count))
                .size(12)
                .color(TEXT_SECONDARY)
                .into(),
            Space::with_width(Length::Fill).into(),
        ];
        if self.running && !self.bypass && self.sustained_sfx {
            meta_items.push(
                container(txt_bold(t.long_sfx_badge).size(11).color(SFX_GOLD))
                    .padding([3, 8])
                    .style(badge_style(SFX_GOLD))
                    .into(),
            );
        }
        meta_items.push(
            container(
                txt(content_profile_label(self.content_profile, self.lang))
                    .size(11)
                    .color(TEXT_PRIMARY),
            )
            .padding([3, 8])
            .style(raised_style)
            .into(),
        );

        let scope_card = container(
            column![
                dir_row(
                    self.lang,
                    vec![
                        txt_bold(t.scope_title)
                            .size(13)
                            .color(TEXT_PRIMARY)
                            .into(),
                        Space::with_width(Length::Fill).into(),
                        txt(t.scope_legend).size(11).color(TEXT_SECONDARY).into(),
                    ],
                    8,
                ),
                Canvas::new(DualEngineScope { snap: &self.scope })
                    .width(Length::Fill)
                    .height(Length::Fixed(108.0)),
                dir_row(
                    self.lang,
                    vec![
                        column![
                            dir_row(
                                self.lang,
                                vec![
                                    txt(t.meter_speech)
                                        .size(12)
                                        .color(TEXT_SECONDARY)
                                        .into(),
                                    Space::with_width(Length::Fill).into(),
                                    txt(format!("{:.0}%", self.speech_pct)).size(12).into(),
                                ],
                                4,
                            ),
                            progress_bar(0.0..=100.0, self.speech_pct)
                                .height(6)
                                .style(meter_bar_style(OK_EMERALD)),
                        ]
                        .spacing(4)
                        .width(Length::Fill)
                        .into(),
                        column![
                            dir_row(
                                self.lang,
                                vec![
                                    txt(t.meter_music)
                                        .size(12)
                                        .color(TEXT_SECONDARY)
                                        .into(),
                                    Space::with_width(Length::Fill).into(),
                                    txt(music_val_str).size(12).color(ACCENT_AMBER).into(),
                                ],
                                4,
                            ),
                            progress_bar(0.0..=100.0, self.music_pct)
                                .height(6)
                                .style(meter_bar_style(ACCENT_AMBER)),
                        ]
                        .spacing(4)
                        .width(Length::Fill)
                        .into(),
                        column![
                            dir_row(
                                self.lang,
                                vec![
                                    txt(t.meter_sfx)
                                        .size(12)
                                        .color(TEXT_SECONDARY)
                                        .into(),
                                    Space::with_width(Length::Fill).into(),
                                    txt(format!("{:.0}%", self.sfx_pct)).size(12).color(SFX_GOLD).into(),
                                ],
                                4,
                            ),
                            progress_bar(0.0..=100.0, self.sfx_pct)
                                .height(6)
                                .style(meter_bar_style(SFX_GOLD)),
                        ]
                        .spacing(4)
                        .width(Length::Fill)
                        .into(),
                    ],
                    12,
                ),
                dir_row(self.lang, meta_items, 8),
            ]
            .spacing(10),
        )
        .padding(card_pad())
        .width(Length::Fill)
        .style(card_style);

        let preset_desc = match self.active_preset.as_str() {
            "auto" => t.preset_desc_auto,
            "strong" => t.preset_desc_strong,
            "cinema_sfx" => t.preset_desc_cinema,
            "gentle" => t.preset_desc_gentle,
            _ => t.preset_desc_custom,
        };
        let presets_card = container(
            column![
                dir_heading(
                    self.lang,
                    txt_bold(t.presets_heading).size(13).color(TEXT_SECONDARY),
                ),
                dir_row(
                    self.lang,
                    vec![
                        button(centered_text(txt_bold(t.preset_auto).size(12)))
                            .padding([8, 10])
                            .width(Length::Fill)
                            .style(seg_btn_style(self.active_preset == "auto"))
                            .on_press(Message::SelectPreset("auto"))
                            .into(),
                        button(centered_text(txt_bold(t.preset_strong).size(12)))
                            .padding([8, 10])
                            .width(Length::Fill)
                            .style(seg_btn_style(self.active_preset == "strong"))
                            .on_press(Message::SelectPreset("strong"))
                            .into(),
                        button(centered_text(txt_bold(t.preset_cinema).size(12)))
                            .padding([8, 10])
                            .width(Length::Fill)
                            .style(seg_btn_style(self.active_preset == "cinema_sfx"))
                            .on_press(Message::SelectPreset("cinema_sfx"))
                            .into(),
                        button(centered_text(txt_bold(t.preset_gentle).size(12)))
                            .padding([8, 10])
                            .width(Length::Fill)
                            .style(seg_btn_style(self.active_preset == "gentle"))
                            .on_press(Message::SelectPreset("gentle"))
                            .into(),
                    ],
                    8,
                ),
                dir_heading(
                    self.lang,
                    txt(preset_desc).size(12).color(TEXT_SECONDARY),
                ),
                dir_row(
                    self.lang,
                    vec![
                        column![
                            dir_heading(
                                self.lang,
                                txt(t.strength_heading).size(12).color(TEXT_SECONDARY),
                            ),
                            dir_row(
                                self.lang,
                                vec![
                                    button(centered_text(txt(t.strength_gentle).size(12)))
                                        .padding([7, 8])
                                        .width(Length::Fill)
                                        .style(seg_btn_style(self.music_strength == MusicStrength::Gentle))
                                        .on_press(Message::SetMusicStrength(MusicStrength::Gentle))
                                        .into(),
                                    button(centered_text(txt(t.strength_balanced).size(12)))
                                        .padding([7, 8])
                                        .width(Length::Fill)
                                        .style(seg_btn_style(self.music_strength == MusicStrength::Balanced))
                                        .on_press(Message::SetMusicStrength(MusicStrength::Balanced))
                                        .into(),
                                    button(centered_text(txt(t.strength_ultra).size(12)))
                                        .padding([7, 8])
                                        .width(Length::Fill)
                                        .style(seg_btn_style(self.music_strength == MusicStrength::Ultra))
                                        .on_press(Message::SetMusicStrength(MusicStrength::Ultra))
                                        .into(),
                                ],
                                6,
                            ),
                        ]
                        .spacing(6)
                        .width(Length::Fill)
                        .into(),
                        column![
                            dir_heading(
                                self.lang,
                                txt(t.sfx_mode_heading).size(12).color(TEXT_SECONDARY),
                            ),
                            dir_row(
                                self.lang,
                                vec![
                                    button(centered_text(txt(t.sfx_off).size(12)))
                                        .padding([7, 8])
                                        .width(Length::Fill)
                                        .style(seg_btn_style(self.sfx_mode == SfxProtectionMode::Off))
                                        .on_press(Message::SetSfxMode(SfxProtectionMode::Off))
                                        .into(),
                                    button(centered_text(txt(t.sfx_standard).size(12)))
                                        .padding([7, 8])
                                        .width(Length::Fill)
                                        .style(seg_btn_style(self.sfx_mode == SfxProtectionMode::Standard))
                                        .on_press(Message::SetSfxMode(SfxProtectionMode::Standard))
                                        .into(),
                                    button(centered_text(txt(t.sfx_extended).size(12)))
                                        .padding([7, 8])
                                        .width(Length::Fill)
                                        .style(seg_btn_style(self.sfx_mode == SfxProtectionMode::Extended))
                                        .on_press(Message::SetSfxMode(SfxProtectionMode::Extended))
                                        .into(),
                                ],
                                6,
                            ),
                        ]
                        .spacing(6)
                        .width(Length::Fill)
                        .into(),
                    ],
                    12,
                ),
                dir_row(
                    self.lang,
                    vec![
                        button(centered_text(txt_bold(t.voice_clarity).size(12)))
                            .padding([8, 12])
                            .width(Length::Fill)
                            .style(seg_btn_style(self.voice_clarity))
                            .on_press(Message::ToggleVoiceClarity)
                            .into(),
                        button(centered_text(txt_bold(t.smart_scenes).size(12)))
                            .padding([8, 12])
                            .width(Length::Fill)
                            .style(seg_btn_style(self.smart_scenes))
                            .on_press(Message::ToggleSmartScenes)
                            .into(),
                    ],
                    8,
                ),
                dir_row(
                    self.lang,
                    vec![
                        column![
                            dir_row(
                                self.lang,
                                vec![
                                    txt(t.wet_mix)
                                        .size(12)
                                        .color(TEXT_SECONDARY)
                                        .into(),
                                    Space::with_width(Length::Fill).into(),
                                    txt(format!("{}%", (self.wet_mix * 100.0).round() as i32))
                                        .size(12)
                                        .color(ACCENT_AMBER)
                                        .into(),
                                ],
                                4,
                            ),
                            slider(0.0..=1.0, self.wet_mix, Message::SetWetMix)
                                .step(0.01_f32)
                                .style(studio_slider_style),
                        ]
                        .spacing(4)
                        .width(Length::Fill)
                        .into(),
                        column![
                            dir_row(
                                self.lang,
                                vec![
                                    txt(t.output_gain)
                                        .size(12)
                                        .color(TEXT_SECONDARY)
                                        .into(),
                                    Space::with_width(Length::Fill).into(),
                                    txt(format!("{:+.1} dB", self.output_gain_db))
                                        .size(12)
                                        .color(ACCENT_AMBER)
                                        .into(),
                                ],
                                4,
                            ),
                            slider(-6.0..=6.0, self.output_gain_db, Message::SetOutputGainDb)
                                .step(0.25_f32)
                                .style(studio_slider_style),
                        ]
                        .spacing(4)
                        .width(Length::Fill)
                        .into(),
                    ],
                    14,
                ),
            ]
            .spacing(10),
        )
        .padding(card_pad())
        .width(Length::Fill)
        .style(card_style);

        column![actions, scope_card, presets_card].spacing(10).into()
    }

    fn view_engines_tab(&self, t: &'static i18n::GuiText) -> Element<'_, Message> {
        let bench_label = if self.bench_running {
            t.bench_running
        } else {
            t.bench_btn
        };
        let top_bar = container(
            dir_row(
                self.lang,
                vec![
                    txt_bold(t.engines_heading).size(14).color(TEXT_PRIMARY).into(),
                    Space::with_width(Length::Fill).into(),
                    button(txt_bold(bench_label).size(12))
                        .padding([8, 12])
                        .style(primary_btn_style(false))
                        .on_press_maybe(if self.bench_running {
                            None
                        } else {
                            Some(Message::RunBenchmark)
                        })
                        .into(),
                ],
                8,
            ),
        )
        .padding(card_pad())
        .width(Length::Fill)
        .style(card_style);

        let mut list = column![top_bar].spacing(8);
        for m in ALL_PERMISSIVE_MODELS {
            let (name, badge, desc) = engine_meta(m, self.lang);
            let avail = self.model_avail.get(&m).copied().unwrap_or(false);
            let active = self.model == m;

            let status_badge = if active {
                container(txt_bold(t.active_badge).size(11).color(OK_EMERALD))
                    .padding([3, 8])
                    .style(badge_style(OK_EMERALD))
            } else if avail {
                container(txt(t.ready_badge).size(11).color(ACCENT_AMBER))
                    .padding([3, 8])
                    .style(badge_style(ACCENT_AMBER))
            } else {
                container(txt(t.missing_badge).size(11).color(TEXT_SECONDARY))
                    .padding([3, 8])
                    .style(raised_style)
            };

            let action_btn: Element<'_, Message> = if avail {
                button(txt_bold(if active { t.active_badge } else { t.use_engine_btn }).size(12))
                    .padding([7, 12])
                    .style(seg_btn_style(active))
                    .on_press(Message::SelectModel(m))
                    .into()
            } else {
                button(txt_bold(t.import_onnx_btn).size(12))
                    .padding([7, 12])
                    .style(seg_btn_style(false))
                    .on_press(Message::RequestImportModel(m))
                    .into()
            };

            let bench_elem: Option<Element<'_, Message>> =
                self.bench_results.get(&m).map(|br| {
                    let col = if br.realtime_safe {
                        OK_EMERALD
                    } else {
                        DANGER_CORAL
                    };
                    txt(format!(
                        "RTF: {:.3} • {:.2} ms/hop • {:.1} ms lag",
                        br.rtf, br.avg_hop_ms, br.latency_ms
                    ))
                    .size(11)
                    .color(col)
                    .into()
                });

            let mut card_col = column![
                dir_row(
                    self.lang,
                    vec![
                        txt_bold(name).size(13).color(TEXT_PRIMARY).into(),
                        status_badge.into(),
                        Space::with_width(Length::Fill).into(),
                        action_btn,
                    ],
                    8,
                ),
                dir_heading(self.lang, txt(badge).size(11).color(ACCENT_AMBER)),
                dir_heading(self.lang, txt(desc).size(12).color(TEXT_SECONDARY)),
            ]
            .spacing(4);
            if let Some(be) = bench_elem {
                card_col = card_col.push(be);
            }

            list = list.push(
                container(card_col)
                    .padding(card_pad())
                    .width(Length::Fill)
                    .style(card_style),
            );
        }
        list.into()
    }

    fn view_preclean_tab(&self, t: &'static i18n::GuiText) -> Element<'_, Message> {
        let drop_card = container(
            column![
                dir_heading(
                    self.lang,
                    txt_bold(t.preclean_title).size(14).color(TEXT_PRIMARY),
                ),
                dir_heading(
                    self.lang,
                    txt(t.preclean_drop_hint).size(12).color(TEXT_SECONDARY),
                ),
                dir_row(
                    self.lang,
                    vec![
                        button(txt_bold(t.preclean_pick_btn).size(13))
                            .padding([9, 14])
                            .style(primary_btn_style(false))
                            .on_press(Message::PickPrecleanFiles)
                            .into(),
                        button(txt(t.preclean_clear_btn).size(12))
                            .padding([9, 12])
                            .style(seg_btn_style(false))
                            .on_press(Message::ClearPrecleanQueue)
                            .into(),
                    ],
                    8,
                ),
            ]
            .spacing(10),
        )
        .padding(card_pad())
        .width(Length::Fill)
        .style(card_style);

        let mut col = column![drop_card].spacing(8);
        for job in &self.preclean_jobs {
            let fname = job
                .input_path
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("file")
                .to_string();
            let row_elem: Element<'_, Message> = match &job.status {
                PrecleanStatus::Queued => dir_row(
                    self.lang,
                    vec![
                        txt_bold(fname).size(13).into(),
                        Space::with_width(Length::Fill).into(),
                        txt("Queued…").size(12).color(TEXT_SECONDARY).into(),
                    ],
                    8,
                )
                .into(),
                PrecleanStatus::Processing => dir_row(
                    self.lang,
                    vec![
                        txt_bold(fname).size(13).into(),
                        Space::with_width(Length::Fill).into(),
                        txt(t.preclean_running).size(12).color(ACCENT_AMBER).into(),
                    ],
                    8,
                )
                .into(),
                PrecleanStatus::Done(rep) => dir_row(
                    self.lang,
                    vec![
                        column![
                            txt_bold(fname).size(13).color(TEXT_PRIMARY),
                            txt(format!(
                                "{} • -{:.1} dB • {} SFX",
                                t.preclean_done, rep.music_removed_db, rep.sfx_protected_count
                            ))
                            .size(12)
                            .color(OK_EMERALD),
                        ]
                        .spacing(2)
                        .into(),
                        Space::with_width(Length::Fill).into(),
                        button(txt(t.preclean_open_dir).size(12))
                            .padding([6, 10])
                            .style(seg_btn_style(false))
                            .on_press(Message::OpenFolder(rep.output_path.clone()))
                            .into(),
                    ],
                    8,
                )
                .into(),
                PrecleanStatus::Failed(err) => dir_row(
                    self.lang,
                    vec![
                        txt_bold(fname).size(13).into(),
                        Space::with_width(Length::Fill).into(),
                        txt(err).size(12).color(DANGER_CORAL).into(),
                    ],
                    8,
                )
                .into(),
            };
            col = col.push(
                container(row_elem)
                    .padding(card_pad())
                    .width(Length::Fill)
                    .style(card_style),
            );
        }
        col.into()
    }

    fn view_routing_tab(&self, t: &'static i18n::GuiText) -> Element<'_, Message> {
        let mut dev_choices = vec![DeviceChoice {
            id: String::new(),
            label: t.system_default.to_string(),
        }];
        for d in &self.devices {
            dev_choices.push(DeviceChoice {
                id: d.id.clone(),
                label: d.name.clone(),
            });
        }
        let sel_cap = dev_choices
            .iter()
            .find(|c| c.id == self.capture_dev)
            .cloned();
        let sel_out = dev_choices
            .iter()
            .find(|c| c.id == self.output_dev)
            .cloned();

        let mut dev_col = column![
            dir_row(
                self.lang,
                vec![
                    txt_bold(t.routing_devices_title).size(14).into(),
                    Space::with_width(Length::Fill).into(),
                    button(txt(t.refresh_btn).size(12))
                        .padding([6, 10])
                        .style(seg_btn_style(false))
                        .on_press(Message::RefreshDevicesAndApps)
                        .into(),
                ],
                8,
            ),
            dir_heading(self.lang, txt(t.output_dev_label).size(12).color(TEXT_SECONDARY)),
            pick_list(dev_choices.clone(), sel_out, Message::SelectOutputDevice)
                .width(Length::Fill),
        ]
        .spacing(8);
        if cfg!(target_os = "windows") {
            dev_col = dev_col
                .push(dir_heading(
                    self.lang,
                    txt(t.capture_dev_label).size(12).color(TEXT_SECONDARY),
                ))
                .push(pick_list(dev_choices, sel_cap, Message::SelectCaptureDevice).width(Length::Fill));
        }
        let dev_card = container(dev_col)
            .padding(card_pad())
            .width(Length::Fill)
            .style(card_style);

        // Per-App Audio Router
        let mut router_col = column![
            dir_heading(
                self.lang,
                txt_bold(t.per_app_title).size(14).color(TEXT_PRIMARY),
            ),
        ]
        .spacing(8);
        if !cfg!(target_os = "linux") {
            router_col = router_col.push(dir_heading(
                self.lang,
                txt(t.per_app_win_note).size(12).color(TEXT_SECONDARY),
            ));
        } else if let Some(ref err) = self.app_router_err {
            router_col = router_col.push(dir_heading(
                self.lang,
                txt(err).size(12).color(DANGER_CORAL),
            ));
        } else if self.app_streams.is_empty() {
            router_col = router_col.push(dir_heading(
                self.lang,
                txt(t.per_app_empty).size(12).color(TEXT_SECONDARY),
            ));
        } else {
            for s in &self.app_streams {
                let btn_label = if s.routed_to_clearspeech {
                    t.per_app_restore
                } else {
                    t.per_app_route
                };
                let subtitle = if s.media_name.is_empty() {
                    format!("Stream #{}", s.id)
                } else {
                    format!("{} (#{})", s.media_name, s.id)
                };
                router_col = router_col.push(
                    container(dir_row(
                        self.lang,
                        vec![
                            column![
                                txt_bold(&s.app_name).size(13).color(TEXT_PRIMARY),
                                txt(subtitle).size(11).color(TEXT_SECONDARY),
                            ]
                            .spacing(2)
                            .into(),
                            Space::with_width(Length::Fill).into(),
                            button(txt_bold(btn_label).size(12))
                                .padding([6, 12])
                                .style(seg_btn_style(s.routed_to_clearspeech))
                                .on_press(Message::ToggleAppRoute(
                                    s.id,
                                    !s.routed_to_clearspeech,
                                ))
                                .into(),
                        ],
                        8,
                    ))
                    .padding([8, 10])
                    .width(Length::Fill)
                    .style(raised_style),
                );
            }
        }
        let router_card = container(router_col)
            .padding(card_pad())
            .width(Length::Fill)
            .style(card_style);

        // Telemetry + Scene History
        let mut tele_col = column![
            dir_heading(
                self.lang,
                txt_bold(t.telemetry_title).size(14).color(TEXT_PRIMARY),
            ),
            dir_row(
                self.lang,
                vec![
                    stat_box("RTF", format!("{:.3}", self.last_rtf)),
                    stat_box("Hop", format!("{:.2} ms", self.last_infer_ms)),
                    stat_box("Latency", format!("{:.1} ms", self.latency_ms)),
                    stat_box("Underruns", self.underrun_count.to_string()),
                ],
                8,
            ),
            dir_row(
                self.lang,
                vec![
                    container(
                        txt(if self.peak_limiter_active {
                            "Peak Limiter: Active"
                        } else {
                            "Peak Limiter: Quiet"
                        })
                        .size(11),
                    )
                    .padding([4, 8])
                    .style(raised_style)
                    .into(),
                    container(
                        txt(if self.dual_mono_active {
                            "Channels: Dual-Mono Saver"
                        } else {
                            "Channels: Stereo"
                        })
                        .size(11),
                    )
                    .padding([4, 8])
                    .style(raised_style)
                    .into(),
                    container(
                        txt(if self.model_switching {
                            "Model: Switching…"
                        } else {
                            "Model: Ready"
                        })
                        .size(11),
                    )
                    .padding([4, 8])
                    .style(raised_style)
                    .into(),
                ],
                8,
            ),
        ]
        .spacing(8);

        if !self.history.is_empty() {
            tele_col = tele_col.push(txt(t.scene_history_title).size(12).color(TEXT_SECONDARY));
            for tr in self.history.iter().rev().take(6) {
                let (from_s, to_s) = if self.lang == UiLang::Ar {
                    (tr.from.label_ar(), tr.to.label_ar())
                } else {
                    (tr.from.label_en(), tr.to.label_en())
                };
                tele_col = tele_col.push(
                    txt(format!(
                        "• {from_s} -> {to_s} ({:.0}%)",
                        tr.wet_gain * 100.0
                    ))
                    .size(11)
                    .color(TEXT_SECONDARY),
                );
            }
        }
        let tele_card = container(tele_col)
            .padding(card_pad())
            .width(Length::Fill)
            .style(card_style);

        let shortcuts_card = container(
            column![
                dir_heading(
                    self.lang,
                    txt_bold(t.shortcuts_title).size(13).color(TEXT_PRIMARY),
                ),
                txt("Ctrl+Space: Start/Stop  •  Ctrl+B: Bypass  •  Alt+Shift+M: Cycle Presets  •  Ctrl+R: Record WAV  •  Ctrl+Shift+M: Mini Mode  •  Ctrl+1..4: Tabs")
                    .size(11)
                    .color(TEXT_SECONDARY),
            ]
            .spacing(6),
        )
        .padding(card_pad())
        .width(Length::Fill)
        .style(card_style);

        let mut lic_col = column![
            dir_row(
                self.lang,
                vec![
                    txt_bold(t.licenses_title).size(13).color(TEXT_PRIMARY).into(),
                    Space::with_width(Length::Fill).into(),
                    button(txt(t.licenses_toggle).size(12))
                        .padding([6, 10])
                        .style(seg_btn_style(self.show_licenses))
                        .on_press(Message::ToggleLicenses)
                        .into(),
                ],
                8,
            ),
        ]
        .spacing(8);
        if self.show_licenses {
            lic_col = lic_col.push(
                scrollable(txt(&self.licenses_text).size(11).color(TEXT_SECONDARY))
                    .height(Length::Fixed(180.0)),
            );
        }
        let lic_card = container(lic_col)
            .padding(card_pad())
            .width(Length::Fill)
            .style(card_style);

        let update_btn_label = if self.update_checking {
            t.update_checking
        } else {
            t.update_check_btn
        };
        let update_status_text = if self.update_checking {
            t.update_checking.to_string()
        } else if let Some(ref info) = self.update_info {
            if info.update_available {
                format!("{} v{}", t.update_banner_prefix, info.latest_version)
            } else {
                self.update_status_note
                    .clone()
                    .unwrap_or_else(|| t.update_up_to_date.to_string())
            }
        } else {
            self.update_status_note.clone().unwrap_or_default()
        };
        let update_card = container(
            dir_row(
                self.lang,
                vec![
                    txt_bold(format!("{} — v{}", t.version_heading, CURRENT_VERSION))
                        .size(13)
                        .color(TEXT_PRIMARY)
                        .into(),
                    Space::with_width(Length::Fill).into(),
                    txt(update_status_text)
                        .size(12)
                        .color(TEXT_SECONDARY)
                        .into(),
                    button(txt_bold(update_btn_label).size(12))
                        .padding([6, 12])
                        .style(seg_btn_style(false))
                        .on_press_maybe(if self.update_checking {
                            None
                        } else {
                            Some(Message::CheckForUpdates)
                        })
                        .into(),
                ],
                8,
            ),
        )
        .padding(card_pad())
        .width(Length::Fill)
        .style(card_style);

        column![dev_card, router_card, tele_card, update_card, shortcuts_card, lic_card]
            .spacing(10)
            .into()
    }
}

fn stat_box<'a>(label: &'a str, val: String) -> Element<'a, Message> {
    container(
        column![
            txt(label).size(11).color(TEXT_SECONDARY),
            txt_bold(val).size(13).color(TEXT_PRIMARY),
        ]
        .spacing(2)
        .align_x(Alignment::Center),
    )
    .padding([8, 10])
    .width(Length::Fill)
    .style(raised_style)
    .into()
}

fn open_folder_in_os(dir: &std::path::Path) {
    #[cfg(target_os = "linux")]
    {
        let _ = std::process::Command::new("xdg-open").arg(dir).spawn();
    }
    #[cfg(target_os = "windows")]
    {
        let _ = std::process::Command::new("explorer").arg(dir).spawn();
    }
}
