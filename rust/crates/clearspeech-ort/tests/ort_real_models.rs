use clearspeech_ort::{OrtError, OrtRuntime, OrtSession, TensorSpec};
use std::alloc::{GlobalAlloc, Layout, System};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

struct CountingAllocator;

static COUNT_ALLOCS: AtomicBool = AtomicBool::new(false);
static ALLOC_COUNT: AtomicUsize = AtomicUsize::new(0);

// SAFETY: Delegates directly to `std::alloc::System` and only updates atomic counters.
unsafe impl GlobalAlloc for CountingAllocator {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        if COUNT_ALLOCS.load(Ordering::Relaxed) {
            ALLOC_COUNT.fetch_add(1, Ordering::Relaxed);
        }
        // SAFETY: Same invariants as `System::alloc`.
        unsafe { System.alloc(layout) }
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        // SAFETY: Same invariants as `System::dealloc`.
        unsafe { System.dealloc(ptr, layout) }
    }

    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        if COUNT_ALLOCS.load(Ordering::Relaxed) {
            ALLOC_COUNT.fetch_add(1, Ordering::Relaxed);
        }
        // SAFETY: Same invariants as `System::realloc`.
        unsafe { System.realloc(ptr, layout, new_size) }
    }
}

#[global_allocator]
static GLOBAL: CountingAllocator = CountingAllocator;

fn repo_root() -> PathBuf {
    if let Some(root) = std::env::var_os("CLEARSPEECH_REPO_ROOT") {
        if !root.is_empty() {
            return PathBuf::from(root);
        }
    }
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../..")
}

fn load_runtime() -> Result<OrtRuntime, Box<dyn std::error::Error>> {
    let so_path = repo_root().join(".native-cache/ort-1.22.0/linux-x64/libonnxruntime.so");
    Ok(OrtRuntime::new(&so_path)?)
}

fn load_model(filename: &str) -> Result<Vec<u8>, Box<dyn std::error::Error>> {
    let path = repo_root().join("models/permissive").join(filename);
    Ok(std::fs::read(&path)?)
}

fn run_smoke_hops(
    rt: &OrtRuntime,
    model_file: &str,
    in_specs: &[(&str, &[i64])],
    out_specs: &[(&str, &[i64])],
    hops: usize,
    measure_zero_alloc: bool,
) -> Result<(), Box<dyn std::error::Error>> {
    let model_bytes = load_model(model_file)?;
    let inputs_meta: Vec<TensorSpec> = in_specs
        .iter()
        .map(|(n, s)| TensorSpec::new(*n, s.to_vec()))
        .collect::<Result<Vec<_>, _>>()?;
    let outputs_meta: Vec<TensorSpec> = out_specs
        .iter()
        .map(|(n, s)| TensorSpec::new(*n, s.to_vec()))
        .collect::<Result<Vec<_>, _>>()?;

    let mut sess: OrtSession = rt.new_session(&model_bytes, &inputs_meta, &outputs_meta)?;

    let mut in_bufs: Vec<Vec<f32>> = inputs_meta
        .iter()
        .map(|s| vec![0.0_f32; s.num_elems])
        .collect();
    let mut out_bufs: Vec<Vec<f32>> = outputs_meta
        .iter()
        .map(|s| vec![0.0_f32; s.num_elems])
        .collect();

    // Seed primary audio/spectrum tensor with non-zero finite values.
    for (i, v) in in_bufs[0].iter_mut().enumerate() {
        *v = ((i as f32) * 0.013).sin() * 0.05;
    }

    if measure_zero_alloc {
        // Warmup 1 hop so any lazy internal ORT state is initialized.
        let in_refs: Vec<&[f32]> = in_bufs.iter().map(Vec::as_slice).collect();
        let mut out_refs: Vec<&mut [f32]> = out_bufs.iter_mut().map(Vec::as_mut_slice).collect();
        sess.run_f32(&in_refs, &mut out_refs)?;

        ALLOC_COUNT.store(0, Ordering::SeqCst);
        COUNT_ALLOCS.store(true, Ordering::SeqCst);
        for _ in 0..hops {
            let in_refs: [&[f32]; 6] = [
                in_bufs[0].as_slice(),
                in_bufs[1].as_slice(),
                in_bufs[2].as_slice(),
                in_bufs[3].as_slice(),
                in_bufs[4].as_slice(),
                in_bufs[5].as_slice(),
            ];
            let [o0, o1, o2, o3, o4, o5] = out_bufs.as_mut_slice() else {
                unreachable!();
            };
            let mut out_refs: [&mut [f32]; 6] = [
                o0.as_mut_slice(),
                o1.as_mut_slice(),
                o2.as_mut_slice(),
                o3.as_mut_slice(),
                o4.as_mut_slice(),
                o5.as_mut_slice(),
            ];
            sess.run_f32(&in_refs, &mut out_refs)?;
            for c in 1..6 {
                in_bufs[c].copy_from_slice(&out_bufs[c]);
            }
        }
        COUNT_ALLOCS.store(false, Ordering::SeqCst);
        let allocs = ALLOC_COUNT.load(Ordering::SeqCst);
        assert_eq!(
            allocs, 0,
            "{model_file} incurred {allocs} Rust heap allocations over {hops} hops"
        );
    } else {
        for _ in 0..hops {
            let in_refs: Vec<&[f32]> = in_bufs.iter().map(Vec::as_slice).collect();
            let mut out_refs: Vec<&mut [f32]> =
                out_bufs.iter_mut().map(Vec::as_mut_slice).collect();
            sess.run_f32(&in_refs, &mut out_refs)?;
            for c in 1..in_bufs.len() {
                in_bufs[c].copy_from_slice(&out_bufs[c]);
            }
        }
    }

    for (idx, buf) in out_bufs.iter().enumerate() {
        assert!(
            buf.iter().all(|v| v.is_finite()),
            "{model_file} output[{idx}] produced non-finite value"
        );
    }

    Ok(())
}

