//! License and third-party notice resolution.
//!
//! Resolves `LICENSE`, `THIRD_PARTY_NOTICES.md`, and `licenses/*` relative to
//! the executable (`../share/doc/clearspeech/`, repo root dev fallback).
//! Never loads `non-commercial` / `stemgen` weights or notices.

use std::fs;
use std::path::{Path, PathBuf};

fn is_forbidden_license_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.contains("stemgen") || lower.contains("non-commercial") || lower.contains("cc-by-nc")
}

fn candidate_doc_roots(exe_dir: Option<&Path>) -> Vec<PathBuf> {
    let mut roots = Vec::new();
    let resolved_exe_dir = exe_dir.map(Path::to_path_buf).or_else(|| {
        std::env::current_exe()
            .ok()
            .and_then(|p| p.parent().map(Path::to_path_buf))
    });

    if let Some(dir) = resolved_exe_dir {
        roots.push(dir.join("../share/doc/clearspeech"));
        roots.push(dir.clone());
        roots.push(dir.join(".."));
        roots.push(dir.join("../.."));
        roots.push(dir.join("../../.."));
    }
    roots.push(PathBuf::from("."));
    roots
}

/// Loads `THIRD_PARTY_NOTICES.md`, `LICENSE`, and permissive `licenses/*` files.
pub fn load_license_notices(exe_dir: Option<&Path>) -> String {
    for base in candidate_doc_roots(exe_dir) {
        let notices_path = base.join("THIRD_PARTY_NOTICES.md");
        if let Ok(notices) = fs::read_to_string(&notices_path) {
            if notices.is_empty() {
                continue;
            }
            let mut out = String::new();
            out.push_str("=== THIRD_PARTY_NOTICES.md ===\n");
            out.push_str(&notices);
            out.push_str("\n\n");

            if let Ok(lic) = fs::read_to_string(base.join("LICENSE")) {
                out.push_str("=== LICENSE ===\n");
                out.push_str(&lic);
                out.push_str("\n\n");
            }

            let lic_dir = base.join("licenses");
            if let Ok(entries) = fs::read_dir(&lic_dir) {
                let mut files: Vec<(String, PathBuf)> = Vec::new();
                for entry in entries.flatten() {
                    let path = entry.path();
                    if !path.is_file() {
                        continue;
                    }
                    let name = entry.file_name().to_string_lossy().into_owned();
                    if is_forbidden_license_name(&name) {
                        continue;
                    }
                    files.push((name, path));
                }
                files.sort_by(|a, b| a.0.cmp(&b.0));
                for (name, path) in files {
                    if let Ok(text) = fs::read_to_string(&path) {
                        out.push_str(&format!("=== licenses/{name} ===\n"));
                        out.push_str(&text);
                        if !text.ends_with('\n') {
                            out.push('\n');
                        }
                        out.push('\n');
                    }
                }
            }
            return out;
        }
    }

    #[cfg(all(target_os = "windows", feature = "embed-windows-bundle"))]
    {
        return crate::windows_bundle::embedded_license_notices();
    }

    #[allow(unreachable_code)]
    {
        "ClearSpeech Local (MIT) - see LICENSE and THIRD_PARTY_NOTICES.md in repository.\n"
            .to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loads_permissive_notices_without_stemgen_files() {
        let repo_root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../..");
        let text = load_license_notices(Some(&repo_root));
        assert!(text.contains("THIRD_PARTY_NOTICES.md"));
        assert!(text.contains("=== LICENSE ==="));
        assert!(text.contains("=== licenses/Apache-2.0-DPDFNet.txt ==="));
        assert!(!text.contains("=== licenses/CC-BY-NC-SA-4.0-StemgenRT-weights.txt ==="));
        assert!(!text.contains("=== licenses/MIT-StemgenRT-code.txt ==="));
        assert!(!text.contains("=== licenses/WEIGHTS-NOTICE-StemgenRT.md ==="));
    }
}
