#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Mutex;

use clearspeech_dsp::audio_scene::AudioSceneEngine;
use clearspeech_dsp::auto_leveler::AutoLeveler;
use clearspeech_dsp::clean_speech_guard::CleanSpeechGuard;
use clearspeech_dsp::delay_mix::{safety_peak_limit, DelayCompensatedMixer};
use clearspeech_dsp::dual_mono::DualMonoTracker;
use clearspeech_dsp::fft512::{Fft512, FFT_LEN_512, FREQ_BINS_512};
use clearspeech_dsp::fft960::{Fft960, FFT_LEN_960, FREQ_BINS_960};
use clearspeech_dsp::model_dsp::{DpdfNetDsp, FastEnhancerDsp, GtcrnDsp, StemgenDsp};
use clearspeech_dsp::onnx_meta::DpdfNetMeta;
use clearspeech_dsp::resampler::{Resampler3to1, StreamingStereoResampler};
use clearspeech_dsp::sfx_arbiter::SfxArbiter;
use clearspeech_dsp::{ModelId, NeuralSession};

struct CountingAlloc;

static TRACKING: AtomicBool = AtomicBool::new(false);
static ALLOC_COUNT: AtomicUsize = AtomicUsize::new(0);
static TEST_SERIAL: Mutex<()> = Mutex::new(());

#[allow(unsafe_code)]
unsafe impl GlobalAlloc for CountingAlloc {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        if TRACKING.load(Ordering::Relaxed) {
            ALLOC_COUNT.fetch_add(1, Ordering::Relaxed);
        }
        unsafe { System.alloc(layout) }
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        unsafe { System.dealloc(ptr, layout) }
    }

    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        if TRACKING.load(Ordering::Relaxed) {
            ALLOC_COUNT.fetch_add(1, Ordering::Relaxed);
        }
        unsafe { System.realloc(ptr, layout, new_size) }
    }
}

#[global_allocator]
static GLOBAL: CountingAlloc = CountingAlloc;

fn assert_zero_allocs<F: FnOnce()>(label: &str, f: F) {
    ALLOC_COUNT.store(0, Ordering::SeqCst);
    TRACKING.store(true, Ordering::SeqCst);
    f();
    TRACKING.store(false, Ordering::SeqCst);
    let count = ALLOC_COUNT.load(Ordering::SeqCst);
    assert_eq!(
        count, 0,
        "{label} performed {count} heap allocations on audio path"
    );
}

struct CleanMockSession;
impl NeuralSession for CleanMockSession {
    type Error = ();
    fn run(&mut self, inputs: &[&[f32]], outputs: &mut [&mut [f32]]) -> Result<(), ()> {
        for (inp, out) in inputs.iter().zip(outputs.iter_mut()) {
            let n = inp.len().min(out.len());
            out[..n].copy_from_slice(&inp[..n]);
        }
        Ok(())
    }
}

// Keep the post-filter engaged while the stereo rings wrap and resynchronize.
struct AttenuatingSession;
impl NeuralSession for AttenuatingSession {
    type Error = ();
    fn run(&mut self, inputs: &[&[f32]], outputs: &mut [&mut [f32]]) -> Result<(), ()> {
        CleanMockSession.run(inputs, outputs)?;
        for value in &mut *outputs[0] {
            *value *= 0.4;
        }
        Ok(())
    }
}

struct PoisonMockSession;
impl NeuralSession for PoisonMockSession {
    type Error = ();
    fn run(&mut self, _inputs: &[&[f32]], outputs: &mut [&mut [f32]]) -> Result<(), ()> {
        for out in outputs.iter_mut() {
            for (i, slot) in out.iter_mut().enumerate() {
                *slot = match i % 4 {
                    0 => f32::NAN,
                    1 => f32::INFINITY,
                    2 => f32::NEG_INFINITY,
                    _ => 1e-42_f32,
                };
            }
        }
        Ok(())
    }
}

