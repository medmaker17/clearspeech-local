//! Smart Per-App Audio Router for Linux PulseAudio / PipeWire (`pactl`).
//!
//! Lists active desktop audio playback streams (`sink-inputs`) and lets the
//! user route any specific app (e.g. Brave, Firefox, VLC, mpv) into
//! `clearspeech_in` with one click, or restore it to `@DEFAULT_SINK@`.

/// Active playback stream descriptor.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AppStreamInfo {
    /// PulseAudio / PipeWire sink-input index.
    pub id: u32,
    /// Human-readable application name (`application.name` or `application.process.binary`).
    pub app_name: String,
    /// Track / tab / media title (`media.name`).
    pub media_name: String,
    /// True when currently routed into `clearspeech_in`.
    pub routed_to_clearspeech: bool,
}

/// Parses plain-text `pactl list sink-inputs` output into [`AppStreamInfo`] items.
#[cfg(any(target_os = "linux", test))]
pub fn parse_pactl_sink_inputs(raw: &str) -> Vec<AppStreamInfo> {
    let mut out = Vec::new();
    let mut cur_id: Option<u32> = None;
    let mut cur_app = String::new();
    let mut cur_bin = String::new();
    let mut cur_media = String::new();
    let mut cur_sink_name = String::new();
    let mut cur_sink_idx = String::new();

    let flush = |out: &mut Vec<AppStreamInfo>,
                 id: Option<u32>,
                 app: &mut String,
                 bin: &mut String,
                 media: &mut String,
                 sink_name: &mut String,
                 sink_idx: &mut String| {
        if let Some(stream_id) = id {
            let name = if !app.is_empty() {
                app.clone()
            } else if !bin.is_empty() {
                bin.clone()
            } else {
                format!("Stream #{stream_id}")
            };
            let lower = name.to_ascii_lowercase();
            if !lower.contains("clearspeech") {
                let routed = sink_name.contains("clearspeech_in")
                    || sink_idx.contains("clearspeech_in");
                out.push(AppStreamInfo {
                    id: stream_id,
                    app_name: name,
                    media_name: media.clone(),
                    routed_to_clearspeech: routed,
                });
            }
        }
        app.clear();
        bin.clear();
        media.clear();
        sink_name.clear();
        sink_idx.clear();
    };

    for line in raw.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("Sink Input #") {
            flush(
                &mut out,
                cur_id,
                &mut cur_app,
                &mut cur_bin,
                &mut cur_media,
                &mut cur_sink_name,
                &mut cur_sink_idx,
            );
            cur_id = rest.trim().parse::<u32>().ok();
            continue;
        }
        if cur_id.is_none() {
            continue;
        }
        if let Some(val) = trimmed.strip_prefix("Sink:") {
            cur_sink_idx = val.trim().to_string();
        } else if let Some(val) = trimmed.strip_prefix("application.name = ") {
            cur_app = unquote_pactl(val);
        } else if let Some(val) = trimmed.strip_prefix("application.process.binary = ") {
            cur_bin = unquote_pactl(val);
        } else if let Some(val) = trimmed.strip_prefix("media.name = ") {
            cur_media = unquote_pactl(val);
        } else if let Some(val) = trimmed.strip_prefix("node.target = ") {
            cur_sink_name = unquote_pactl(val);
        }
    }
    flush(
        &mut out,
        cur_id,
        &mut cur_app,
        &mut cur_bin,
        &mut cur_media,
        &mut cur_sink_name,
        &mut cur_sink_idx,
    );
    out
}

#[cfg(any(target_os = "linux", test))]
fn unquote_pactl(s: &str) -> String {
    let t = s.trim();
    if t.len() >= 2 && t.starts_with('"') && t.ends_with('"') {
        t[1..t.len() - 1].to_string()
    } else {
        t.to_string()
    }
}

/// Lists active playback streams on Linux (empty on Windows).
pub fn list_active_app_streams() -> Result<Vec<AppStreamInfo>, String> {
    #[cfg(target_os = "linux")]
    {
        use std::process::Command;
        let sink_out = Command::new("pactl")
            .args(["list", "short", "sinks"])
            .output()
            .map_err(|e| format!("pactl unavailable: {e}"))?;
        let mut cs_sink_idx: Option<String> = None;
        if sink_out.status.success() {
            let txt = String::from_utf8_lossy(&sink_out.stdout);
            for line in txt.lines() {
                let mut cols = line.split_whitespace();
                let idx = cols.next();
                let name = cols.next();
                if let (Some(i), Some(n)) = (idx, name) {
                    if n == "clearspeech_in" {
                        cs_sink_idx = Some(i.to_string());
                    }
                }
            }
        }

        let out = Command::new("pactl")
            .args(["list", "sink-inputs"])
            .output()
            .map_err(|e| format!("pactl list sink-inputs failed: {e}"))?;
        if !out.status.success() {
            let err = String::from_utf8_lossy(&out.stderr);
            return Err(format!("pactl failed: {}", err.trim()));
        }
        let raw = String::from_utf8_lossy(&out.stdout);
        let mut streams = parse_pactl_sink_inputs(&raw);
        if let Some(ref cs_idx) = cs_sink_idx {
            // Re-match numeric Sink: <idx> against clearspeech_in's sink index.
            let mut cur_id: Option<u32> = None;
            let mut routed_ids = Vec::new();
            for line in raw.lines() {
                let t = line.trim();
                if let Some(rest) = t.strip_prefix("Sink Input #") {
                    cur_id = rest.trim().parse::<u32>().ok();
                } else if let Some(val) = t.strip_prefix("Sink:") {
                    if val.trim() == cs_idx {
                        if let Some(id) = cur_id {
                            routed_ids.push(id);
                        }
                    }
                }
            }
            for s in &mut streams {
                if routed_ids.contains(&s.id) {
                    s.routed_to_clearspeech = true;
                }
            }
        }
        Ok(streams)
    }
    #[cfg(not(target_os = "linux"))]
    {
        Ok(Vec::new())
    }
}

