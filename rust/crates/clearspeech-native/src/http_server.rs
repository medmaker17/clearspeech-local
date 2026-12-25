//! Hardened std-only HTTP/1.1 control server on `127.0.0.1:0`.

use crate::audio::{AudioBackend, AudioDevice};
use crate::licenses::load_license_notices;
use crate::runtime::{
    parse_model_id, resolve_models_dir, run_preclean_2pass_wav, EngineAudioConfig, NativeEngine,
};
use crate::state::AppState;
use crate::ui_html::render_control_page;
use clearspeech_dsp::sfx_arbiter::SfxProtectionMode;
use clearspeech_dsp::MusicStrength;
use clearspeech_ort::OrtRuntime;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::Duration;

const MAX_CONCURRENT_CONNS: usize = 8;
const MAX_HEADER_BYTES: usize = 8192;
const MAX_BODY_BYTES: usize = 4096;
const MAX_CLEAN_FILE_BODY_BYTES: usize = 128 * 1024 * 1024;
const IO_TIMEOUT: Duration = Duration::from_secs(5);
static TEMP_FILE_SEQ: AtomicUsize = AtomicUsize::new(0);

/// Generates a 256-bit CSPRNG session token (64 lowercase hex chars).
pub fn generate_session_token() -> Result<String, String> {
    let mut buf = [0_u8; 32];
    getrandom::fill(&mut buf).map_err(|e| format!("CSPRNG failed: {e}"))?;
    Ok(hex::encode(buf))
}