#[test]
fn real_models_run_and_produce_finite_outputs() -> Result<(), Box<dyn std::error::Error>> {
    let rt = load_runtime()?;

    run_smoke_hops(
        &rt,
        "dpdfnet2_48khz_hr.onnx",
        &[("spec", &[1, 1, 481, 2]), ("state_in", &[56436])],
        &[("spec_e", &[1, 1, 481, 2]), ("state_out", &[56436])],
        5,
        false,
    )?;

    run_smoke_hops(
        &rt,
        "fastenhancer_s.onnx",
        &[
            ("wav_in", &[1, 512]),
            ("cache_in_0", &[1, 512]),
            ("cache_in_1", &[1, 512]),
            ("cache_in_2", &[1, 48, 48]),
            ("cache_in_3", &[1, 48, 48]),
            ("cache_in_4", &[1, 48, 48]),
        ],
        &[
            ("wav_out", &[1, 512]),
            ("cache_out_0", &[1, 512]),
            ("cache_out_1", &[1, 512]),
            ("cache_out_2", &[1, 48, 48]),
            ("cache_out_3", &[1, 48, 48]),
            ("cache_out_4", &[1, 48, 48]),
        ],
        200,
        true,
    )?;

    run_smoke_hops(
        &rt,
        "fastenhancer_t.onnx",
        &[
            ("wav_in", &[1, 512]),
            ("cache_in_0", &[1, 512]),
            ("cache_in_1", &[1, 512]),
            ("cache_in_2", &[1, 24, 20]),
            ("cache_in_3", &[1, 24, 20]),
        ],
        &[
            ("wav_out", &[1, 512]),
            ("cache_out_0", &[1, 512]),
            ("cache_out_1", &[1, 512]),
            ("cache_out_2", &[1, 24, 20]),
            ("cache_out_3", &[1, 24, 20]),
        ],
        5,
        false,
    )?;

    run_smoke_hops(
        &rt,
        "gtcrn_simple.onnx",
        &[
            ("mix", &[1, 257, 1, 2]),
            ("conv_cache", &[2, 1, 16, 16, 33]),
            ("tra_cache", &[2, 3, 1, 1, 16]),
            ("inter_cache", &[2, 1, 33, 16]),
        ],
        &[
            ("enh", &[1, 257, 1, 2]),
            ("conv_cache_out", &[2, 1, 16, 16, 33]),
            ("tra_cache_out", &[2, 3, 1, 1, 16]),
            ("inter_cache_out", &[2, 1, 33, 16]),
        ],
        5,
        false,
    )?;

    Ok(())
}

#[test]
fn rejects_mismatched_slice_lengths_and_corrupt_models() -> Result<(), Box<dyn std::error::Error>> {
    let rt = load_runtime()?;
    let model_bytes = load_model("fastenhancer_t.onnx")?;

    let in_specs = vec![
        TensorSpec::new("wav_in", vec![1, 512])?,
        TensorSpec::new("cache_in_0", vec![1, 512])?,
        TensorSpec::new("cache_in_1", vec![1, 512])?,
        TensorSpec::new("cache_in_2", vec![1, 24, 20])?,
        TensorSpec::new("cache_in_3", vec![1, 24, 20])?,
    ];
    let out_specs = vec![
        TensorSpec::new("wav_out", vec![1, 512])?,
        TensorSpec::new("cache_out_0", vec![1, 512])?,
        TensorSpec::new("cache_out_1", vec![1, 512])?,
        TensorSpec::new("cache_out_2", vec![1, 24, 20])?,
        TensorSpec::new("cache_out_3", vec![1, 24, 20])?,
    ];

    let mut sess = rt.new_session(&model_bytes, &in_specs, &out_specs)?;

    let short_wav = vec![0.0_f32; 511];
    let c512 = vec![0.0_f32; 512];
    let c480 = vec![0.0_f32; 480];
    let mut o0 = vec![0.0_f32; 512];
    let mut o1 = vec![0.0_f32; 512];
    let mut o2 = vec![0.0_f32; 512];
    let mut o3 = vec![0.0_f32; 480];
    let mut o4 = vec![0.0_f32; 480];

    let err_in = sess.run_f32(
        &[&short_wav, &c512, &c512, &c480, &c480],
        &mut [&mut o0, &mut o1, &mut o2, &mut o3, &mut o4],
    );
    assert!(matches!(
        err_in,
        Err(OrtError::LengthMismatch {
            kind: "input",
            index: 0,
            expected: 512,
            actual: 511,
            ..
        })
    ));

    let wav_ok = vec![0.0_f32; 512];
    let mut short_out = vec![0.0_f32; 100];
    let err_out = sess.run_f32(
        &[&wav_ok, &c512, &c512, &c480, &c480],
        &mut [&mut short_out, &mut o1, &mut o2, &mut o3, &mut o4],
    );
    assert!(matches!(
        err_out,
        Err(OrtError::LengthMismatch {
            kind: "output",
            index: 0,
            expected: 512,
            actual: 100,
            ..
        })
    ));

    let corrupt = b"not a valid onnx protobuf";
    let err_corrupt = rt.new_session(corrupt, &in_specs, &out_specs);
    assert!(matches!(err_corrupt, Err(OrtError::Runtime(_))));

    Ok(())
}