/// Returns the current PulseAudio/PipeWire default sink name on Linux (`None` on other platforms).
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn get_default_sink() -> Option<String> {
    #[cfg(target_os = "linux")]
    {
        use std::process::Command;
        let out = Command::new("pactl").arg("get-default-sink").output().ok()?;
        if !out.status.success() {
            return None;
        }
        let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if s.is_empty() {
            None
        } else {
            Some(s)
        }
    }
    #[cfg(not(target_os = "linux"))]
    {
        None
    }
}

/// Sets the PulseAudio/PipeWire default sink on Linux (no-op on other platforms).
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn set_default_sink(sink_name: &str) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        use std::process::Command;
        let out = Command::new("pactl")
            .args(["set-default-sink", sink_name])
            .output()
            .map_err(|e| format!("pactl set-default-sink failed: {e}"))?;
        if !out.status.success() {
            let err = String::from_utf8_lossy(&out.stderr);
            return Err(format!("failed to set default sink to '{sink_name}': {}", err.trim()));
        }
        Ok(())
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = sink_name;
        Ok(())
    }
}

/// Moves every active non-ClearSpeech playback stream to `target_sink`.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn route_all_apps_to_sink(target_sink: &str) -> Result<usize, String> {
    #[cfg(target_os = "linux")]
    {
        use std::process::Command;
        let streams = list_active_app_streams()?;
        let mut moved = 0usize;
        for s in streams {
            if target_sink == "clearspeech_in" && s.routed_to_clearspeech {
                continue;
            }
            if let Ok(out) = Command::new("pactl")
                .args(["move-sink-input", &s.id.to_string(), target_sink])
                .output()
            {
                if out.status.success() {
                    moved += 1;
                }
            }
        }
        Ok(moved)
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = target_sink;
        Ok(0)
    }
}

/// Moves every playback stream currently routed to `clearspeech_in` back to `target_sink`.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn restore_clearspeech_apps_to_sink(target_sink: &str) {
    #[cfg(target_os = "linux")]
    {
        use std::process::Command;
        let Ok(streams) = list_active_app_streams() else {
            return;
        };
        for s in streams {
            if s.routed_to_clearspeech {
                let _ = Command::new("pactl")
                    .args(["move-sink-input", &s.id.to_string(), target_sink])
                    .output();
            }
        }
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = target_sink;
    }
}

/// Routes a specific playback stream into `clearspeech_in` (or back to `restore_sink` / `@DEFAULT_SINK@`).
pub fn set_app_stream_routed(
    stream_id: u32,
    route_to_clearspeech: bool,
    restore_sink: Option<&str>,
) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        use std::process::Command;
        let target = if route_to_clearspeech {
            "clearspeech_in"
        } else {
            restore_sink
                .filter(|s| !s.is_empty() && *s != "clearspeech_in")
                .unwrap_or("@DEFAULT_SINK@")
        };
        let out = Command::new("pactl")
            .args(["move-sink-input", &stream_id.to_string(), target])
            .output()
            .map_err(|e| format!("pactl move-sink-input failed: {e}"))?;
        if !out.status.success() {
            let err = String::from_utf8_lossy(&out.stderr);
            return Err(format!("failed to route stream #{stream_id}: {}", err.trim()));
        }
        Ok(())
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (stream_id, route_to_clearspeech, restore_sink);
        Err("Per-app routing is only supported on Linux PulseAudio/PipeWire".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_pactl_sink_inputs_and_filters_clearspeech() {
        let sample = r#"
Sink Input #42
        Driver: PipeWire
        Sink: 55
        Properties:
                media.name = "YouTube Video"
                application.name = "Brave"
                application.process.binary = "brave"
Sink Input #43
        Driver: PipeWire
        Sink: 12
        Properties:
                media.name = "ClearSpeech Playback"
                application.name = "ClearSpeech Local"
Sink Input #77
        Driver: PipeWire
        Sink: 99
        Properties:
                media.name = "movie.mkv"
                application.process.binary = "mpv"
                node.target = "clearspeech_in"
"#;
        let parsed = parse_pactl_sink_inputs(sample);
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].id, 42);
        assert_eq!(parsed[0].app_name, "Brave");
        assert_eq!(parsed[0].media_name, "YouTube Video");
        assert!(!parsed[0].routed_to_clearspeech);
        assert_eq!(parsed[1].id, 77);
        assert_eq!(parsed[1].app_name, "mpv");
        assert!(parsed[1].routed_to_clearspeech);
    }
}
