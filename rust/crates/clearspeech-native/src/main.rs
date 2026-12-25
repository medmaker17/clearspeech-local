//! ClearSpeech Local Native CLI & hardened desktop daemon.

mod app_router;
mod audio;
#[cfg(feature = "gui")]
mod gui;
mod http_server;
mod licenses;
mod recorder;
mod runtime;
mod settings;
mod state;
mod ui_html;
mod updater;
mod wav;
#[cfg(all(target_os = "windows", feature = "embed-windows-bundle"))]
mod windows_bundle;

use crate::audio::create_audio_backend;
use crate::http_server::{generate_session_token, start_http_server};
#[allow(unused_imports)]
use crate::licenses::load_license_notices;
use crate::runtime::{
    default_guard_for_model, parse_model_id, resolve_models_dir, run_builtin_self_test,
    run_preclean_2pass_wav, run_wav_file_with_config, EngineAudioConfig,
};
use crate::state::AppState;
use clearspeech_dsp::sfx_arbiter::SfxProtectionMode;
use clearspeech_dsp::{ModelId, MusicStrength};
use clearspeech_ort::OrtRuntime;
use std::path::PathBuf;
use std::process::{Command, ExitCode, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

struct CliArgs {
    licenses: bool,
    list_devices: bool,
    self_test: bool,
    scene_stats: bool,
    preclean: bool,
    model: ModelId,
    no_guard: bool,
    wet_mix: f32,
    music_strength: Option<MusicStrength>,
    sfx_mode: Option<SfxProtectionMode>,
    voice_clarity: bool,
    web_ui: bool,
    wav_in: Option<PathBuf>,
    wav_out: Option<PathBuf>,
    positional: Vec<String>,
}

fn parse_args() -> Result<CliArgs, String> {
    let mut out = CliArgs {
        licenses: false,
        list_devices: false,
        self_test: false,
        scene_stats: false,
        preclean: false,
        model: ModelId::DpdfNetHr,
        no_guard: false,
        wet_mix: 1.0,
        music_strength: None,
        sfx_mode: None,
        voice_clarity: false,
        web_ui: false,
        wav_in: None,
        wav_out: None,
        positional: Vec::new(),
    };

    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--licenses" => out.licenses = true,
            "--list-devices" => out.list_devices = true,
            "--self-test" => out.self_test = true,
            "--scene-stats" => out.scene_stats = true,
            "--preclean" => out.preclean = true,
            "--no-guard" => out.no_guard = true,
            "--model" => {
                let val = args
                    .next()
                    .ok_or_else(|| "--model requires a value".to_string())?;
                out.model = parse_model_id(&val)
                    .ok_or_else(|| format!("unknown or unsupported model '{val}'"))?;
            }
            "--wav-in" => {
                let val = args
                    .next()
                    .ok_or_else(|| "--wav-in requires a path".to_string())?;
                out.wav_in = Some(PathBuf::from(val));
            }
            "--wav-out" => {
                let val = args
                    .next()
                    .ok_or_else(|| "--wav-out requires a path".to_string())?;
                out.wav_out = Some(PathBuf::from(val));
            }
            "--wet-mix" => {
                let val = args
                    .next()
                    .ok_or_else(|| "--wet-mix requires a float in [0, 1]".to_string())?;
                let parsed = val
                    .parse::<f32>()
                    .map_err(|_| format!("invalid --wet-mix value '{val}'"))?;
                if !parsed.is_finite() || !(0.0_f32..=1.0_f32).contains(&parsed) {
                    return Err("--wet-mix must be finite in [0, 1]".to_string());
                }
                out.wet_mix = parsed;
            }
            "--music-strength" => {
                let val = args
                    .next()
                    .ok_or_else(|| "--music-strength requires off|gentle|balanced|ultra".to_string())?;
                out.music_strength = Some(match val.as_str() {
                    "off" => MusicStrength::Off,
                    "gentle" => MusicStrength::Gentle,
                    "balanced" => MusicStrength::Balanced,
                    "ultra" => MusicStrength::Ultra,
                    _ => return Err(format!("invalid --music-strength '{val}'")),
                });
            }
            "--sfx-mode" => {
                let val = args
                    .next()
                    .ok_or_else(|| "--sfx-mode requires off|standard|extended".to_string())?;
                out.sfx_mode = Some(match val.as_str() {
                    "off" => SfxProtectionMode::Off,
                    "standard" => SfxProtectionMode::Standard,
                    "extended" => SfxProtectionMode::Extended,
                    _ => return Err(format!("invalid --sfx-mode '{val}'")),
                });
            }
            "--voice-clarity" => out.voice_clarity = true,
            "--web-ui" => out.web_ui = true,
            "--help" | "-h" => {
                println!(
                    "ClearSpeech Local Native v{}\n\
                     Flags:\n  \
                       --licenses\n  \
                       --list-devices\n  \
                       --web-ui (start localhost web UI instead of native desktop window)\n  \
                       --self-test [--model <id>]\n  \
                       --model <dpdfnet_hr|dpdfnet8_hr|fastenhancer_s|fastenhancer_t|fastenhancer_m|gtcrn>\n  \
                       --wav-in <path> --wav-out <path> [--preclean] [--scene-stats] [--no-guard] [--wet-mix <0..1>]\n  \
                       [--music-strength <off|gentle|balanced|ultra>] [--sfx-mode <off|standard|extended>] [--voice-clarity]",
                    env!("CARGO_PKG_VERSION")
                );
                std::process::exit(0);
            }
            other if other.starts_with('-') => {
                return Err(format!("unknown flag: {other}"));
            }
            pos => out.positional.push(pos.to_string()),
        }
    }
    Ok(out)
}

