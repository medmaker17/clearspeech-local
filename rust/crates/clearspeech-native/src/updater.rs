//! Lightweight GitHub Releases update checker (zero extra Cargo dependencies).

use serde_json::Value;
use sha2::{Digest, Sha256};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{SystemTime, UNIX_EPOCH};

/// Current crate version embedded at compile time.
pub const CURRENT_VERSION: &str = env!("CARGO_PKG_VERSION");

/// Official GitHub Releases latest API endpoint.
pub const GITHUB_RELEASES_API: &str =
    "https://api.github.com/repos/medmaker17/clearspeech-local/releases/latest";

/// Official GitHub Releases web page fallback.
pub const GITHUB_RELEASES_PAGE: &str =
    "https://github.com/medmaker17/clearspeech-local/releases/latest";

/// Cache TTL between automatic startup checks (12 hours).
pub const UPDATE_CACHE_TTL_SECS: u64 = 12 * 60 * 60;

const OFFICIAL_RELEASE_PREFIX: &str = "https://github.com/medmaker17/clearspeech-local/releases";
const OFFICIAL_DOWNLOAD_PREFIX: &str =
    "https://github.com/medmaker17/clearspeech-local/releases/download/";

/// Result of comparing the current version with the latest GitHub Release.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UpdateCheckResult {
    pub current_version: String,
    pub latest_version: String,
    pub release_url: String,
    pub update_available: bool,
    pub checked_at_secs: u64,
    pub asset_download_url: Option<String>,
    pub checksums_url: Option<String>,
}

/// Outcome of accepting and installing an update in-app.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum UpdateInstallOutcome {
    /// Verified binary was installed/launched and the current process should exit.
    Relaunching(PathBuf),
    /// Verified binary was saved to disk (non-AppImage run) without replacing the running binary.
    DownloadedTo(PathBuf),
}

/// Returns current UNIX epoch time in seconds.
pub fn now_epoch_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

/// Strips a leading `v`/`V` prefix and trims whitespace.
pub fn normalize_version(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    let stripped = trimmed
        .strip_prefix('v')
        .or_else(|| trimmed.strip_prefix('V'))
        .unwrap_or(trimmed);
    let _ = parse_semver(stripped)?;
    Some(stripped.to_string())
}

/// Parses `major.minor.patch[-prerelease]` into `(major, minor, patch, is_prerelease)`.
pub fn parse_semver(raw: &str) -> Option<(u64, u64, u64, bool)> {
    let trimmed = raw.trim();
    let stripped = trimmed
        .strip_prefix('v')
        .or_else(|| trimmed.strip_prefix('V'))
        .unwrap_or(trimmed);
    let (core, is_pre) = match stripped.split_once('-') {
        Some((c, pre)) if !pre.is_empty() => (c, true),
        Some(_) => return None,
        None => (stripped, false),
    };
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next()?.parse::<u64>().ok()?;
    let patch = parts.next()?.parse::<u64>().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some((major, minor, patch, is_pre))
}

/// Returns `true` iff both strings parse as SemVer and `latest` is strictly newer than `current`.
pub fn is_newer_version(current: &str, latest: &str) -> bool {
    let Some((c_maj, c_min, c_pat, c_pre)) = parse_semver(current) else {
        return false;
    };
    let Some((l_maj, l_min, l_pat, l_pre)) = parse_semver(latest) else {
        return false;
    };
    match (l_maj, l_min, l_pat).cmp(&(c_maj, c_min, c_pat)) {
        std::cmp::Ordering::Greater => true,
        std::cmp::Ordering::Less => false,
        // Stable release (`!l_pre`) is considered newer than a prerelease of the same tuple.
        std::cmp::Ordering::Equal => c_pre && !l_pre,
    }
}

/// Ensures release URLs strictly point to the official repository releases page.
pub fn sanitize_release_url(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.starts_with(OFFICIAL_RELEASE_PREFIX) {
        trimmed.to_string()
    } else {
        GITHUB_RELEASES_PAGE.to_string()
    }
}

/// Ensures release asset download URLs strictly point to the official repository downloads.
pub fn sanitize_download_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if !trimmed.starts_with(OFFICIAL_DOWNLOAD_PREFIX) {
        return None;
    }
    if trimmed.contains("..")
        || trimmed.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return None;
    }
    Some(trimmed.to_string())
}

