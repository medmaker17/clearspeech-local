use std::env;
use std::path::PathBuf;

fn main() {
    println!("cargo:rerun-if-changed=src/ort_shim.c");
    println!("cargo:rerun-if-env-changed=ORT_INCLUDE_DIR");

    let manifest_dir = match env::var_os("CARGO_MANIFEST_DIR") {
        Some(dir) => PathBuf::from(dir),
        None => {
            eprintln!("CARGO_MANIFEST_DIR is not set");
            std::process::exit(1);
        }
    };

    let ort_include_dir = match env::var_os("ORT_INCLUDE_DIR") {
        Some(dir) if !dir.is_empty() => PathBuf::from(dir),
        _ => manifest_dir.join("../../../.native-cache/ort-1.22.0/include"),
    };

    let header_path = ort_include_dir.join("onnxruntime_c_api.h");
    if !header_path.is_file() {
        eprintln!(
            "Missing ONNX Runtime C API header at {}. Run: python3 scripts/fetch_native_deps.py",
            header_path.display()
        );
        std::process::exit(1);
    }

    cc::Build::new()
        .file("src/ort_shim.c")
        .include(&ort_include_dir)
        .warnings(true)
        .compile("clearspeech_ort_shim");

    let target_os = env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    if target_os == "linux" {
        println!("cargo:rustc-link-lib=dl");
    }
}