/// Constant-time string comparison (`diff |= a ^ b`).
pub fn constant_time_eq(a: &str, b: &str) -> bool {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    if ab.is_empty() || ab.len() != bb.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (&x, &y) in ab.iter().zip(bb.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// Dependencies injected into the HTTP control server.
pub struct ServerContext {
    pub expected_host: String,
    pub session_token: String,
    pub state: Arc<Mutex<AppState>>,
    pub backend: Mutex<Box<dyn AudioBackend>>,
    pub ort: Option<OrtRuntime>,
    pub models_dir: Option<PathBuf>,
    pub exe_dir: Option<PathBuf>,
}

struct ParsedRequest {
    method: String,
    target: String,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

enum ParseError {
    BadRequest(&'static str),
    HeadersTooLarge,
    PayloadTooLarge,
    NotImplemented(&'static str),
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n")
}

fn read_http_request(stream: &mut TcpStream) -> Result<ParsedRequest, ParseError> {
    let mut buf = Vec::with_capacity(1024);
    let mut tmp = [0_u8; 1024];
    let header_end;

    loop {
        if let Some(pos) = find_header_end(&buf) {
            header_end = pos;
            break;
        }
        if buf.len() >= MAX_HEADER_BYTES {
            return Err(ParseError::HeadersTooLarge);
        }
        let n = stream
            .read(&mut tmp)
            .map_err(|_| ParseError::BadRequest("read failed"))?;
        if n == 0 {
            return Err(ParseError::BadRequest("empty request"));
        }
        buf.extend_from_slice(&tmp[..n]);
        if buf.len() > MAX_HEADER_BYTES && find_header_end(&buf).is_none() {
            return Err(ParseError::HeadersTooLarge);
        }
    }

    if header_end > MAX_HEADER_BYTES {
        return Err(ParseError::HeadersTooLarge);
    }

    let head_str = std::str::from_utf8(&buf[..header_end])
        .map_err(|_| ParseError::BadRequest("invalid UTF-8 headers"))?;
    let mut lines = head_str.split("\r\n");
    let req_line = lines
        .next()
        .ok_or(ParseError::BadRequest("missing request line"))?;
    let mut parts = req_line.split_whitespace();
    let method = parts
        .next()
        .ok_or(ParseError::BadRequest("missing method"))?
        .to_string();
    let target = parts
        .next()
        .ok_or(ParseError::BadRequest("missing target"))?
        .to_string();
    let _version = parts
        .next()
        .ok_or(ParseError::BadRequest("missing HTTP version"))?;

    let mut headers = HashMap::new();
    for line in lines {
        if line.is_empty() {
            continue;
        }
        if let Some((k, v)) = line.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        } else {
            return Err(ParseError::BadRequest("malformed header"));
        }
    }

    if let Some(te) = headers.get("transfer-encoding") {
        if te.to_ascii_lowercase().contains("chunked") {
            return Err(ParseError::NotImplemented("chunked encoding not supported"));
        }
        return Err(ParseError::BadRequest("unsupported Transfer-Encoding"));
    }

    let content_len = match headers.get("content-length") {
        Some(raw) => raw
            .parse::<usize>()
            .map_err(|_| ParseError::BadRequest("invalid Content-Length"))?,
        None => 0,
    };
    let req_path = target.split_once('?').map_or(target.as_str(), |(p, _)| p);
    let max_body = if method == "POST" && req_path == "/api/clean-file" {
        let _ = stream.set_read_timeout(Some(Duration::from_secs(120)));
        let _ = stream.set_write_timeout(Some(Duration::from_secs(120)));
        MAX_CLEAN_FILE_BODY_BYTES
    } else {
        MAX_BODY_BYTES
    };
    if content_len > max_body {
        return Err(ParseError::PayloadTooLarge);
    }

    let body_start = header_end + 4;
    let mut body = buf[body_start..].to_vec();
    while body.len() < content_len {
        let to_read = (content_len - body.len()).min(tmp.len());
        let n = stream
            .read(&mut tmp[..to_read])
            .map_err(|_| ParseError::BadRequest("body read failed"))?;
        if n == 0 {
            return Err(ParseError::BadRequest("truncated body"));
        }
        body.extend_from_slice(&tmp[..n]);
    }
    body.truncate(content_len);

    Ok(ParsedRequest {
        method,
        target,
        headers,
        body,
    })
}

fn send_response(
    stream: &mut TcpStream,
    status: u16,
    reason: &str,
    content_type: &str,
    extra_headers: &[(&str, &str)],
    body: &[u8],
) {
    let mut head = format!(
        "HTTP/1.1 {status} {reason}\r\n\
         Content-Type: {content_type}\r\n\
         Content-Length: {}\r\n\
         Connection: close\r\n\
         Cache-Control: no-store\r\n\
         Referrer-Policy: no-referrer\r\n\
         X-Content-Type-Options: nosniff\r\n\
         X-Frame-Options: DENY\r\n",
        body.len()
    );
    for (k, v) in extra_headers {
        head.push_str(&format!("{k}: {v}\r\n"));
    }
    head.push_str("\r\n");
    let _ = stream.write_all(head.as_bytes());
    let _ = stream.write_all(body);
    let _ = stream.flush();
    let _ = stream.shutdown(std::net::Shutdown::Write);
    // Drain unread request bytes (e.g. rejected >4 KiB body) so closing does not emit TCP RST.
    let _ = stream.set_read_timeout(Some(Duration::from_millis(50)));
    let mut drain = [0_u8; 1024];
    for _ in 0..64 {
        match stream.read(&mut drain) {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
    }
}

fn send_text(stream: &mut TcpStream, status: u16, reason: &str, msg: &str) {
    send_response(
        stream,
        status,
        reason,
        "text/plain; charset=utf-8",
        &[],
        msg.as_bytes(),
    );
}

fn send_json(stream: &mut TcpStream, status: u16, reason: &str, val: &Value) {
    let body = val.to_string();
    send_response(
        stream,
        status,
        reason,
        "application/json",
        &[],
        body.as_bytes(),
    );
}

fn is_allowed_host(headers: &HashMap<String, String>, expected_host: &str) -> bool {
    headers
        .get("host")
        .is_some_and(|h| h.eq_ignore_ascii_case(expected_host))
}

fn is_allowed_origin(
    headers: &HashMap<String, String>,
    expected_host: &str,
    required: bool,
) -> bool {
    if headers
        .get("sec-fetch-site")
        .is_some_and(|v| v.eq_ignore_ascii_case("cross-site"))
    {
        return false;
    }

    let expected_origin = format!("http://{expected_host}");
    match headers.get("origin") {
        Some(origin) if !origin.is_empty() => {
            if !origin.eq_ignore_ascii_case(&expected_origin) {
                return false;
            }
        }
        _ => {
            if required {
                return false;
            }
        }
    }

    if let Some(referer) = headers.get("referer") {
        if !referer.is_empty() {
            let ref_lower = referer.to_ascii_lowercase();
            let exp_lower = expected_origin.to_ascii_lowercase();
            let slash_prefix = format!("{exp_lower}/");
            let query_prefix = format!("{exp_lower}/?");
            if ref_lower != exp_lower
                && !ref_lower.starts_with(&slash_prefix)
                && !ref_lower.starts_with(&query_prefix)
            {
                return false;
            }
        }
    }

    true
}

fn extract_query_param<'a>(target: &'a str, key: &str) -> Option<&'a str> {
    let (_, query) = target.split_once('?')?;
    for pair in query.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            if k == key {
                return Some(v);
            }
        }
    }
    None
}

fn handle_request(ctx: &ServerContext, req: &ParsedRequest, stream: &mut TcpStream) {
    let path = req
        .target
        .split_once('?')
        .map_or(req.target.as_str(), |(p, _)| p);

    match path {
        "/" => {
            if !is_allowed_host(&req.headers, &ctx.expected_host)
                || !is_allowed_origin(&req.headers, &ctx.expected_host, false)
            {
                send_text(stream, 403, "Forbidden", "Forbidden");
                return;
            }
            if req.method != "GET" {
                send_response(
                    stream,
                    405,
                    "Method Not Allowed",
                    "text/plain; charset=utf-8",
                    &[("Allow", "GET")],
                    b"Method Not Allowed",
                );
                return;
            }
            let tok = extract_query_param(&req.target, "token").unwrap_or("");
            if !constant_time_eq(tok, &ctx.session_token) {
                send_text(
                    stream,
                    401,
                    "Unauthorized",
                    "Unauthorized: missing or invalid session token",
                );
                return;
            }
            let html = render_control_page(&ctx.session_token);
            send_response(
                stream,
                200,
                "OK",
                "text/html; charset=utf-8",
                &[(
                    "Content-Security-Policy",
                    "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'",
                )],
                html.as_bytes(),
            );
        }
        "/api/state" | "/api/devices" | "/api/licenses" => {
            if !is_allowed_host(&req.headers, &ctx.expected_host)
                || !is_allowed_origin(&req.headers, &ctx.expected_host, false)
            {
                send_text(stream, 403, "Forbidden", "Forbidden");
                return;
            }
            if req.method != "GET" {
                send_response(
                    stream,
                    405,
                    "Method Not Allowed",
                    "text/plain; charset=utf-8",
                    &[("Allow", "GET")],
                    b"Method Not Allowed",
                );
                return;
            }
            let tok = req
                .headers
                .get("x-clearspeech-token")
                .map_or("", String::as_str);
            if !constant_time_eq(tok, &ctx.session_token) {
                send_text(stream, 401, "Unauthorized", "Unauthorized");
                return;
            }

            if path == "/api/state" {
                let val = match ctx.state.lock() {
                    Ok(mut st) => {
                        if let Ok(b) = ctx.backend.lock() {
                            if st.running && !b.is_running() {
                                st.running = false;
                            }
                        }
                        st.to_json()
                    }
                    Err(_) => {
                        send_text(stream, 500, "Internal Server Error", "State lock poisoned");
                        return;
                    }
                };
                send_json(stream, 200, "OK", &val);
            } else if path == "/api/devices" {
                let devs: Vec<AudioDevice> = ctx
                    .backend
                    .lock()
                    .ok()
                    .and_then(|b| b.list_output_devices().ok())
                    .unwrap_or_default();
                let arr = Value::Array(devs.iter().map(AudioDevice::to_json).collect());
                send_json(stream, 200, "OK", &arr);
            } else {
                let notices = load_license_notices(ctx.exe_dir.as_deref());
                send_response(
                    stream,
                    200,
                    "OK",
                    "text/plain; charset=utf-8",
                    &[],
                    notices.as_bytes(),
                );
            }
        }
        "/api/update-check" | "/api/update-dismiss" => {
            if req.method != "POST" {
                send_response(
                    stream,
                    405,
                    "Method Not Allowed",
                    "text/plain; charset=utf-8",
                    &[("Allow", "POST")],
                    b"Method Not Allowed",
                );
                return;
            }
            if !is_allowed_host(&req.headers, &ctx.expected_host)
                || !is_allowed_origin(&req.headers, &ctx.expected_host, true)
            {
                send_text(stream, 403, "Forbidden", "Forbidden");
                return;
            }
            let tok = req
                .headers
                .get("x-clearspeech-token")
                .map_or("", String::as_str);
            if !constant_time_eq(tok, &ctx.session_token) {
                send_text(stream, 401, "Unauthorized", "Unauthorized");
                return;
            }
            if path == "/api/update-check" {
                match crate::updater::fetch_latest_release() {
                    Ok(info) => {
                        let mut s = crate::settings::UserSettings::load_default();
                        s.last_update_check_secs = info.checked_at_secs;
                        s.cached_latest_version = info.latest_version.clone();
                        s.cached_release_url = info.release_url.clone();
                        s.cached_asset_url = info.asset_download_url.clone().unwrap_or_default();
                        s.cached_checksums_url = info.checksums_url.clone().unwrap_or_default();
                        s.save_default();
                        let dismissed = info.update_available
                            && !s.dismissed_update_version.is_empty()
                            && !crate::updater::is_newer_version(
                                &s.dismissed_update_version,
                                &info.latest_version,
                            );
                        if let Ok(mut st) = ctx.state.lock() {
                            st.dismissed_update_version = s.dismissed_update_version.clone();
                            st.update_info = Some(info.clone());
                        }
                        send_json(
                            stream,
                            200,
                            "OK",
                            &json!({
                                "ok": true,
                                "update": {
                                    "currentVersion": info.current_version,
                                    "latestVersion": info.latest_version,
                                    "releaseUrl": info.release_url,
                                    "updateAvailable": info.update_available,
                                    "dismissed": dismissed,
                                }
                            }),
                        );
                    }
                    Err(_) => {
                        send_json(stream, 200, "OK", &json!({ "ok": false, "offline": true }));
                    }
                }
            } else {
                let latest = if let Ok(mut st) = ctx.state.lock() {
                    let ver = st
                        .update_info
                        .as_ref()
                        .map(|u| u.latest_version.clone())
                        .unwrap_or_default();
                    if !ver.is_empty() {
                        st.dismissed_update_version = ver.clone();
                    }
                    ver
                } else {
                    String::new()
                };
                if !latest.is_empty() {
                    let mut s = crate::settings::UserSettings::load_default();
                    s.dismissed_update_version = latest;
                    s.save_default();
                }
                send_json(stream, 200, "OK", &json!({ "ok": true }));
            }
        }
        "/api/start" | "/api/stop" | "/api/control" => {
            if req.method != "POST" {
                send_response(
                    stream,
                    405,
                    "Method Not Allowed",
                    "text/plain; charset=utf-8",
                    &[("Allow", "POST")],
                    b"Method Not Allowed",
                );
                return;
            }
            if !is_allowed_host(&req.headers, &ctx.expected_host)
                || !is_allowed_origin(&req.headers, &ctx.expected_host, true)
            {
                send_text(stream, 403, "Forbidden", "Forbidden");
                return;
            }
            let tok = req
                .headers
                .get("x-clearspeech-token")
                .map_or("", String::as_str);
            if !constant_time_eq(tok, &ctx.session_token) {
                send_text(stream, 401, "Unauthorized", "Unauthorized");
                return;
            }

            if path == "/api/stop" {
                if let Ok(mut b) = ctx.backend.lock() {
                    b.stop();
                }
                if let Ok(mut st) = ctx.state.lock() {
                    st.running = false;
                }
                send_json(stream, 200, "OK", &json!({ "ok": true }));
                return;
            }

            let body_json: Value = match serde_json::from_slice(&req.body) {
                Ok(v) => v,
                Err(_) => {
                    send_text(stream, 400, "Bad Request", "Malformed JSON");
                    return;
                }
            };
            let Some(obj) = body_json.as_object() else {
                send_text(stream, 400, "Bad Request", "JSON body must be an object");
                return;
            };

            if path == "/api/start" {
                let capture_dev = match obj.get("captureDev") {
                    None | Some(Value::Null) => String::new(),
                    Some(Value::String(s)) => s.clone(),
                    _ => {
                        send_text(stream, 400, "Bad Request", "captureDev must be a string");
                        return;
                    }
                };
                let output_dev = match obj.get("outputDev") {
                    None | Some(Value::Null) => String::new(),
                    Some(Value::String(s)) => s.clone(),
                    _ => {
                        send_text(stream, 400, "Bad Request", "outputDev must be a string");
                        return;
                    }
                };

                let mut b = match ctx.backend.lock() {
                    Ok(guard) => guard,
                    Err(_) => {
                        send_text(
                            stream,
                            500,
                            "Internal Server Error",
                            "Backend lock poisoned",
                        );
                        return;
                    }
                };

                if !capture_dev.is_empty() || !output_dev.is_empty() {
                    let devs = b.list_output_devices().unwrap_or_default();
                    if !capture_dev.is_empty() && !devs.iter().any(|d| d.id == capture_dev) {
                        send_text(stream, 400, "Bad Request", "Unknown captureDev");
                        return;
                    }
                    if !output_dev.is_empty() && !devs.iter().any(|d| d.id == output_dev) {
                        send_text(stream, 400, "Bad Request", "Unknown outputDev");
                        return;
                    }
                }

                let (model, guard, music_strength, sfx_mode, voice_clarity) = match ctx.state.lock()
                {
                    Ok(mut st) => {
                        st.error.clear();
                        (
                            st.model,
                            st.smart_scenes && st.clean_speech_guard,
                            st.music_strength,
                            st.sfx_mode,
                            st.voice_clarity,
                        )
                    }
                    Err(_) => {
                        send_text(stream, 500, "Internal Server Error", "State lock poisoned");
                        return;
                    }
                };

                let Some(ort) = ctx.ort.clone() else {
                    if let Ok(mut st) = ctx.state.lock() {
                        st.running = false;
                        st.error = "ONNX Runtime unavailable".to_string();
                    }
                    send_json(stream, 200, "OK", &json!({ "ok": false }));
                    return;
                };
                let models_dir = match ctx.models_dir.clone() {
                    Some(d) => d,
                    None => match resolve_models_dir(ctx.exe_dir.as_deref()) {
                        Ok(d) => d,
                        Err(e) => {
                            if let Ok(mut st) = ctx.state.lock() {
                                st.running = false;
                                st.error = e;
                            }
                            send_json(stream, 200, "OK", &json!({ "ok": false }));
                            return;
                        }
                    },
                };

                match NativeEngine::new(ort, models_dir, model, guard) {
                    Ok(mut eng) => {
                        eng.set_music_strength(music_strength);
                        eng.set_sfx_mode(sfx_mode);
                        eng.set_voice_clarity(voice_clarity);
                        let cap_arg = if capture_dev.is_empty() {
                            None
                        } else {
                            Some(capture_dev.as_str())
                        };
                        let dev_arg = if output_dev.is_empty() {
                            None
                        } else {
                            Some(output_dev.as_str())
                        };
                        match b.start(cap_arg, dev_arg, Arc::clone(&ctx.state), eng) {
                            Ok(()) => {
                                if let Ok(mut st) = ctx.state.lock() {
                                    st.running = true;
                                }
                                send_json(stream, 200, "OK", &json!({ "ok": true }));
                            }
                            Err(e) => {
                                if let Ok(mut st) = ctx.state.lock() {
                                    st.running = false;
                                    st.error = e;
                                }
                                send_json(stream, 200, "OK", &json!({ "ok": false }));
                            }
                        }
                    }
                    Err(e) => {
                        if let Ok(mut st) = ctx.state.lock() {
                            st.running = false;
                            st.error = e;
                        }
                        send_json(stream, 200, "OK", &json!({ "ok": false }));
                    }
                }
            } else {
                // /api/control
                let new_model = match obj.get("model") {
                    None => None,
                    Some(Value::String(s)) => match parse_model_id(s) {
                        Some(m) => Some(m),
                        None => {
                            send_text(stream, 400, "Bad Request", "Invalid model");
                            return;
                        }
                    },
                    _ => {
                        send_text(stream, 400, "Bad Request", "model must be a string");
                        return;
                    }
                };

                let new_bypass = match obj.get("bypass") {
                    None => None,
                    Some(Value::Bool(b)) => Some(*b),
                    _ => {
                        send_text(stream, 400, "Bad Request", "bypass must be boolean");
                        return;
                    }
                };

                let new_guard = match obj
                    .get("smartScenes")
                    .or_else(|| obj.get("cleanSpeechGuard"))
                {
                    None => None,
                    Some(Value::Bool(b)) => Some(*b),
                    _ => {
                        send_text(
                            stream,
                            400,
                            "Bad Request",
                            "smartScenes/cleanSpeechGuard must be boolean",
                        );
                        return;
                    }
                };

                let new_wet = match obj.get("wetMix") {
                    None => None,
                    Some(val) => {
                        let Some(f) = val.as_f64() else {
                            send_text(stream, 400, "Bad Request", "wetMix must be finite number");
                            return;
                        };
                        let f32_val = f as f32;
                        if !f.is_finite()
                            || !f32_val.is_finite()
                            || !(0.0_f32..=1.0_f32).contains(&f32_val)
                        {
                            send_text(
                                stream,
                                400,
                                "Bad Request",
                                "wetMix must be finite in [0, 1]",
                            );
                            return;
                        }
                        Some(f32_val)
                    }
                };

                let new_music_strength = match obj.get("musicStrength") {
                    None => None,
                    Some(Value::String(s)) => match s.as_str() {
                        "off" => Some(MusicStrength::Off),
                        "gentle" => Some(MusicStrength::Gentle),
                        "balanced" => Some(MusicStrength::Balanced),
                        "ultra" => Some(MusicStrength::Ultra),
                        _ => {
                            send_text(stream, 400, "Bad Request", "Invalid musicStrength");
                            return;
                        }
                    },
                    _ => {
                        send_text(stream, 400, "Bad Request", "musicStrength must be a string");
                        return;
                    }
                };

                let new_sfx_mode = match obj.get("sfxMode") {
                    None => None,
                    Some(Value::String(s)) => match s.as_str() {
                        "off" => Some(SfxProtectionMode::Off),
                        "standard" => Some(SfxProtectionMode::Standard),
                        "extended" => Some(SfxProtectionMode::Extended),
                        _ => {
                            send_text(stream, 400, "Bad Request", "Invalid sfxMode");
                            return;
                        }
                    },
                    _ => {
                        send_text(stream, 400, "Bad Request", "sfxMode must be a string");
                        return;
                    }
                };

                let new_voice_clarity = match obj.get("voiceClarity") {
                    None => None,
                    Some(Value::Bool(b)) => Some(*b),
                    _ => {
                        send_text(stream, 400, "Bad Request", "voiceClarity must be boolean");
                        return;
                    }
                };

                let new_preset = match obj.get("preset") {
                    None => None,
                    Some(Value::String(s)) => match s.as_str() {
                        "auto" | "cinema_sfx" | "strong" | "gentle" => Some(s.as_str()),
                        _ => {
                            send_text(stream, 400, "Bad Request", "Invalid preset");
                            return;
                        }
                    },
                    _ => {
                        send_text(stream, 400, "Bad Request", "preset must be a string");
                        return;
                    }
                };

                if let Ok(mut st) = ctx.state.lock() {
                    if let Some(p) = new_preset {
                        st.apply_preset(p);
                    }
                    if let Some(m) = new_model {
                        st.model = m;
                    }
                    if let Some(b) = new_bypass {
                        st.bypass = b;
                    }
                    if let Some(g) = new_guard {
                        st.smart_scenes = g;
                        st.clean_speech_guard = g;
                    }
                    if let Some(w) = new_wet {
                        st.wet_mix = w;
                    }
                    if let Some(ms) = new_music_strength {
                        st.music_strength = ms;
                    }
                    if let Some(sm) = new_sfx_mode {
                        st.sfx_mode = sm;
                    }
                    if let Some(vc) = new_voice_clarity {
                        st.voice_clarity = vc;
                    }
                }
                send_json(stream, 200, "OK", &json!({ "ok": true }));
            }
        }
        "/api/clean-file" => {
            if req.method != "POST" {
                if !is_allowed_host(&req.headers, &ctx.expected_host)
                    || !is_allowed_origin(&req.headers, &ctx.expected_host, false)
                {
                    send_text(stream, 403, "Forbidden", "Forbidden");
                    return;
                }
                send_response(
                    stream,
                    405,
                    "Method Not Allowed",
                    "text/plain; charset=utf-8",
                    &[("Allow", "POST")],
                    b"Method Not Allowed",
                );
                return;
            }
            if !is_allowed_host(&req.headers, &ctx.expected_host)
                || !is_allowed_origin(&req.headers, &ctx.expected_host, true)
            {
                send_text(stream, 403, "Forbidden", "Forbidden");
                return;
            }
            let tok = req
                .headers
                .get("x-clearspeech-token")
                .map(String::as_str)
                .unwrap_or("");
            if !constant_time_eq(tok, &ctx.session_token) {
                send_text(
                    stream,
                    401,
                    "Unauthorized",
                    "Unauthorized: missing or invalid session token",
                );
                return;
            }
            if req.body.is_empty() {
                send_text(stream, 400, "Bad Request", "Empty request body");
                return;
            }

            let Some(ort) = ctx.ort.clone() else {
                send_text(
                    stream,
                    500,
                    "Internal Server Error",
                    "ONNX Runtime not initialized",
                );
                return;
            };
            let models_dir = match ctx
                .models_dir
                .clone()
                .ok_or_else(|| "missing models_dir".to_string())
                .or_else(|_| resolve_models_dir(ctx.exe_dir.as_deref()))
            {
                Ok(d) => d,
                Err(e) => {
                    send_text(stream, 500, "Internal Server Error", &e);
                    return;
                }
            };

            let (model_id, guard_enabled, wet_mix, audio_cfg) = match ctx.state.lock() {
                Ok(st) => (
                    st.model,
                    st.smart_scenes,
                    st.wet_mix,
                    EngineAudioConfig {
                        music_strength: st.music_strength,
                        sfx_mode: st.sfx_mode,
                        voice_clarity: st.voice_clarity,
                    },
                ),
                Err(_) => {
                    send_text(stream, 500, "Internal Server Error", "State lock poisoned");
                    return;
                }
            };

            let raw_name = req
                .headers
                .get("x-clearspeech-filename")
                .map(String::as_str)
                .or_else(|| extract_query_param(&req.target, "filename"))
                .unwrap_or(if req.body.starts_with(b"RIFF") {
                    "input.wav"
                } else {
                    "input.bin"
                });
            let ext = raw_name
                .rsplit('.')
                .next()
                .unwrap_or("")
                .to_ascii_lowercase();

            let (content_type, is_video) = match ext.as_str() {
                "wav" => ("audio/wav", false),
                "mp4" => ("video/mp4", true),
                "mkv" => ("video/x-matroska", true),
                "webm" => ("video/webm", true),
                "mp3" => ("audio/mpeg", false),
                "m4a" => ("audio/mp4", false),
                _ => {
                    send_text(
                        stream,
                        400,
                        "Bad Request",
                        "Unsupported file extension; expected wav, mp4, mkv, webm, mp3, or m4a",
                    );
                    return;
                }
            };

            let seq = TEMP_FILE_SEQ.fetch_add(1, Ordering::Relaxed);
            let pid = std::process::id();
            let tmp_dir = std::env::temp_dir();
            let in_path = tmp_dir.join(format!("clearspeech_clean_in_{pid}_{seq}.{ext}"));
            let wav_in_path = tmp_dir.join(format!("clearspeech_clean_wavin_{pid}_{seq}.wav"));
            let wav_out_path = tmp_dir.join(format!("clearspeech_clean_wavout_{pid}_{seq}.wav"));
            let out_path = tmp_dir.join(format!("clearspeech_clean_out_{pid}_{seq}.{ext}"));

            let cleanup = || {
                let _ = fs::remove_file(&in_path);
                let _ = fs::remove_file(&wav_in_path);
                let _ = fs::remove_file(&wav_out_path);
                let _ = fs::remove_file(&out_path);
            };

            if let Err(e) = fs::write(&in_path, &req.body) {
                cleanup();
                send_text(
                    stream,
                    500,
                    "Internal Server Error",
                    &format!("Failed to write temp input: {e}"),
                );
                return;
            }

            let actual_wav_in = if ext == "wav" {
                &in_path
            } else {
                let ff_ok = Command::new("ffmpeg")
                    .arg("-version")
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status()
                    .map(|s| s.success())
                    .unwrap_or(false);
                if !ff_ok {
                    cleanup();
                    send_json(
                        stream,
                        501,
                        "Not Implemented",
                        &json!({ "error": "ffmpeg is required on PATH for non-WAV media" }),
                    );
                    return;
                }
                let status = Command::new("ffmpeg")
                    .args([
                        "-y",
                        "-i",
                        &in_path.to_string_lossy(),
                        "-vn",
                        "-acodec",
                        "pcm_f32le",
                        "-ar",
                        "48000",
                        "-ac",
                        "2",
                        &wav_in_path.to_string_lossy(),
                    ])
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status();
                if !status.map(|s| s.success()).unwrap_or(false) {
                    cleanup();
                    send_text(
                        stream,
                        400,
                        "Bad Request",
                        "ffmpeg failed to decode input audio",
                    );
                    return;
                }
                &wav_in_path
            };

            let report = match run_preclean_2pass_wav(
                &ort,
                &models_dir,
                model_id,
                guard_enabled,
                wet_mix,
                audio_cfg,
                actual_wav_in,
                &wav_out_path,
            ) {
                Ok(r) => r,
                Err(e) => {
                    cleanup();
                    send_text(stream, 400, "Bad Request", &e);
                    return;
                }
            };

            let out_bytes = if ext == "wav" {
                fs::read(&wav_out_path)
            } else {
                let mut cmd = Command::new("ffmpeg");
                cmd.arg("-y");
                if is_video {
                    cmd.args([
                        "-i",
                        &in_path.to_string_lossy(),
                        "-i",
                        &wav_out_path.to_string_lossy(),
                        "-c:v",
                        "copy",
                        "-map",
                        "0:v:0?",
                        "-map",
                        "1:a:0",
                        "-shortest",
                    ]);
                } else {
                    cmd.args(["-i", &wav_out_path.to_string_lossy()]);
                }
                cmd.arg(out_path.to_string_lossy().as_ref())
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null());
                if !cmd.status().map(|s| s.success()).unwrap_or(false) {
                    cleanup();
                    send_text(
                        stream,
                        500,
                        "Internal Server Error",
                        "ffmpeg failed to encode cleaned output",
                    );
                    return;
                }
                fs::read(&out_path)
            };

            cleanup();
            match out_bytes {
                Ok(bytes) => {
                    let report_str = report.to_string();
                    let disp = format!("attachment; filename=\"cleaned.{ext}\"");
                    send_response(
                        stream,
                        200,
                        "OK",
                        content_type,
                        &[
                            ("Content-Disposition", disp.as_str()),
                            ("X-ClearSpeech-Report", report_str.as_str()),
                        ],
                        &bytes,
                    );
                }
                Err(e) => {
                    send_text(
                        stream,
                        500,
                        "Internal Server Error",
                        &format!("Failed to read cleaned output: {e}"),
                    );
                }
            }
        }
        _ => send_text(stream, 404, "Not Found", "Not Found"),
    }
}

