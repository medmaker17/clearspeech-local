//! Embedded permissive runtime & models for single-file Windows `.exe` distribution.
//!
//! Never embeds `stemgen` / `non-commercial` / `cc-by-nc` artifacts.

use std::fs;
use std::path::{Path, PathBuf};

const VERSION: &str = env!("CARGO_PKG_VERSION");

const EMBEDDED_ORT_DLL: &[u8] = include_bytes!("../win-bundle/onnxruntime.dll");
const EMBEDDED_DPDFNET2_ONNX: &[u8] = include_bytes!("../win-bundle/models/dpdfnet2_48khz_hr.onnx");
const EMBEDDED_DPDFNET2_META: &[u8] =
    include_bytes!("../win-bundle/models/dpdfnet2_48khz_hr.meta.json");
const EMBEDDED_FASTENHANCER_S: &[u8] = include_bytes!("../win-bundle/models/fastenhancer_s.onnx");
const EMBEDDED_FASTENHANCER_T: &[u8] = include_bytes!("../win-bundle/models/fastenhancer_t.onnx");
const EMBEDDED_GTCRN: &[u8] = include_bytes!("../win-bundle/models/gtcrn_simple.onnx");

const EMBEDDED_LICENSE: &str = include_str!("../win-bundle/LICENSE");
const EMBEDDED_THIRD_PARTY: &str = include_str!("../win-bundle/THIRD_PARTY_NOTICES.md");
const LIC_APACHE_DPDFNET: &str = include_str!("../win-bundle/licenses/Apache-2.0-DPDFNet.txt");
const LIC_MIT_FASTENHANCER: &str = include_str!("../win-bundle/licenses/MIT-FastEnhancer.txt");
const LIC_MIT_GTCRN: &str = include_str!("../win-bundle/licenses/MIT-GTCRN.txt");
const LIC_MIT_ORT: &str = include_str!("../win-bundle/licenses/MIT-onnxruntime.txt");
const LIC_ORT_TP: &str = include_str!("../win-bundle/licenses/ORT-ThirdPartyNotices.txt");

/// Extracted paths for the single-file Windows bundle.
pub struct ExtractedBundle {
    pub ort_lib_path: PathBuf,
    pub models_dir: PathBuf,
    pub doc_dir: PathBuf,
}

/// Returns formatted license and third-party notices directly from memory (zero disk writes).
pub fn embedded_license_notices() -> String {
    let mut out = String::new();
    out.push_str("=== THIRD_PARTY_NOTICES.md ===\n");
    out.push_str(EMBEDDED_THIRD_PARTY);
    out.push_str("\n\n=== LICENSE ===\n");
    out.push_str(EMBEDDED_LICENSE);
    out.push_str("\n\n");

    let entries = [
        ("Apache-2.0-DPDFNet.txt", LIC_APACHE_DPDFNET),
        ("MIT-FastEnhancer.txt", LIC_MIT_FASTENHANCER),
        ("MIT-GTCRN.txt", LIC_MIT_GTCRN),
        ("MIT-onnxruntime.txt", LIC_MIT_ORT),
        ("ORT-ThirdPartyNotices.txt", LIC_ORT_TP),
    ];
    for (name, text) in entries {
        out.push_str(&format!("=== licenses/{name} ===\n"));
        out.push_str(text);
        if !text.ends_with('\n') {
            out.push('\n');
        }
        out.push('\n');
    }
    out
}

fn atomic_write_bytes(dest: &Path, data: &[u8]) -> Result<(), String> {
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("failed to create {}: {e}", parent.display()))?;
    }
    if let Ok(meta) = fs::metadata(dest) {
        if meta.len() == data.len() as u64 {
            return Ok(());
        }
    }
    let tmp = dest.with_extension("tmp");
    fs::write(&tmp, data).map_err(|e| format!("failed to write {}: {e}", tmp.display()))?;
    if dest.exists() {
        let _ = fs::remove_file(dest);
    }
    fs::rename(&tmp, dest).map_err(|e| format!("failed to rename {}: {e}", dest.display()))?;
    Ok(())
}

/// Extracts `onnxruntime.dll`, permissive models, and notices into `%LOCALAPPDATA%\ClearSpeechLocal\v<version>\`.
pub fn ensure_extracted() -> Result<ExtractedBundle, String> {
    let base_root = std::env::var_os("LOCALAPPDATA")
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    let root = base_root
        .join("ClearSpeechLocal")
        .join(format!("v{VERSION}"));
    let models_dir = root.join("models");
    let lic_dir = root.join("licenses");
    let ort_lib_path = root.join("onnxruntime.dll");
    let marker = root.join(format!(".ready-{VERSION}"));

    let required_files: [(&PathBuf, usize); 6] = [
        (&ort_lib_path, EMBEDDED_ORT_DLL.len()),
        (&models_dir.join("dpdfnet2_48khz_hr.onnx"), EMBEDDED_DPDFNET2_ONNX.len()),
        (&models_dir.join("dpdfnet2_48khz_hr.meta.json"), EMBEDDED_DPDFNET2_META.len()),
        (&models_dir.join("fastenhancer_s.onnx"), EMBEDDED_FASTENHANCER_S.len()),
        (&models_dir.join("fastenhancer_t.onnx"), EMBEDDED_FASTENHANCER_T.len()),
        (&models_dir.join("gtcrn_simple.onnx"), EMBEDDED_GTCRN.len()),
    ];

    let cache_ok = marker.is_file()
        && required_files
            .iter()
            .all(|(p, sz)| fs::metadata(p).is_ok_and(|m| m.len() == *sz as u64));

    if !cache_ok {
        atomic_write_bytes(&ort_lib_path, EMBEDDED_ORT_DLL)?;
        atomic_write_bytes(&models_dir.join("dpdfnet2_48khz_hr.onnx"), EMBEDDED_DPDFNET2_ONNX)?;
        atomic_write_bytes(&models_dir.join("dpdfnet2_48khz_hr.meta.json"), EMBEDDED_DPDFNET2_META)?;
        atomic_write_bytes(&models_dir.join("fastenhancer_s.onnx"), EMBEDDED_FASTENHANCER_S)?;
        atomic_write_bytes(&models_dir.join("fastenhancer_t.onnx"), EMBEDDED_FASTENHANCER_T)?;
        atomic_write_bytes(&models_dir.join("gtcrn_simple.onnx"), EMBEDDED_GTCRN)?;
        atomic_write_bytes(&root.join("LICENSE"), EMBEDDED_LICENSE.as_bytes())?;
        atomic_write_bytes(&root.join("THIRD_PARTY_NOTICES.md"), EMBEDDED_THIRD_PARTY.as_bytes())?;
        atomic_write_bytes(&lic_dir.join("Apache-2.0-DPDFNet.txt"), LIC_APACHE_DPDFNET.as_bytes())?;
        atomic_write_bytes(&lic_dir.join("MIT-FastEnhancer.txt"), LIC_MIT_FASTENHANCER.as_bytes())?;
        atomic_write_bytes(&lic_dir.join("MIT-GTCRN.txt"), LIC_MIT_GTCRN.as_bytes())?;
        atomic_write_bytes(&lic_dir.join("MIT-onnxruntime.txt"), LIC_MIT_ORT.as_bytes())?;
        atomic_write_bytes(&lic_dir.join("ORT-ThirdPartyNotices.txt"), LIC_ORT_TP.as_bytes())?;
        let _ = fs::write(&marker, VERSION.as_bytes());
    }

    Ok(ExtractedBundle {
        ort_lib_path,
        models_dir,
        doc_dir: root,
    })
}