fn open_browser(url: &str) {
    #[cfg(target_os = "windows")]
    let _ = Command::new("cmd")
        .args(["/c", "start", url])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn();

    #[cfg(not(target_os = "windows"))]
    let _ = Command::new("xdg-open")
        .arg(url)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn();
}

fn run() -> Result<(), String> {
    let cli = parse_args()?;
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(PathBuf::from));

    // 1. --licenses runs BEFORE ORT / audio init.
    if cli.licenses {
        #[cfg(all(target_os = "windows", feature = "embed-windows-bundle"))]
        {
            print!("{}", windows_bundle::embedded_license_notices());
            return Ok(());
        }
        #[cfg(not(all(target_os = "windows", feature = "embed-windows-bundle")))]
        {
            print!("{}", load_license_notices(exe_dir.as_deref()));
            return Ok(());
        }
    }

    // 2. --list-devices
    if cli.list_devices {
        let backend = create_audio_backend();
        let devs = backend.list_output_devices()?;
        for d in devs {
            println!("{}\t{}", d.id, d.name);
        }
        return Ok(());
    }

    let guard_enabled = if cli.no_guard {
        false
    } else {
        default_guard_for_model(cli.model)
    };

    // 3. Initialize ONNX Runtime and resolve permissive models.
    #[cfg(all(target_os = "windows", feature = "embed-windows-bundle"))]
    let (ort, models_dir, doc_dir) = {
        let bundle = windows_bundle::ensure_extracted()?;
        let ort_path = std::env::var_os("ORT_LIB_PATH")
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .filter(|p| p.is_file())
            .unwrap_or(bundle.ort_lib_path);
        let ort = OrtRuntime::new(&ort_path).map_err(|e| e.to_string())?;
        let models_dir = if std::env::var_os("CLEARSPEECH_MODELS_DIR").is_some_and(|s| !s.is_empty())
        {
            resolve_models_dir(exe_dir.as_deref())?
        } else {
            bundle.models_dir
        };
        (ort, models_dir, Some(bundle.doc_dir))
    };

    #[cfg(not(all(target_os = "windows", feature = "embed-windows-bundle")))]
    let (ort, models_dir, doc_dir) = {
        let ort = OrtRuntime::load_default(exe_dir.as_deref()).map_err(|e| e.to_string())?;
        let models_dir = resolve_models_dir(exe_dir.as_deref())?;
        (ort, models_dir, exe_dir)
    };

    let audio_cfg = EngineAudioConfig {
        music_strength: cli.music_strength.unwrap_or(if guard_enabled {
            MusicStrength::Balanced
        } else {
            MusicStrength::Off
        }),
        sfx_mode: cli.sfx_mode.unwrap_or(if guard_enabled {
            SfxProtectionMode::Standard
        } else {
            SfxProtectionMode::Off
        }),
        voice_clarity: cli.voice_clarity,
    };

    // 4. --wav-in / --wav-out
    if cli.wav_in.is_some() || cli.wav_out.is_some() {
        let (Some(win), Some(wout)) = (cli.wav_in, cli.wav_out) else {
            return Err("both --wav-in and --wav-out must be specified together".to_string());
        };
        if cli.preclean {
            run_preclean_2pass_wav(
                &ort,
                &models_dir,
                cli.model,
                guard_enabled,
                cli.wet_mix,
                audio_cfg,
                &win,
                &wout,
            )?;
            return Ok(());
        }
        return run_wav_file_with_config(
            &ort,
            &models_dir,
            cli.model,
            guard_enabled,
            cli.wet_mix,
            audio_cfg,
            &win,
            &wout,
            cli.scene_stats,
        );
    }

    // 5. --self-test
    if cli.self_test {
        if cli.positional.len() >= 2 {
            return run_wav_file_with_config(
                &ort,
                &models_dir,
                cli.model,
                guard_enabled,
                cli.wet_mix,
                audio_cfg,
                &PathBuf::from(&cli.positional[0]),
                &PathBuf::from(&cli.positional[1]),
                cli.scene_stats,
            );
        }
        return run_builtin_self_test(&ort, &models_dir, cli.model, guard_enabled);
    }

    // 6. Interactive Native Desktop GUI (default) or --web-ui HTTP daemon
    let mut initial_state = AppState::new(cli.model);
    initial_state.smart_scenes = guard_enabled;
    initial_state.clean_speech_guard = guard_enabled;
    initial_state.wet_mix = cli.wet_mix;
    initial_state.music_strength = audio_cfg.music_strength;
    initial_state.sfx_mode = audio_cfg.sfx_mode;
    initial_state.voice_clarity = audio_cfg.voice_clarity;
    let state = Arc::new(Mutex::new(initial_state));

    let backend = create_audio_backend();

    #[cfg(feature = "gui")]
    if !cli.web_ui {
        return gui::run_desktop_app(state, backend, Some(ort), models_dir, doc_dir);
    }

    let token = generate_session_token()?;
    let mut srv = start_http_server(
        token.clone(),
        state,
        backend,
        Some(ort),
        Some(models_dir),
        doc_dir,
    )?;

    // Never log the session token to stdout/stderr.
    println!("ClearSpeech Local Native listening on http://{}/", srv.addr);
    let url = format!("http://{}/?token={token}", srv.addr);
    open_browser(&url);

    #[cfg(unix)]
    let shutdown = {
        let flag = Arc::new(AtomicBool::new(false));
        for sig in [libc::SIGINT, libc::SIGTERM] {
            let f = Arc::clone(&flag);
            // SAFETY: Closure only performs an async-signal-safe `AtomicBool::store`.
            unsafe {
                signal_hook_registry::register(sig, move || {
                    f.store(true, Ordering::SeqCst);
                })
                .map_err(|e| format!("failed to register signal handler: {e}"))?;
            }
        }
        flag
    };

    #[cfg(unix)]
    while !shutdown.load(Ordering::SeqCst) {
        thread::sleep(Duration::from_millis(100));
    }

    #[cfg(target_os = "windows")]
    {
        static WIN_SHUTDOWN: AtomicBool = AtomicBool::new(false);
        extern "system" fn win_ctrl_handler(_ctrl_type: u32) -> i32 {
            WIN_SHUTDOWN.store(true, Ordering::SeqCst);
            1
        }
        extern "system" {
            fn SetConsoleCtrlHandler(
                handler: Option<extern "system" fn(u32) -> i32>,
                add: i32,
            ) -> i32;
        }
        // SAFETY: `win_ctrl_handler` only performs an atomic store and returns 1.
        unsafe {
            SetConsoleCtrlHandler(Some(win_ctrl_handler), 1);
        }
        while !WIN_SHUTDOWN.load(Ordering::SeqCst) {
            thread::sleep(Duration::from_millis(100));
        }
    }

    println!("\nShutting down ClearSpeech Local Native...");
    if let Ok(mut b) = srv.ctx.backend.lock() {
        b.stop();
    }
    srv.stop();
    Ok(())
}

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            eprintln!("Error: {err}");
            ExitCode::FAILURE
        }
    }
}
