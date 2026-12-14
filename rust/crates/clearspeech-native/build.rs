use std::env;

fn main() {
    println!("cargo:rerun-if-changed=src/audio/windows_wasapi_shim.c");

    let target_os = env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    if target_os == "windows" {
        cc::Build::new()
            .file("src/audio/windows_wasapi_shim.c")
            .warnings(true)
            .compile("clearspeech_wasapi_shim");
        println!("cargo:rustc-link-lib=ole32");
        println!("cargo:rustc-link-lib=uuid");
    }
}