fn serve_connection(ctx: &ServerContext, mut stream: TcpStream) {
    let _ = stream.set_read_timeout(Some(IO_TIMEOUT));
    let _ = stream.set_write_timeout(Some(IO_TIMEOUT));

    match read_http_request(&mut stream) {
        Ok(req) => handle_request(ctx, &req, &mut stream),
        Err(ParseError::HeadersTooLarge) => {
            send_text(
                &mut stream,
                431,
                "Request Header Fields Too Large",
                "Headers too large",
            );
        }
        Err(ParseError::PayloadTooLarge) => {
            send_text(
                &mut stream,
                413,
                "Payload Too Large",
                "Body exceeds 4096 bytes",
            );
        }
        Err(ParseError::NotImplemented(msg)) => {
            send_text(&mut stream, 501, "Not Implemented", msg);
        }
        Err(ParseError::BadRequest(msg)) => {
            send_text(&mut stream, 400, "Bad Request", msg);
        }
    }
}

/// Running hardened HTTP control server handle.
pub struct HttpServerHandle {
    pub addr: String,
    pub ctx: Arc<ServerContext>,
    stop_flag: Arc<AtomicBool>,
    accept_thread: Option<JoinHandle<()>>,
}

impl HttpServerHandle {
    /// Stops the accept loop.
    pub fn stop(&mut self) {
        self.stop_flag.store(true, Ordering::SeqCst);
        let _ = TcpStream::connect(&self.addr);
        if let Some(t) = self.accept_thread.take() {
            let _ = t.join();
        }
    }
}