/// Parses the lowercase SHA-256 hex digest for `filename` from a `SHA256SUMS*.txt` payload.
pub fn parse_sha256_for_asset(sums_text: &str, filename: &str) -> Option<String> {
    for line in sums_text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        let digest = parts.next()?;
        let name_raw = parts.next()?;
        let name = name_raw.strip_prefix('*').unwrap_or(name_raw);
        if name == filename && digest.len() == 64 && digest.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Some(digest.to_ascii_lowercase());
        }
    }
    None
}

/// Parses a GitHub Releases `/latest` JSON payload into [`UpdateCheckResult`].
pub fn parse_github_release_json(
    raw: &str,
    current_version: &str,
    now_secs: u64,
) -> Result<UpdateCheckResult, String> {
    let val: Value =
        serde_json::from_str(raw).map_err(|e| format!("invalid release JSON: {e}"))?;
    if val.get("draft").and_then(Value::as_bool) == Some(true) {
        return Err("latest release is a draft".to_string());
    }
    let tag_raw = val
        .get("tag_name")
        .and_then(Value::as_str)
        .ok_or_else(|| "missing tag_name in release JSON".to_string())?;
    let latest_version =
        normalize_version(tag_raw).ok_or_else(|| format!("invalid release tag '{tag_raw}'"))?;
    let release_url = val
        .get("html_url")
        .and_then(Value::as_str)
        .map_or_else(|| GITHUB_RELEASES_PAGE.to_string(), sanitize_release_url);

    let mut asset_download_url = None;
    let mut checksums_url = None;
    if let Some(assets) = val.get("assets").and_then(Value::as_array) {
        for asset in assets {
            let Some(name) = asset.get("name").and_then(Value::as_str) else {
                continue;
            };
            let Some(url_raw) = asset.get("browser_download_url").and_then(Value::as_str) else {
                continue;
            };
            let Some(safe_url) = sanitize_download_url(url_raw) else {
                continue;
            };
            let is_platform_asset = name.starts_with("ClearSpeech-Local-")
                && ((cfg!(target_os = "linux") && name.ends_with("-x86_64.AppImage"))
                    || (cfg!(target_os = "windows") && name.ends_with("-windows-x64.exe")));
            if is_platform_asset {
                asset_download_url = Some(safe_url);
            } else if name.starts_with("SHA256SUMS-v") && name.ends_with(".txt") {
                checksums_url = Some(safe_url);
            }
        }
    }

    let current_norm =
        normalize_version(current_version).unwrap_or_else(|| current_version.trim().to_string());
    let update_available = is_newer_version(&current_norm, &latest_version);
    Ok(UpdateCheckResult {
        current_version: current_norm,
        latest_version,
        release_url,
        update_available,
        checked_at_secs: now_secs,
        asset_download_url,
        checksums_url,
    })
}

/// Fetches the latest release metadata from GitHub using the OS-provided `curl` (or `wget`).
pub fn fetch_latest_release() -> Result<UpdateCheckResult, String> {
    let ua = format!("ClearSpeech-Local/{CURRENT_VERSION}");
    let curl_bin = if cfg!(target_os = "windows") {
        "curl.exe"
    } else {
        "curl"
    };
    let mut cmd = Command::new(curl_bin);
    cmd.args([
        "-fsSL",
        "--max-time",
        "6",
        "-H",
        "Accept: application/vnd.github+json",
        "-H",
        &format!("User-Agent: {ua}"),
        GITHUB_RELEASES_API,
    ])
    .stdin(Stdio::null())
    .stdout(Stdio::piped())
    .stderr(Stdio::piped());

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }

    match cmd.output() {
        Ok(out) if out.status.success() => {
            let body = String::from_utf8_lossy(&out.stdout);
            parse_github_release_json(&body, CURRENT_VERSION, now_epoch_secs())
        }
        Ok(out) => Err(format!(
            "curl failed ({}): {}",
            out.status,
            String::from_utf8_lossy(&out.stderr).trim()
        )),
        Err(curl_err) => {
            #[cfg(not(target_os = "windows"))]
            {
                let mut wcmd = Command::new("wget");
                wcmd.args([
                    "-qO-",
                    "--timeout=6",
                    "--header=Accept: application/vnd.github+json",
                    &format!("--header=User-Agent: {ua}"),
                    GITHUB_RELEASES_API,
                ])
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
                if let Ok(out) = wcmd.output() {
                    if out.status.success() {
                        let body = String::from_utf8_lossy(&out.stdout);
                        return parse_github_release_json(&body, CURRENT_VERSION, now_epoch_secs());
                    }
                }
            }
            Err(format!("update check failed: {curl_err}"))
        }
    }
}