#[test]
fn zero_allocations_across_500_hops_all_dsp_and_engines() {
    let _serial = TEST_SERIAL.lock().unwrap();
    let mut fft512 = Fft512::new();
    let mut fft960 = Fft960::new();
    let in512 = [0.1_f32; FFT_LEN_512];
    let mut spec512 = [0.0_f32; FREQ_BINS_512 * 2];
    let mut out512 = [0.0_f32; FFT_LEN_512];
    let in960 = [0.1_f32; FFT_LEN_960];
    let mut spec960 = [0.0_f32; FREQ_BINS_960 * 2];
    let mut out960 = [0.0_f32; FFT_LEN_960];

    let mut guard = CleanSpeechGuard::new(48_000);
    let mut scene = AudioSceneEngine::new(48_000);
    let mut arbiter = SfxArbiter::new(48_000);
    let mut leveler = AutoLeveler::new(48_000);
    let mut mixer = DelayCompensatedMixer::new(512, 16_384);
    mixer.set_sample_rate(48_000);
    mixer.set_music_strength(clearspeech_dsp::MusicStrength::Balanced);
    mixer.set_voice_clarity(true);
    mixer.set_audio_scene(Some(AudioSceneEngine::new(48_000)));
    mixer.set_auto_leveler(Some(AutoLeveler::new(48_000)));
    mixer.set_enhanced_auto_dsp(true);
    let mut dual_mono = DualMonoTracker::new(48_000, 2.5);
    let mut res3 = Resampler3to1::new();
    let mut res44 = StreamingStereoResampler::new(48_000, 44_100, 512, 128);

    let meta = DpdfNetMeta {
        state_size: 56436,
        erb_norm_state_size: 481,
        spec_norm_state_size: 96,
        erb_norm_init: vec![-40.0; 481],
        spec_norm_init: vec![0.001; 96],
    };
    let mut dpdf = DpdfNetDsp::new(ModelId::DpdfNetHr, &meta).unwrap();
    dpdf.set_music_strength(clearspeech_dsp::MusicStrength::Balanced);
    let mut fe = FastEnhancerDsp::new(ModelId::FastEnhancerS).unwrap();
    let mut gtcrn = GtcrnDsp::new();
    let mut stemgen = StemgenDsp::new();
    let mut sess = CleanMockSession;

    let stereo = |sign: f32| -> [f32; 480] {
        core::array::from_fn(|i| {
            let phase = core::f32::consts::TAU * i as f32 / 480.0;
            0.1 * (3.0 * phase).sin() + sign * 0.02 * (19.0 * phase).cos()
        })
    };
    let hop480 = stereo(1.0);
    let right480 = stereo(-1.0);
    let quiet480 = [0.001_f32; 480];
    let hop512 = [0.05_f32; 512];
    let hop768 = [0.05_f32; 768];
    let hop256 = [0.05_f32; 256];
    let mut out_l = [0.0_f32; 768];
    let mut out_r = [0.0_f32; 768];
    let mut eng_l = [0.0_f32; 256];
    let mut eng_r = [0.0_f32; 256];

    assert_zero_allocs(
        "500 hops across all DSP primitives and model wrappers",
        || {
            for hop in 0..500 {
                fft512.rfft(&in512, &mut spec512);
                fft512.irfft(&spec512, &mut out512);
                fft960.rfft(&in960, &mut spec960);
                fft960.irfft(&spec960, &mut out960);

                let _ = guard.step_sample(0.1, 0.1, 0.05, 0.05);
                let _ = scene.step_sample(0.1, 0.1, 0.05, 0.05);
                let _ = arbiter.step_sample(0.1, 0.1, 0.05, 0.05);
                let _ = leveler.process_sample_with_mode(0.1, 0.1, 1.0, true, hop % 5 == 0);
                // Exercise enhanced pause gate, wet stereo projection, and stereo transitions
                let (m_in_l, m_in_r, m_wet_l, m_wet_r): (&[f32], &[f32], &[f32], &[f32]) =
                    match hop % 20 {
                        0..=5 => (&hop480, &right480, &hop480, &right480),
                        6..=11 => (&hop480, &right480, &quiet480, &quiet480),
                        12..=15 => (&hop480, &hop480, &hop480, &hop480),
                        _ => (&hop480, &right480, &hop480, &quiet480),
                    };
                mixer.process_block(
                    m_in_l,
                    m_in_r,
                    Some((m_wet_l, m_wet_r)),
                    &mut out_l[..480],
                    &mut out_r[..480],
                    None,
                );
                let _ = dual_mono.step(&hop480, &hop480);

                res3.downsample_3to1(&hop768, &hop768, &mut eng_l, &mut eng_r);
                res3.upsample_1to3(&eng_l, &eng_r, &mut out_l, &mut out_r);
                let _ = res44.process_worklet_hop(
                    &hop512,
                    &hop512,
                    |el, er, ol, or| -> Result<(), ()> {
                        ol.copy_from_slice(el);
                        or.copy_from_slice(er);
                        Ok(())
                    },
                );

                let split = (40..200).contains(&hop) || hop >= 470;
                let mono = dpdf.process_hop(
                    &mut AttenuatingSession,
                    &hop480,
                    if split { &right480 } else { &hop480 },
                    &mut out_l[..480],
                    &mut out_r[..480],
                );
                // Rejoin on the 250th consecutive mono hop after stereo.
                assert_eq!(mono, Ok(hop < 40 || (449..470).contains(&hop)));
                let _ = fe.process_hop(
                    &mut sess,
                    &hop512,
                    &hop512,
                    &mut out_l[..512],
                    &mut out_r[..512],
                );
                let _ = gtcrn.process_hop_48k(&mut sess, &hop768, &hop768, &mut out_l, &mut out_r);
                let _ = stemgen.process_hop(
                    &mut sess,
                    &hop256,
                    &hop256,
                    &mut out_l[..256],
                    &mut out_r[..256],
                );
            }
        },
    );
}