impl Drop for HttpServerHandle {
    fn drop(&mut self) {
        self.stop();
    }
}

/// Binds `127.0.0.1:0` and starts the hardened HTTP/1.1 control server.
pub fn start_http_server(
    session_token: String,
    state: Arc<Mutex<AppState>>,
    backend: Box<dyn AudioBackend>,
    ort: Option<OrtRuntime>,
    models_dir: Option<PathBuf>,
    exe_dir: Option<PathBuf>,
) -> Result<HttpServerHandle, String> {
    let listener =
        TcpListener::bind("127.0.0.1:0").map_err(|e| format!("failed to bind 127.0.0.1:0: {e}"))?;
    let local_addr = listener
        .local_addr()
        .map_err(|e| format!("failed to get local_addr: {e}"))?;
    let host = local_addr.to_string();

    let ctx = Arc::new(ServerContext {
        expected_host: host.clone(),
        session_token,
        state,
        backend: Mutex::new(backend),
        ort,
        models_dir,
        exe_dir,
    });

    let stop_flag = Arc::new(AtomicBool::new(false));
    let active_conns = Arc::new(AtomicUsize::new(0));

    let ctx_clone = Arc::clone(&ctx);
    let stop_clone = Arc::clone(&stop_flag);
    let accept_thread = thread::spawn(move || {
        for stream_res in listener.incoming() {
            if stop_clone.load(Ordering::SeqCst) {
                break;
            }
            let Ok(mut stream) = stream_res else {
                continue;
            };
            let prev = active_conns.fetch_add(1, Ordering::SeqCst);
            if prev >= MAX_CONCURRENT_CONNS {
                active_conns.fetch_sub(1, Ordering::SeqCst);
                let _ = stream.set_write_timeout(Some(IO_TIMEOUT));
                send_text(
                    &mut stream,
                    503,
                    "Service Unavailable",
                    "Too many connections",
                );
                continue;
            }
            let ctx_req = Arc::clone(&ctx_clone);
            let conns = Arc::clone(&active_conns);
            thread::spawn(move || {
                serve_connection(&ctx_req, stream);
                conns.fetch_sub(1, Ordering::SeqCst);
            });
        }
    });

    Ok(HttpServerHandle {
        addr: host,
        ctx,
        stop_flag,
        accept_thread: Some(accept_thread),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use clearspeech_dsp::ModelId;

    struct MockAudioBackend;
    impl AudioBackend for MockAudioBackend {
        fn list_output_devices(&self) -> Result<Vec<AudioDevice>, String> {
            Ok(vec![AudioDevice {
                id: "alsa_output.pci.analog-stereo".to_string(),
                name: "Built-in Audio Analog Stereo".to_string(),
            }])
        }

        fn start(
            &mut self,
            _capture_dev: Option<&str>,
            _output_dev: Option<&str>,
            _state: Arc<Mutex<AppState>>,
            _engine: NativeEngine,
        ) -> Result<(), String> {
            Ok(())
        }

        fn stop(&mut self) {}

        fn is_running(&self) -> bool {
            false
        }
    }

    fn spawn_test_server() -> Result<(HttpServerHandle, String, String), String> {
        let token = generate_session_token()?;
        assert_eq!(token.len(), 64);
        let state = Arc::new(Mutex::new(AppState::new(ModelId::DpdfNetHr)));
        let repo_root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../..");
        let handle = start_http_server(
            token.clone(),
            state,
            Box::new(MockAudioBackend),
            None,
            None,
            Some(repo_root),
        )?;
        let addr = handle.addr.clone();
        Ok((handle, addr, token))
    }

    fn send_raw(addr: &str, raw_req: &str) -> Result<(u16, String, String), String> {
        let mut s = TcpStream::connect(addr).map_err(|e| e.to_string())?;
        s.set_read_timeout(Some(Duration::from_secs(3)))
            .map_err(|e| e.to_string())?;
        s.write_all(raw_req.as_bytes()).map_err(|e| e.to_string())?;
        let mut resp = String::new();
        s.read_to_string(&mut resp).map_err(|e| e.to_string())?;
        let (head, body) = resp.split_once("\r\n\r\n").unwrap_or((&resp, ""));
        let status_line = head.lines().next().unwrap_or("");
        let code = status_line
            .split_whitespace()
            .nth(1)
            .and_then(|c| c.parse::<u16>().ok())
            .unwrap_or(0);
        Ok((code, head.to_string(), body.to_string()))
    }

    #[test]
    fn rejects_get_on_mutations_with_405() -> Result<(), String> {
        let (mut srv, addr, tok) = spawn_test_server()?;
        for ep in ["/api/start", "/api/stop", "/api/control"] {
            let req = format!(
                "GET {ep} HTTP/1.1\r\nHost: {addr}\r\nOrigin: http://{addr}\r\nX-ClearSpeech-Token: {tok}\r\n\r\n"
            );
            let (code, head, _) = send_raw(&addr, &req)?;
            assert_eq!(code, 405, "GET {ep} should return 405");
            assert!(head.contains("Allow: POST"));
        }
        srv.stop();
        Ok(())
    }

    #[test]
    fn rejects_unauthorized_and_spoofed_requests() -> Result<(), String> {
        let (mut srv, addr, tok) = spawn_test_server()?;

        // 1. GET / without token or wrong token -> 401
        for target in ["/", "/?token=wrong"] {
            let req = format!("GET {target} HTTP/1.1\r\nHost: {addr}\r\n\r\n");
            let (code, _, _) = send_raw(&addr, &req)?;
            assert_eq!(code, 401);
        }

        // 2. API endpoints without or with bad X-ClearSpeech-Token -> 401
        for (m, ep) in [
            ("GET", "/api/state"),
            ("GET", "/api/devices"),
            ("GET", "/api/licenses"),
            ("POST", "/api/control"),
            ("POST", "/api/start"),
            ("POST", "/api/stop"),
        ] {
            for bad in ["", "deadbeef"] {
                let tok_hdr = if bad.is_empty() {
                    String::new()
                } else {
                    format!("X-ClearSpeech-Token: {bad}\r\n")
                };
                let body = if m == "POST" {
                    r#"{"bypass":true}"#
                } else {
                    ""
                };
                let req = format!(
                    "{m} {ep} HTTP/1.1\r\nHost: {addr}\r\nOrigin: http://{addr}\r\n{tok_hdr}Content-Length: {}\r\n\r\n{body}",
                    body.len()
                );
                let (code, _, _) = send_raw(&addr, &req)?;
                assert_eq!(code, 401, "{m} {ep} bad={bad}");
            }
        }

        // 3. Spoofed Host header -> 403 even with valid token & Origin
        for (m, ep) in [
            ("GET", format!("/?token={tok}")),
            ("GET", "/api/state".to_string()),
            ("POST", "/api/control".to_string()),
        ] {
            let body = if m == "POST" {
                r#"{"bypass":true}"#
            } else {
                ""
            };
            let req = format!(
                "{m} {ep} HTTP/1.1\r\nHost: evil.example:41234\r\nOrigin: http://{addr}\r\nX-ClearSpeech-Token: {tok}\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            );
            let (code, _, _) = send_raw(&addr, &req)?;
            assert_eq!(code, 403);
        }

        // 4. Missing or cross-origin Origin on POST -> 403; Sec-Fetch-Site: cross-site -> 403
        for ep in ["/api/start", "/api/stop", "/api/control"] {
            for origin in ["", "https://evil.example", "http://127.0.0.1:9999"] {
                let org_hdr = if origin.is_empty() {
                    String::new()
                } else {
                    format!("Origin: {origin}\r\n")
                };
                let req = format!(
                    "POST {ep} HTTP/1.1\r\nHost: {addr}\r\n{org_hdr}X-ClearSpeech-Token: {tok}\r\nContent-Length: 15\r\n\r\n{{\"bypass\":true}}"
                );
                let (code, _, _) = send_raw(&addr, &req)?;
                assert_eq!(code, 403);
            }
        }
        let cross_site = format!(
            "GET /api/state HTTP/1.1\r\nHost: {addr}\r\nSec-Fetch-Site: cross-site\r\nX-ClearSpeech-Token: {tok}\r\n\r\n"
        );
        let (code, _, _) = send_raw(&addr, &cross_site)?;
        assert_eq!(code, 403);

        srv.stop();
        Ok(())
    }

    #[test]
    fn allows_valid_requests_and_rejects_invalid_payloads() -> Result<(), String> {
        let (mut srv, addr, tok) = spawn_test_server()?;

        // Valid GET /?token=... with security headers & CSP
        let req_home = format!("GET /?token={tok} HTTP/1.1\r\nHost: {addr}\r\n\r\n");
        let (code, head, body) = send_raw(&addr, &req_home)?;
        assert_eq!(code, 200);
        assert!(body.contains(&tok));
        assert!(body.contains("history.replaceState"));
        assert!(head.contains("Cache-Control: no-store"));
        assert!(head.contains("Referrer-Policy: no-referrer"));
        assert!(head.contains("X-Content-Type-Options: nosniff"));
        assert!(head.contains("X-Frame-Options: DENY"));
        assert!(head.contains("Content-Security-Policy:"));

        // Valid POST /api/control
        let ctrl_body = r#"{"bypass":true,"wetMix":0.5,"model":"gtcrn","cleanSpeechGuard":false}"#;
        let req_ctrl = format!(
            "POST /api/control HTTP/1.1\r\nHost: {addr}\r\nOrigin: http://{addr}\r\nX-ClearSpeech-Token: {tok}\r\nContent-Length: {}\r\n\r\n{ctrl_body}",
            ctrl_body.len()
        );
        let (code, _, _) = send_raw(&addr, &req_ctrl)?;
        assert_eq!(code, 200);

        // Verify /api/state reflects update
        let req_state = format!(
            "GET /api/state HTTP/1.1\r\nHost: {addr}\r\nX-ClearSpeech-Token: {tok}\r\n\r\n"
        );
        let (code, _, state_body) = send_raw(&addr, &req_state)?;
        assert_eq!(code, 200);
        let parsed: Value = serde_json::from_str(&state_body).map_err(|e| e.to_string())?;
        assert_eq!(parsed["bypass"], true);
        assert_eq!(parsed["wetMix"], 0.5);
        assert_eq!(parsed["model"], "gtcrn");
        assert_eq!(parsed["cleanSpeechGuard"], false);
        assert_eq!(parsed["smartScenes"], false);
        assert_eq!(parsed["activeState"], "manual_bypass");
        assert!(parsed.get("activeStateAr").is_some());
        assert!(parsed.get("peakLimiterActive").is_some());
        assert!(parsed.get("dualMonoActive").is_some());

        // Reject NaN / Inf / out-of-range wetMix, unknown model, malformed JSON
        for bad_json in [
            r#"{"wetMix": 1e999}"#,
            r#"{"wetMix": "NaN"}"#,
            r#"{"wetMix": -0.1}"#,
            r#"{"wetMix": 1.1}"#,
            r#"{"model": "stemgen_rt"}"#,
            r#"{"model": "unknown_model"}"#,
            r#"{malformed"#,
        ] {
            let req = format!(
                "POST /api/control HTTP/1.1\r\nHost: {addr}\r\nOrigin: http://{addr}\r\nX-ClearSpeech-Token: {tok}\r\nContent-Length: {}\r\n\r\n{bad_json}",
                bad_json.len()
            );
            let (code, _, _) = send_raw(&addr, &req)?;
            assert_eq!(code, 400, "expected 400 for {bad_json}");
        }

        // Reject unknown or non-string captureDev on /api/start
        for bad_start in [r#"{"captureDev":"nonexistent_dev"}"#, r#"{"captureDev":123}"#] {
            let req = format!(
                "POST /api/start HTTP/1.1\r\nHost: {addr}\r\nOrigin: http://{addr}\r\nX-ClearSpeech-Token: {tok}\r\nContent-Length: {}\r\n\r\n{bad_start}",
                bad_start.len()
            );
            let (code, _, _) = send_raw(&addr, &req)?;
            assert_eq!(code, 400, "expected 400 for {bad_start}");
        }

        // Reject > 4 KiB body (413)
        let big = "a".repeat(4097);
        let req_big = format!(
            "POST /api/control HTTP/1.1\r\nHost: {addr}\r\nOrigin: http://{addr}\r\nX-ClearSpeech-Token: {tok}\r\nContent-Length: {}\r\n\r\n{big}",
            big.len()
        );
        let (code, _, _) = send_raw(&addr, &req_big)?;
        assert_eq!(code, 413);

        // Reject Transfer-Encoding: chunked (501)
        let req_chunked = format!(
            "POST /api/control HTTP/1.1\r\nHost: {addr}\r\nOrigin: http://{addr}\r\nX-ClearSpeech-Token: {tok}\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n"
        );
        let (code, _, _) = send_raw(&addr, &req_chunked)?;
        assert_eq!(code, 501);

        // Reject unknown outputDev on /api/start (400)
        let start_bad = r#"{"outputDev":"nonexistent_sink"}"#;
        let req_start_bad = format!(
            "POST /api/start HTTP/1.1\r\nHost: {addr}\r\nOrigin: http://{addr}\r\nX-ClearSpeech-Token: {tok}\r\nContent-Length: {}\r\n\r\n{start_bad}",
            start_bad.len()
        );
        let (code, _, _) = send_raw(&addr, &req_start_bad)?;
        assert_eq!(code, 400);

        // /api/licenses contents & zero stemgen license files
        let req_lic = format!(
            "GET /api/licenses HTTP/1.1\r\nHost: {addr}\r\nX-ClearSpeech-Token: {tok}\r\n\r\n"
        );
        let (code, _, lic_body) = send_raw(&addr, &req_lic)?;
        assert_eq!(code, 200);
        assert!(lic_body.contains("=== licenses/Apache-2.0-DPDFNet.txt ==="));
        assert!(!lic_body.contains("=== licenses/CC-BY-NC-SA-4.0-StemgenRT-weights.txt ==="));
        assert!(!lic_body.contains("=== licenses/MIT-StemgenRT-code.txt ==="));

        // Valid POST /api/stop
        let req_stop = format!(
            "POST /api/stop HTTP/1.1\r\nHost: {addr}\r\nOrigin: http://{addr}\r\nX-ClearSpeech-Token: {tok}\r\nContent-Length: 0\r\n\r\n"
        );
        let (code, _, _) = send_raw(&addr, &req_stop)?;
        assert_eq!(code, 200);

        srv.stop();
        Ok(())
    }

    #[test]
    fn clean_file_enforces_401_403_405_and_keeps_other_body_cap() -> Result<(), String> {
        let (mut srv, addr, tok) = spawn_test_server()?;

        // 405 on GET /api/clean-file
        let get_req = format!(
            "GET /api/clean-file HTTP/1.1\r\nHost: {addr}\r\nX-ClearSpeech-Token: {tok}\r\n\r\n"
        );
        let (st, head, _) = send_raw(&addr, &get_req)?;
        assert_eq!(st, 405);
        assert!(head.contains("Allow: POST"));

        // 403 on missing/cross-origin Origin on POST /api/clean-file
        let bad_org = format!(
            "POST /api/clean-file HTTP/1.1\r\nHost: {addr}\r\nOrigin: https://evil.example\r\nX-ClearSpeech-Token: {tok}\r\nContent-Length: 4\r\n\r\nRIFF"
        );
        let (st, _, _) = send_raw(&addr, &bad_org)?;
        assert_eq!(st, 403);

        // 401 on missing/bad token on POST /api/clean-file
        let bad_tok = format!(
            "POST /api/clean-file HTTP/1.1\r\nHost: {addr}\r\nOrigin: http://{addr}\r\nX-ClearSpeech-Token: wrong\r\nContent-Length: 4\r\n\r\nRIFF"
        );
        let (st, _, _) = send_raw(&addr, &bad_tok)?;
        assert_eq!(st, 401);

        srv.stop();
        Ok(())
    }
}