/// Opens the validated official GitHub Release URL in the default browser.
pub fn open_release_url(raw_url: &str) {
    let url = sanitize_release_url(raw_url);
    #[cfg(target_os = "linux")]
    {
        let _ = Command::new("xdg-open")
            .arg(&url)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn();
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        let mut cmd = Command::new("cmd");
        cmd.args(["/C", "start", "", &url])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(0x0800_0000);
        let _ = cmd.spawn();
    }
    #[cfg(target_os = "macos")]
    {
        let _ = Command::new("open")
            .arg(&url)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn();
    }
}

/// Emits a best-effort desktop notification when a newer version is available.
#[allow(unused_variables)]
pub fn notify_desktop_update(version: &str, is_ar: bool) {
    #[cfg(target_os = "linux")]
    {
        let (title, body) = if is_ar {
            (
                "ClearSpeech Local — تحديث جديد متاح",
                format!("الإصدار v{version} متوفر الآن. افتح التطبيق للقبول والتحديث."),
            )
        } else {
            (
                "ClearSpeech Local — Update Available",
                format!("Version v{version} is ready. Open the app to accept & update."),
            )
        };
        let _ = Command::new("notify-send")
            .args(["-a", "ClearSpeech Local", title, &body])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn();
    }
}

fn fetch_url_to_file(url: &str, dest: &Path, timeout_secs: &str) -> Result<(), String> {
    let ua = format!("ClearSpeech-Local/{CURRENT_VERSION}");
    let curl_bin = if cfg!(target_os = "windows") {
        "curl.exe"
    } else {
        "curl"
    };
    let mut cmd = Command::new(curl_bin);
    cmd.args([
        "-fsSL",
        "--max-time",
        timeout_secs,
        "-H",
        &format!("User-Agent: {ua}"),
        "-o",
    ])
    .arg(dest)
    .arg(url)
    .stdin(Stdio::null())
    .stdout(Stdio::piped())
    .stderr(Stdio::piped());

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }

    match cmd.output() {
        Ok(out) if out.status.success() => Ok(()),
        Ok(out) => Err(format!(
            "download failed ({}): {}",
            out.status,
            String::from_utf8_lossy(&out.stderr).trim()
        )),
        Err(curl_err) => {
            #[cfg(not(target_os = "windows"))]
            {
                let mut wcmd = Command::new("wget");
                wcmd.args([
                    "-q",
                    &format!("--timeout={timeout_secs}"),
                    &format!("--header=User-Agent: {ua}"),
                    "-O",
                ])
                .arg(dest)
                .arg(url)
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
                if let Ok(out) = wcmd.output() {
                    if out.status.success() {
                        return Ok(());
                    }
                }
            }
            Err(format!("download failed: {curl_err}"))
        }
    }
}

fn fetch_url_text(url: &str) -> Result<String, String> {
    let tmp = std::env::temp_dir().join("clearspeech-sha256sums.txt");
    fetch_url_to_file(url, &tmp, "15")?;
    let text = fs::read_to_string(&tmp).map_err(|e| format!("failed reading checksums: {e}"));
    let _ = fs::remove_file(&tmp);
    text
}

fn compute_file_sha256_hex(path: &Path) -> Result<String, String> {
    let mut file = fs::File::open(path).map_err(|e| format!("open downloaded file: {e}"))?;
    let mut hasher = Sha256::new();
    let mut buf = [0_u8; 64 * 1024];
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| format!("read downloaded file: {e}"))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}

fn default_downloads_dir() -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        if let Some(profile) = std::env::var_os("USERPROFILE") {
            let p = PathBuf::from(profile).join("Downloads");
            if fs::create_dir_all(&p).is_ok() {
                return p;
            }
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        if let Some(home) = std::env::var_os("HOME") {
            let p = PathBuf::from(home).join("Downloads");
            if fs::create_dir_all(&p).is_ok() {
                return p;
            }
        }
    }
    std::env::temp_dir()
}