#[test]
fn nan_inf_subnormal_fault_injection_never_latches() {
    let _serial = TEST_SERIAL.lock().unwrap();
    assert_eq!(safety_peak_limit(f32::NAN), 0.0);
    assert_eq!(safety_peak_limit(f32::INFINITY), 0.0);
    assert_eq!(safety_peak_limit(1e-42_f32), 0.0);

    let mut mixer = DelayCompensatedMixer::new(4, 64);
    mixer.set_clean_speech_guard(Some(CleanSpeechGuard::new(48_000)));
    let bad = [f32::NAN, f32::INFINITY, f32::NEG_INFINITY, 1e-42_f32];
    let mut ol = [0.0_f32; 4];
    let mut or = [0.0_f32; 4];
    mixer.process_block(&bad, &bad, Some((&bad, &bad)), &mut ol, &mut or, None);
    assert!(ol.iter().all(|x| x.is_finite()));
    assert!(or.iter().all(|x| x.is_finite()));

    let mut enh_mixer = DelayCompensatedMixer::new(0, 512);
    enh_mixer.set_sample_rate(48_000);
    enh_mixer.set_audio_scene(Some(AudioSceneEngine::new(48_000)));
    enh_mixer.set_auto_leveler(Some(AutoLeveler::new(48_000)));
    enh_mixer.set_music_strength(clearspeech_dsp::MusicStrength::Balanced);
    enh_mixer.set_enhanced_auto_dsp(true);
    let mut ol480 = [0.0_f32; 480];
    let mut or480 = [0.0_f32; 480];
    let mut bad480 = [0.1_f32; 480];
    bad480[0] = f32::NAN;
    bad480[1] = f32::INFINITY;
    bad480[2] = f32::NEG_INFINITY;
    bad480[3] = 1e-42_f32;
    enh_mixer.process_block(
        &bad480,
        &bad480,
        Some((&bad480, &bad480)),
        &mut ol480,
        &mut or480,
        None,
    );
    assert!(ol480.iter().all(|x| x.is_finite()));
    assert!(or480.iter().all(|x| x.is_finite()));

    let meta = DpdfNetMeta {
        state_size: 16,
        erb_norm_state_size: 2,
        spec_norm_state_size: 2,
        erb_norm_init: vec![-1.0, -2.0],
        spec_norm_init: vec![0.5, 0.25],
    };
    let mut dpdf = DpdfNetDsp::new(ModelId::DpdfNetHr, &meta).unwrap();
    let mut fe = FastEnhancerDsp::new(ModelId::FastEnhancerT).unwrap();
    let mut gtcrn = GtcrnDsp::new();
    let mut stemgen = StemgenDsp::new();

    let mut poison = PoisonMockSession;
    let mut clean = CleanMockSession;

    let mut buf_l = [0.1_f32; 768];
    let mut buf_r = [0.1_f32; 768];

    dpdf.process_hop(
        &mut poison,
        &[0.1; 480],
        &[0.1; 480],
        &mut buf_l[..480],
        &mut buf_r[..480],
    )
    .unwrap();
    assert!(buf_l[..480].iter().all(|x| x.is_finite()));
    dpdf.process_hop(
        &mut clean,
        &[0.1; 480],
        &[0.1; 480],
        &mut buf_l[..480],
        &mut buf_r[..480],
    )
    .unwrap();
    assert!(buf_l[..480].iter().all(|x| x.is_finite()));

    fe.process_hop(
        &mut poison,
        &[0.1; 512],
        &[0.1; 512],
        &mut buf_l[..512],
        &mut buf_r[..512],
    )
    .unwrap();
    assert!(buf_l[..512].iter().all(|x| x.is_finite()));

    gtcrn
        .process_hop_48k(
            &mut poison,
            &[0.1; 768],
            &[0.1; 768],
            &mut buf_l,
            &mut buf_r,
        )
        .unwrap();
    assert!(buf_l.iter().all(|x| x.is_finite()));

    stemgen
        .process_hop(
            &mut poison,
            &[0.1; 256],
            &[0.1; 256],
            &mut buf_l[..256],
            &mut buf_r[..256],
        )
        .unwrap();
    assert!(buf_l[..256].iter().all(|x| x.is_finite()));
}