/// Downloads the official release binary, verifies its SHA-256 checksum when available,
/// and either atomically updates & relaunches (AppImage / Windows installer) or saves it.
pub fn download_and_apply_update(info: &UpdateCheckResult) -> Result<UpdateInstallOutcome, String> {
    let asset_url = info
        .asset_download_url
        .as_deref()
        .and_then(sanitize_download_url)
        .ok_or_else(|| "no official download asset found for this platform".to_string())?;
    let filename = asset_url
        .rsplit('/')
        .next()
        .filter(|s| {
            s.starts_with("ClearSpeech-Local-")
                && !s.contains('/')
                && !s.contains('\\')
                && !s.contains("..")
                && ((cfg!(target_os = "linux") && s.ends_with("-x86_64.AppImage"))
                    || (cfg!(target_os = "windows") && s.ends_with("-windows-x64.exe")))
        })
        .ok_or_else(|| "unexpected release asset filename".to_string())?
        .to_string();

    let tmp_path = std::env::temp_dir().join(format!("{filename}.download"));
    let _ = fs::remove_file(&tmp_path);
    fetch_url_to_file(&asset_url, &tmp_path, "180")?;

    let meta = fs::metadata(&tmp_path).map_err(|e| format!("stat download: {e}"))?;
    if meta.len() < 1_000_000 {
        let _ = fs::remove_file(&tmp_path);
        return Err("downloaded update file is unexpectedly small".to_string());
    }

    if let Some(sums_url) = info.checksums_url.as_deref().and_then(sanitize_download_url) {
        let sums_text = fetch_url_text(&sums_url)?;
        if let Some(expected_hex) = parse_sha256_for_asset(&sums_text, &filename) {
            let actual_hex = compute_file_sha256_hex(&tmp_path)?;
            if actual_hex != expected_hex {
                let _ = fs::remove_file(&tmp_path);
                return Err(format!(
                    "SHA-256 verification failed for {filename} (expected {expected_hex}, got {actual_hex})"
                ));
            }
        }
    }

    #[cfg(target_os = "linux")]
    {
        use std::os::unix::fs::PermissionsExt;
        let perms = fs::Permissions::from_mode(0o755);
        fs::set_permissions(&tmp_path, perms).map_err(|e| format!("chmod update: {e}"))?;

        if let Some(appimage_os) = std::env::var_os("APPIMAGE") {
            let appimage_path = PathBuf::from(appimage_os);
            if appimage_path.is_file() {
                if let Some(parent) = appimage_path.parent() {
                    let staged = parent.join(format!("{filename}.new"));
                    let copy_ok = fs::copy(&tmp_path, &staged).is_ok()
                        && fs::set_permissions(&staged, fs::Permissions::from_mode(0o755)).is_ok()
                        && fs::rename(&staged, &appimage_path).is_ok();
                    if copy_ok {
                        let _ = fs::remove_file(&tmp_path);
                        let _ = Command::new(&appimage_path)
                            .stdin(Stdio::null())
                            .stdout(Stdio::null())
                            .stderr(Stdio::null())
                            .spawn();
                        return Ok(UpdateInstallOutcome::Relaunching(appimage_path));
                    }
                    let _ = fs::remove_file(&staged);
                }
            }
        }

        let dest = default_downloads_dir().join(&filename);
        if fs::rename(&tmp_path, &dest).is_err() {
            fs::copy(&tmp_path, &dest).map_err(|e| format!("save update: {e}"))?;
            let _ = fs::remove_file(&tmp_path);
        }
        let _ = fs::set_permissions(&dest, fs::Permissions::from_mode(0o755));
        Ok(UpdateInstallOutcome::DownloadedTo(dest))
    }

    #[cfg(target_os = "windows")]
    {
        let dest = default_downloads_dir().join(&filename);
        if fs::rename(&tmp_path, &dest).is_err() {
            fs::copy(&tmp_path, &dest).map_err(|e| format!("save update: {e}"))?;
            let _ = fs::remove_file(&tmp_path);
        }
        let _ = Command::new(&dest)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn();
        return Ok(UpdateInstallOutcome::Relaunching(dest));
    }

    #[cfg(not(any(target_os = "linux", target_os = "windows")))]
    {
        let dest = default_downloads_dir().join(&filename);
        let _ = fs::rename(&tmp_path, &dest);
        Ok(UpdateInstallOutcome::DownloadedTo(dest))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn semver_parsing_and_comparison() {
        assert_eq!(parse_semver("v0.3.1"), Some((0, 3, 1, false)));
        assert_eq!(parse_semver("V1.2.3-rc.1"), Some((1, 2, 3, true)));
        assert_eq!(parse_semver("bad"), None);
        assert_eq!(parse_semver("0.3"), None);

        assert!(is_newer_version("0.3.0", "v0.3.1"));
        assert!(is_newer_version("0.3.0", "0.4.0"));
        assert!(is_newer_version("0.3.0", "1.0.0"));
        assert!(is_newer_version("0.3.1-beta.1", "0.3.1"));
        assert!(!is_newer_version("0.3.0", "0.3.0"));
        assert!(!is_newer_version("0.3.0", "0.2.9"));
        assert!(!is_newer_version("0.3.0", "0.3.0-rc.1"));
        assert!(!is_newer_version("0.3.0", "invalid"));
    }

    #[test]
    fn release_url_is_strictly_sanitized() {
        let valid = "https://github.com/medmaker17/clearspeech-local/releases/tag/v0.3.1";
        assert_eq!(sanitize_release_url(valid), valid);
        assert_eq!(
            sanitize_release_url("https://evil.example/releases/tag/v9.9.9"),
            GITHUB_RELEASES_PAGE
        );
        assert_eq!(
            sanitize_release_url("http://github.com/medmaker17/clearspeech-local/releases/tag/v0.3.1"),
            GITHUB_RELEASES_PAGE
        );
    }

    #[test]
    fn parses_github_release_json_and_rejects_draft() {
        let ok_json = r#"{
            "tag_name": "v0.3.2",
            "html_url": "https://github.com/medmaker17/clearspeech-local/releases/tag/v0.3.2",
            "draft": false
        }"#;
        let parsed = parse_github_release_json(ok_json, "0.3.0", 12345);
        assert!(parsed.is_ok());
        if let Ok(info) = parsed {
            assert_eq!(info.latest_version, "0.3.2");
            assert!(info.update_available);
            assert_eq!(info.checked_at_secs, 12345);
        }

        let draft_json = r#"{"tag_name": "v0.4.0", "draft": true}"#;
        assert!(parse_github_release_json(draft_json, "0.3.0", 1).is_err());
        assert!(parse_github_release_json("{}", "0.3.0", 1).is_err());
    }

    #[test]
    fn parses_assets_sanitizes_download_urls_and_sha256sums() {
        let json = r#"{
            "tag_name": "v0.3.2",
            "html_url": "https://github.com/medmaker17/clearspeech-local/releases/tag/v0.3.2",
            "draft": false,
            "assets": [
                {
                    "name": "ClearSpeech-Local-0.3.2-x86_64.AppImage",
                    "browser_download_url": "https://github.com/medmaker17/clearspeech-local/releases/download/v0.3.2/ClearSpeech-Local-0.3.2-x86_64.AppImage"
                },
                {
                    "name": "ClearSpeech-Local-0.3.2-windows-x64.exe",
                    "browser_download_url": "https://github.com/medmaker17/clearspeech-local/releases/download/v0.3.2/ClearSpeech-Local-0.3.2-windows-x64.exe"
                },
                {
                    "name": "SHA256SUMS-v0.3.2.txt",
                    "browser_download_url": "https://github.com/medmaker17/clearspeech-local/releases/download/v0.3.2/SHA256SUMS-v0.3.2.txt"
                }
            ]
        }"#;
        let info = parse_github_release_json(json, "0.3.1", 999);
        assert!(info.is_ok());
        if let Ok(parsed) = info {
            assert!(parsed.asset_download_url.is_some());
            assert!(parsed.checksums_url.is_some());
        }

        assert!(sanitize_download_url(
            "https://evil.example/releases/download/v0.3.2/ClearSpeech-Local-0.3.2-x86_64.AppImage"
        )
        .is_none());
        assert!(sanitize_download_url(
            "https://github.com/medmaker17/clearspeech-local/releases/download/v0.3.2/../evil"
        )
        .is_none());

        let fake_hash = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        let sums = format!(
            "# comment\n{fake_hash}  ClearSpeech-Local-0.3.2-x86_64.AppImage\n"
        );
        assert_eq!(
            parse_sha256_for_asset(&sums, "ClearSpeech-Local-0.3.2-x86_64.AppImage").as_deref(),
            Some(fake_hash)
        );
        assert!(parse_sha256_for_asset(&sums, "other.AppImage").is_none());
    }
}
