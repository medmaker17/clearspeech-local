#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

mod common;

use clearspeech_dsp::audio_scene::AudioSceneEngine;
use clearspeech_dsp::clean_speech_guard::CleanSpeechGuard;
use clearspeech_dsp::delay_mix::{safety_peak_limit, BlockAudioMetrics, DelayCompensatedMixer};
use clearspeech_dsp::dual_mono::DualMonoTracker;
use clearspeech_dsp::fft512::{Fft512, FFT_LEN_512, FREQ_BINS_512};
use clearspeech_dsp::fft960::{Fft960, FFT_LEN_960, FREQ_BINS_960};
use clearspeech_dsp::model_dsp::{DpdfNetDsp, FastEnhancerDsp, GtcrnDsp, StemgenDsp};
use clearspeech_dsp::onnx_meta::{extract_dpdfnet_meta, DpdfNetMeta, OnnxMetaError};
use clearspeech_dsp::resampler::{Resampler3to1, StreamingStereoResampler};
use clearspeech_dsp::window::{sqrt_hann_window_512, vorbis_window_960};
use clearspeech_dsp::{ModelId, ModelLicense, NeuralSession};
use common::{parse_json, JsonVal};
use core::f64::consts::PI;

fn load_golden() -> JsonVal {
    let raw = include_str!("fixtures/dsp_golden.json");
    parse_json(raw)
}

fn max_abs_diff_f32(a: &[f32], b: &[f32]) -> f32 {
    assert_eq!(a.len(), b.len());
    a.iter()
        .zip(b.iter())
        .map(|(x, y)| (x - y).abs())
        .fold(0.0_f32, f32::max)
}

fn max_abs_diff_f64(a: &[f64], b: &[f64]) -> f64 {
    assert_eq!(a.len(), b.len());
    a.iter()
        .zip(b.iter())
        .map(|(x, y)| (x - y).abs())
        .fold(0.0_f64, f64::max)
}

fn make_clean_speech(total_samples: usize, sr: u32, amp: f32) -> Vec<f32> {
    let mut x = vec![0.0_f32; total_samples];
    let period = (0.36 * sr as f64).round() as usize;
    let active = (0.22 * sr as f64).round() as usize;
    for (i, slot) in x.iter_mut().enumerate() {
        let pos = i % period;
        if pos < active {
            let env = (PI * pos as f64 / active as f64).sin();
            *slot = (amp as f64
                * env
                * (0.7 * (2.0 * PI * 180.0 * i as f64 / sr as f64).sin()
                    + 0.3 * (2.0 * PI * 420.0 * i as f64 / sr as f64).sin()))
                as f32;
        }
    }
    x
}

fn make_music_bed(total_samples: usize, sr: u32, amp: f32) -> Vec<f32> {
    let mut x = vec![0.0_f32; total_samples];
    for (i, slot) in x.iter_mut().enumerate() {
        *slot = (amp as f64
            * (0.5 * (2.0 * PI * 95.0 * i as f64 / sr as f64).sin()
                + 0.3 * (2.0 * PI * 261.6 * i as f64 / sr as f64).sin()
                + 0.2 * (2.0 * PI * 392.0 * i as f64 / sr as f64).sin())) as f32;
    }
    x
}

fn run_guard_hops(dry: &[f32], wet: &[f32], sr: u32) -> Vec<f64> {
    let mut guard = CleanSpeechGuard::new(sr);
    let hop_samples = (sr as f64 * 0.01).round().max(128.0) as usize;
    let mut gates = Vec::new();
    let mut accum = 0;
    for (&d, &w) in dry.iter().zip(wet.iter()) {
        let _ = guard.step_sample(d, d, w, w);
        accum += 1;
        if accum >= hop_samples {
            accum = 0;
            gates.push(guard.get_gate());
        }
    }
    gates
}

#[test]
fn model_specs_and_licenses_match_catalog() {
    assert_eq!(ModelId::DpdfNetHr.spec().algorithmic_delay_samples, 2400);
    assert_eq!(ModelId::DpdfNet8Hr.spec().algorithmic_delay_samples, 2400);
    assert_eq!(ModelId::FastEnhancerS.spec().algorithmic_delay_samples, 512);
    assert_eq!(ModelId::FastEnhancerT.spec().algorithmic_delay_samples, 512);
    assert_eq!(ModelId::FastEnhancerM.spec().algorithmic_delay_samples, 704);
    assert_eq!(ModelId::Gtcrn.spec().algorithmic_delay_samples, 816);
    assert_eq!(ModelId::StemgenRt.spec().algorithmic_delay_samples, 128);
    assert_eq!(ModelId::StemgenRt.spec().sample_rate, 44_100);
    assert_eq!(
        ModelId::StemgenRt.spec().license,
        ModelLicense::NonCommercialOptIn
    );
    assert_eq!(ModelId::DpdfNetHr.spec().license, ModelLicense::Permissive);
}

#[test]
fn windows_match_ts_golden_and_cola() {
    let g = load_golden();
    let w_v = vorbis_window_960();
    let w_h = sqrt_hann_window_512();
    let ref_v = g.get("windows").get("vorbis960").to_f32_vec();
    let ref_h = g.get("windows").get("sqrtHann512").to_f32_vec();
    assert!(max_abs_diff_f32(&w_v, &ref_v) <= 1e-6);
    assert!(max_abs_diff_f32(&w_h, &ref_h) <= 1e-6);

    for i in 0..480 {
        let s = w_v[i] * w_v[i] + w_v[i + 480] * w_v[i + 480];
        assert!((s - 1.0).abs() < 1e-6);
    }
    for i in 0..256 {
        let s = w_h[i] * w_h[i] + w_h[i + 256] * w_h[i + 256];
        assert!((s - 1.0).abs() < 1e-6);
    }
}

#[test]
fn fft512_matches_ts_golden() {
    let g = load_golden();
    let fg = g.get("fft512");
    let input_vec = fg.get("input").to_f32_vec();
    let ref_spec = fg.get("specRi").to_f32_vec();
    let ref_recon = fg.get("recon").to_f32_vec();

    let mut input = [0.0_f32; FFT_LEN_512];
    input.copy_from_slice(&input_vec);

    let mut fft = Fft512::new();
    let mut spec = [0.0_f32; FREQ_BINS_512 * 2];
    let mut recon = [0.0_f32; FFT_LEN_512];
    fft.rfft(&input, &mut spec);
    fft.irfft(&spec, &mut recon);

    assert!(max_abs_diff_f32(&spec, &ref_spec) <= 1e-5);
    assert!(max_abs_diff_f32(&recon, &ref_recon) <= 1e-5);
    assert!(max_abs_diff_f32(&input, &recon) <= 1e-5);
}

#[test]
fn fft960_matches_ts_golden() {
    let g = load_golden();
    let fg = g.get("fft960");
    let input_vec = fg.get("input").to_f32_vec();
    let ref_spec = fg.get("specRi").to_f32_vec();
    let ref_recon = fg.get("recon").to_f32_vec();

    let mut input = [0.0_f32; FFT_LEN_960];
    input.copy_from_slice(&input_vec);

    let mut fft = Fft960::new();
    let mut spec = [0.0_f32; FREQ_BINS_960 * 2];
    let mut recon = [0.0_f32; FFT_LEN_960];
    fft.rfft(&input, &mut spec);
    fft.irfft(&spec, &mut recon);

    assert!(max_abs_diff_f32(&spec, &ref_spec) <= 2e-5);
    assert!(max_abs_diff_f32(&recon, &ref_recon) <= 2e-5);
    assert!(max_abs_diff_f32(&input, &recon) <= 1e-5);
}

#[test]
fn clean_speech_guard_matches_ts_golden_all_scenarios() {
    let g = load_golden();
    let csg = g.get("cleanSpeechGuard");
    let sr = 48_000_u32;

    // 1. Warmup digital silence (100ms) -> music (1.5s)
    let n_warm = (sr as f64 * 1.6).round() as usize;
    let mut dry_warm = vec![0.0_f32; n_warm];
    let music_warm = make_music_bed(n_warm - 4800, sr, 0.18);
    dry_warm[4800..].copy_from_slice(&music_warm);
    let gates_warm = run_guard_hops(&dry_warm, &vec![0.0_f32; n_warm], sr);
    assert!(
        max_abs_diff_f64(
            &gates_warm,
            &csg.get("warmupSilenceThenMusicGates").to_f64_vec()
        ) <= 1e-6
    );

    // 2. Clean speech with collapsed syllables
    let n_sp = (sr * 2) as usize;
    let dry_sp = make_clean_speech(n_sp, sr, 0.25);
    let mut wet_sp = dry_sp.clone();
    let period = (0.36 * sr as f64).round() as usize;
    let lo = (0.06 * sr as f64).round() as usize;
    let hi = (0.14 * sr as f64).round() as usize;
    for (i, w) in wet_sp.iter_mut().enumerate() {
        let pos = i % period;
        if pos >= lo && pos < hi {
            *w = 0.0;
        }
    }
    let gates_sp = run_guard_hops(&dry_sp, &wet_sp, sr);
    assert!(
        max_abs_diff_f64(
            &gates_sp,
            &csg.get("cleanSpeechCollapsedGates").to_f64_vec()
        ) <= 1e-6
    );

    // 3. Continuous music
    let dry_mus = make_music_bed(n_sp, sr, 0.18);
    let gates_mus = run_guard_hops(&dry_mus, &vec![0.0_f32; n_sp], sr);
    assert!(max_abs_diff_f64(&gates_mus, &csg.get("continuousMusicGates").to_f64_vec()) <= 1e-6);

    // 4. Mixed 0 dB, +10 dB, +20 dB
    let sp2 = make_clean_speech(n_sp, sr, 0.25);
    let m0 = make_music_bed(n_sp, sr, 0.25);
    let m10 = make_music_bed(n_sp, sr, (0.25 / 10.0_f64.sqrt()) as f32);
    let m20 = make_music_bed(n_sp, sr, 0.025);
    let dry0: Vec<f32> = sp2.iter().zip(m0.iter()).map(|(a, b)| a + b).collect();
    let dry10: Vec<f32> = sp2.iter().zip(m10.iter()).map(|(a, b)| a + b).collect();
    let dry20: Vec<f32> = sp2.iter().zip(m20.iter()).map(|(a, b)| a + b).collect();
    assert!(
        max_abs_diff_f64(
            &run_guard_hops(&dry0, &sp2, sr),
            &csg.get("mixed0DbGates").to_f64_vec()
        ) <= 1e-6
    );
    assert!(
        max_abs_diff_f64(
            &run_guard_hops(&dry10, &sp2, sr),
            &csg.get("mixedPlus10DbGates").to_f64_vec()
        ) <= 1e-6
    );
    assert!(
        max_abs_diff_f64(
            &run_guard_hops(&dry20, &sp2, sr),
            &csg.get("mixedPlus20DbGates").to_f64_vec()
        ) <= 1e-6
    );

    // 5. Post-music -> silence -> clean speech transition
    let seg_m = make_music_bed(sr as usize, sr, 0.18);
    let seg_z = vec![0.0_f32; (sr as f64 * 0.5).round() as usize];
    let seg_s = make_clean_speech(n_sp, sr, 0.25);
    let mut dry_tr = Vec::with_capacity(seg_m.len() + seg_z.len() + seg_s.len());
    dry_tr.extend_from_slice(&seg_m);
    dry_tr.extend_from_slice(&seg_z);
    dry_tr.extend_from_slice(&seg_s);
    let mut wet_tr = vec![0.0_f32; seg_m.len() + seg_z.len()];
    for (i, &s) in seg_s.iter().enumerate() {
        let pos = i % period;
        wet_tr.push(if pos >= lo && pos < hi { 0.0 } else { s });
    }
    let gates_tr = run_guard_hops(&dry_tr, &wet_tr, sr);
    assert!(
        max_abs_diff_f64(
            &gates_tr,
            &csg.get("postMusicSilenceTransitionGates").to_f64_vec()
        ) <= 1e-6
    );
}

#[test]
fn delay_mix_matches_ts_golden_and_bit_exact_bypass() {
    let g = load_golden();
    let dm = g.get("delayMix");

    let mut mixer = DelayCompensatedMixer::new(128, 2048);
    let mut in_l = [0.0_f32; 256];
    let mut in_r = [0.0_f32; 256];
    let mut wet_l = [0.0_f32; 256];
    let mut wet_r = [0.0_f32; 256];
    for i in 0..256 {
        in_l[i] = ((2.0 * PI * 440.0 * i as f64) / 48000.0).sin() as f32 * 0.5;
        in_r[i] = ((2.0 * PI * 660.0 * i as f64) / 48000.0).cos() as f32 * 0.4;
        wet_l[i] = ((2.0 * PI * 1000.0 * i as f64) / 48000.0).sin() as f32 * 0.3;
        wet_r[i] = wet_l[i];
    }
    let mut out_l1 = [0.0_f32; 256];
    let mut out_r1 = [0.0_f32; 256];
    let mut metrics = BlockAudioMetrics::default();
    mixer.set_wet_mix(0.75);
    mixer.process_block(
        &in_l,
        &in_r,
        Some((&wet_l, &wet_r)),
        &mut out_l1,
        &mut out_r1,
        Some(&mut metrics),
    );

    mixer.set_bypass(true);
    let mut out_l2 = [0.0_f32; 256];
    let mut out_r2 = [0.0_f32; 256];
    mixer.process_block(
        &in_l,
        &in_r,
        Some((&wet_l, &wet_r)),
        &mut out_l2,
        &mut out_r2,
        Some(&mut metrics),
    );

    assert!(max_abs_diff_f32(&out_l1, &dm.get("outL1").to_f32_vec()) <= 1e-6);
    assert!(max_abs_diff_f32(&out_r1, &dm.get("outR1").to_f32_vec()) <= 1e-6);
    assert!(max_abs_diff_f32(&out_l2, &dm.get("outL2").to_f32_vec()) <= 1e-6);
    assert!(max_abs_diff_f32(&out_r2, &dm.get("outR2").to_f32_vec()) <= 1e-6);

    // Steady-state bypass must be bit-exact 0.0 diff to delayed dry
    let mut out_l3 = [0.0_f32; 256];
    let mut out_r3 = [0.0_f32; 256];
    let mut steady = BlockAudioMetrics::default();
    mixer.process_block(
        &in_l,
        &in_r,
        Some((&wet_l, &wet_r)),
        &mut out_l3,
        &mut out_r3,
        Some(&mut steady),
    );
    assert_eq!(steady.sum_diff_sq, 0.0);
    assert_eq!(mixer.delay_samples(), 128);

    let mg = dm.get("metrics");
    assert!((metrics.sum_in_sq - mg.get("sumInSq").as_f64()).abs() <= 1e-6);
    assert!((metrics.sum_out_sq - mg.get("sumOutSq").as_f64()).abs() <= 1e-6);
    assert!((metrics.sum_diff_sq - mg.get("sumDiffSq").as_f64()).abs() <= 1e-6);

    let lim_in = dm.get("limitInputs").to_f32_vec();
    let lim_out = dm.get("limitOutputs").to_f32_vec();
    for (x, expected) in lim_in.iter().zip(lim_out.iter()) {
        assert!((safety_peak_limit(*x) - expected).abs() <= 1e-6);
    }
}

#[test]
fn dual_mono_matches_ts_golden() {
    let g = load_golden();
    let expected = g.get("dualMono").get("decisions").as_arr();

    let mut tracker = DualMonoTracker::new(48_000, 2.5);
    let mono_l = [0.25_f32; 480];
    let mono_r = [0.25_f32; 480];
    let stereo_r = [-0.25_f32; 480];

    let mut actual = Vec::new();
    for _ in 0..2 {
        let d = tracker.step(&mono_l, &mono_r);
        actual.push((d.run_right, d.sync_right_from_left));
    }
    for _ in 0..3 {
        let d = tracker.step(&mono_l, &stereo_r);
        actual.push((d.run_right, d.sync_right_from_left));
    }
    for _ in 0..252 {
        let d = tracker.step(&mono_l, &mono_r);
        actual.push((d.run_right, d.sync_right_from_left));
    }

    assert_eq!(actual.len(), expected.len());
    for (i, (act, exp)) in actual.iter().zip(expected.iter()).enumerate() {
        let arr = exp.as_arr();
        assert_eq!(act.0, arr[0].as_bool(), "run_right mismatch at {i}");
        assert_eq!(act.1, arr[1].as_bool(), "sync mismatch at {i}");
    }
}

#[test]
fn resampler_3to1_and_44k_match_ts_golden() {
    let g = load_golden();
    let rg = g.get("resampler");

    let mut res3 = StreamingStereoResampler::new(48_000, 16_000, 768, 256);
    assert_eq!(res3.additional_delay_samples_at_context_rate(), 48);
    let mut imp_out = Vec::new();
    for b in 0..3 {
        let mut il = [0.0_f32; 768];
        let ir = [0.0_f32; 768];
        if b == 0 {
            il[100] = 1.0;
        }
        let (ol, _) = res3
            .process_worklet_hop(&il, &ir, |el, er, out_l, out_r| -> Result<(), ()> {
                out_l.copy_from_slice(el);
                out_r.copy_from_slice(er);
                Ok(())
            })
            .unwrap();
        imp_out.extend_from_slice(ol);
    }
    let ref_imp = rg.get("threeToOneImpulseOut").to_f32_vec();
    assert!(max_abs_diff_f32(&imp_out, &ref_imp) <= 1e-6);

    // Peak of impulse response is at 100 + 48 = 148
    let peak_idx = imp_out
        .iter()
        .enumerate()
        .max_by(|a, b| a.1.total_cmp(b.1))
        .unwrap()
        .0;
    assert_eq!(peak_idx, 148);

    // Standalone Resampler3to1 matches 48-sample group delay
    let r3 = Resampler3to1::new();
    assert_eq!(r3.delay_samples_48k(), 48);

    // Rational 48 kHz <-> 44.1 kHz parity
    let mut res44 = StreamingStereoResampler::new(48_000, 44_100, 512, 128);
    assert_eq!(
        res44.additional_delay_samples_at_context_rate(),
        rg.get("rational44kDelayEstimate").as_f64() as usize
    );
    let mut out44 = Vec::new();
    for b in 0..8 {
        let mut il = [0.0_f32; 512];
        let mut ir = [0.0_f32; 512];
        for i in 0..512 {
            let s = 0.4 * ((2.0 * PI * 440.0 * (b * 512 + i) as f64) / 48_000.0).sin() as f32;
            il[i] = s;
            ir[i] = s;
        }
        let (ol, _) = res44
            .process_worklet_hop(&il, &ir, |el, er, out_l, out_r| -> Result<(), ()> {
                out_l.copy_from_slice(el);
                out_r.copy_from_slice(er);
                Ok(())
            })
            .unwrap();
        out44.extend_from_slice(ol);
    }
    assert!(max_abs_diff_f32(&out44, &rg.get("rational44kOut").to_f32_vec()) <= 1e-5);
}

fn encode_varint(mut v: u64, out: &mut Vec<u8>) {
    loop {
        let byte = (v & 0x7f) as u8;
        v >>= 7;
        if v == 0 {
            out.push(byte);
            break;
        }
        out.push(byte | 0x80);
    }
}

fn encode_len_field(field_num: u64, payload: &[u8], out: &mut Vec<u8>) {
    encode_varint((field_num << 3) | 2, out);
    encode_varint(payload.len() as u64, out);
    out.extend_from_slice(payload);
}

#[test]
fn onnx_meta_parses_synthetic_and_rejects_malformed() {
    let mut proto = Vec::new();
    let entries = [
        ("state_size", "56436"),
        ("erb_norm_state_size", "2"),
        ("spec_norm_state_size", "2"),
        ("erb_norm_init", "-32.5,-34.8"),
        ("spec_norm_init", "0.004,0.002"),
    ];
    for (k, v) in entries {
        let mut entry = Vec::new();
        encode_len_field(1, k.as_bytes(), &mut entry);
        encode_len_field(2, v.as_bytes(), &mut entry);
        encode_len_field(14, &entry, &mut proto);
    }
    let meta = extract_dpdfnet_meta(&proto).unwrap();
    assert_eq!(meta.state_size, 56436);
    assert_eq!(meta.erb_norm_state_size, 2);
    assert_eq!(meta.spec_norm_state_size, 2);
    assert_eq!(meta.erb_norm_init, vec![-32.5, -34.8]);
    assert_eq!(meta.spec_norm_init, vec![0.004, 0.002]);

    assert_eq!(
        extract_dpdfnet_meta(&[]),
        Err(OnnxMetaError::MetadataMissing)
    );
    // Truncated length-delimited field
    assert!(extract_dpdfnet_meta(&[0x72, 0x7f, 0x01]).is_err());
    // Overlong varint
    assert_eq!(
        extract_dpdfnet_meta(&[0x80; 12]),
        Err(OnnxMetaError::InvalidVarint)
    );
}

struct IdentityMockSession;
impl NeuralSession for IdentityMockSession {
    type Error = ();
    fn run(&mut self, inputs: &[&[f32]], outputs: &mut [&mut [f32]]) -> Result<(), ()> {
        for (inp, out) in inputs.iter().zip(outputs.iter_mut()) {
            let n = inp.len().min(out.len());
            out[..n].copy_from_slice(&inp[..n]);
        }
        Ok(())
    }
}

#[test]
fn model_dsp_wrappers_identity_and_preroll() {
    let meta = DpdfNetMeta {
        state_size: 16,
        erb_norm_state_size: 2,
        spec_norm_state_size: 2,
        erb_norm_init: vec![-1.0, -2.0],
        spec_norm_init: vec![0.5, 0.25],
    };
    let mut dpdf = DpdfNetDsp::new(ModelId::DpdfNetHr, &meta).unwrap();
    let mut sess = IdentityMockSession;
    let in_l = [0.02_f32; 480];
    let in_r = [0.02_f32; 480];
    let mut out_l = [0.0_f32; 480];
    let mut out_r = [0.0_f32; 480];
    for _ in 0..12 {
        let dedup = dpdf
            .process_hop(&mut sess, &in_l, &in_r, &mut out_l, &mut out_r)
            .unwrap();
        assert!(dedup);
    }

    let mut fe = FastEnhancerDsp::new(ModelId::FastEnhancerM).unwrap();
    let mut fe_out_l = [0.0_f32; 320];
    let mut fe_out_r = [0.0_f32; 320];
    assert!(fe
        .process_hop(
            &mut sess,
            &[0.1_f32; 320],
            &[0.1_f32; 320],
            &mut fe_out_l,
            &mut fe_out_r
        )
        .unwrap());

    let mut gt = GtcrnDsp::new();
    assert_eq!(gt.delay_samples_48k(), 816);
    let mut gt_out_l = [0.0_f32; 768];
    let mut gt_out_r = [0.0_f32; 768];
    assert!(gt
        .process_hop_48k(
            &mut sess,
            &[0.1_f32; 768],
            &[0.1_f32; 768],
            &mut gt_out_l,
            &mut gt_out_r
        )
        .unwrap());

    let mut sg = StemgenDsp::new();
    let mut sg_out_l = [1.0_f32; 256];
    let mut sg_out_r = [1.0_f32; 256];
    sg.process_hop(
        &mut sess,
        &[0.2_f32; 256],
        &[0.3_f32; 256],
        &mut sg_out_l,
        &mut sg_out_r,
    )
    .unwrap();
    // First 128-sample sub-hop is zeroed preroll
    assert!(sg_out_l[..128].iter().all(|&x| x == 0.0));
    assert!(sg_out_r[..128].iter().all(|&x| x == 0.0));
}

#[test]
fn audio_scene_matches_ts_golden() {
    use clearspeech_dsp::audio_scene::AudioSceneState;
    let sr = 48_000_usize;
    let mut eng = AudioSceneEngine::new(sr as u32);
    let mut states = Vec::with_capacity(180);

    for h in 0..180_usize {
        for i in 0..480_usize {
            let idx = h * 480 + i;
            let (d, w) = if (5..125).contains(&h) {
                let syll =
                    0.2 + 0.8 * ((2.0 * PI * 3.0 * (idx as f64) / (sr as f64)).sin()).max(0.0);
                let dv =
                    (0.18 * syll * (2.0 * PI * 190.0 * (idx as f64) / (sr as f64)).sin()) as f32;
                (dv, dv * 0.99_f32)
            } else if (125..155).contains(&h) {
                let dv = (0.30 * (2.0 * PI * 330.0 * (idx as f64) / (sr as f64)).sin()) as f32;
                (dv, 0.0_f32)
            } else {
                (0.0_f32, 0.0_f32)
            };
            eng.step_sample(d, d, w, w);
        }
        states.push(eng.state());
    }
    assert_eq!(states[0], AudioSceneState::WarmupSync);
    assert!(
        states[60..120].contains(&AudioSceneState::CleanSpeechPassthrough)
            || states[60..120].contains(&AudioSceneState::SingingOrChant)
    );
    assert!(states[125..155].contains(&AudioSceneState::MusicOnsetFastAttack));
    assert!(states[135..155].contains(&AudioSceneState::MusicOnlySuppress));
    assert!(states[156..180].contains(&AudioSceneState::PostMusicTail));
    assert!(eng.telemetry().music_activity >= 0.0);
}

#[test]
fn sfx_arbiter_and_auto_leveler_behave_correctly() {
    use clearspeech_dsp::auto_leveler::AutoLeveler;
    use clearspeech_dsp::sfx_arbiter::{ConsensusVerdict, SfxArbiter};

    let mut arbiter = SfxArbiter::new(48_000);
    // Feed 300 ms of broadband noise residual (uncorrelated LCG) -> SfxVetoRestore
    let mut seed = 0x1234_5678_u32;
    for _ in 0..30 {
        for _ in 0..480 {
            seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
            let n = (((seed >> 16) as f32) / 32768.0 - 1.0) * 0.25;
            arbiter.step_sample(n, n, 0.0, 0.0);
        }
    }
    assert_eq!(arbiter.verdict(), ConsensusVerdict::SfxVetoRestore);
    assert!(arbiter.sfx_restore() > 0.7);
    assert!(arbiter.sfx_protected_count() >= 1);

    // Feed 800 ms of pure tonal chord residual -> MusicWins
    let mut music_arb = SfxArbiter::new(48_000);
    for h in 0..80 {
        for i in 0..480 {
            let t = (h * 480 + i) as f64 / 48_000.0;
            let m = (0.20 * (2.0 * PI * 220.0 * t).sin()
                + 0.15 * (2.0 * PI * 330.0 * t).sin()
                + 0.10 * (2.0 * PI * 440.0 * t).sin()) as f32;
            music_arb.step_sample(m, m, 0.0, 0.0);
        }
    }
    assert_eq!(music_arb.verdict(), ConsensusVerdict::MusicWins);
    assert!(music_arb.music_bed() > 0.5);
    assert_eq!(music_arb.sfx_restore(), 0.0);

    // AutoLeveler bit-exact bypass when g_eff == 0.0
    let mut lvl = AutoLeveler::new(48_000);
    let (ol, or, lim) = lvl.process_sample(0.12345_f32, -0.54321_f32, 0.0);
    assert_eq!(ol.to_bits(), 0.12345_f32.to_bits());
    assert_eq!(or.to_bits(), (-0.54321_f32).to_bits());
    assert!(!lim);
}

#[test]
fn anti_crackling_smooth_transitions_hold_in_rust() {
    use clearspeech_dsp::auto_leveler::AutoLeveler;
    use clearspeech_dsp::delay_mix::StereoDelayLine;
    use clearspeech_dsp::sfx_arbiter::SfxArbiter;

    // 1. SfxArbiter per-sample restore slew <= 0.02
    let mut arb = SfxArbiter::new(48_000);
    let mut seed = 0x1234_5678_u32;
    let mut prev = 0.0_f64;
    let mut max_step = 0.0_f64;
    for i in 0..48_000 {
        seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
        let burst = if (i % 19_200) < 2400 {
            (((seed >> 16) as f32) / 32768.0 - 1.0) * 0.25
        } else {
            0.0
        };
        arb.step_sample(burst, burst, 0.0, 0.0);
        let cur = arb.sfx_restore();
        max_step = max_step.max((cur - prev).abs());
        prev = cur;
    }
    assert!(max_step <= 0.02, "sfx_restore step {max_step} > 0.02");

    // 2. AutoLeveler smooth C1 blend across g_eff 1.0 -> 0.0
    let mut lvl = AutoLeveler::new(48_000);
    for i in 0..48_000 {
        let s = 0.035 * ((2.0 * PI * 180.0 * i as f64) / 48_000.0).sin() as f32;
        let _ = lvl.process_sample(s, s, 1.0);
    }
    assert!(lvl.current_gain() > 1.1);
    let (ol, or, _) = lvl.process_sample(0.25_f32, -0.25_f32, 0.0);
    assert_eq!(ol.to_bits(), 0.25_f32.to_bits());
    assert_eq!(or.to_bits(), (-0.25_f32).to_bits());

    // 3. StereoDelayLine click-free dynamic delay transition
    let mut dl = StereoDelayLine::new(4096);
    let mut out = Vec::with_capacity(2048);
    for i in 0..2048 {
        let s = 0.4 * ((2.0 * PI * 440.0 * i as f64) / 48_000.0).sin() as f32;
        let d = if i < 1024 { 128 } else { 512 };
        let (o, _) = dl.push_and_read(s, s, d);
        out.push(o);
    }
    let mut max_d2 = 0.0_f32;
    for i in 1010..1100 {
        let d2 = (out[i + 1] - 2.0 * out[i] + out[i - 1]).abs();
        max_d2 = max_d2.max(d2);
    }
    assert!(max_d2 < 0.025, "delay transition max_d2={max_d2}");
}

#[test]
fn speech_safe_ducking_and_loud_speech_plus_music_scene() {
    use clearspeech_dsp::audio_scene::AudioSceneState;
    use clearspeech_dsp::MusicStrength;

    let sr = 48_000_usize;
    let hop = 480_usize;
    let mut dry_l = vec![0.0_f32; hop];
    let mut dry_r = vec![0.0_f32; hop];
    let mut wet_l = vec![0.0_f32; hop];
    let mut wet_r = vec![0.0_f32; hop];
    let mut out_l = vec![0.0_f32; hop];
    let mut out_r = vec![0.0_f32; hop];

    // 1. Soft speech (ew_hp ~ 0.030, er ~ 0.18) must NOT trigger residual ducking
    let mut speech_mixer = DelayCompensatedMixer::new(0, 1024);
    speech_mixer.set_sample_rate(sr as u32);
    speech_mixer.set_audio_scene(Some(AudioSceneEngine::new(sr as u32)));
    speech_mixer.set_music_strength(MusicStrength::Ultra);
    speech_mixer.set_wet_mix(1.0);

    let mut out_soft_sq = 0.0_f64;
    let mut wet_soft_sq = 0.0_f64;
    for b in 0..50_usize {
        for i in 0..hop {
            let t = (b * hop + i) as f64 / sr as f64;
            let mus = 0.255 * (2.0 * PI * 260.0 * t).sin();
            let sp = 0.0425 * (2.0 * PI * 440.0 * t).sin();
            dry_l[i] = (mus + sp) as f32;
            dry_r[i] = dry_l[i];
            wet_l[i] = sp as f32;
            wet_r[i] = sp as f32;
        }
        speech_mixer.process_block(
            &dry_l,
            &dry_r,
            Some((&wet_l, &wet_r)),
            &mut out_l,
            &mut out_r,
            None,
        );
        if b >= 30 {
            for i in 0..hop {
                out_soft_sq += (out_l[i] as f64) * (out_l[i] as f64);
                wet_soft_sq += (wet_l[i] as f64) * (wet_l[i] as f64);
            }
        }
    }
    assert!((out_soft_sq / wet_soft_sq).sqrt() > 0.95);

    // 2. Pure music residual (ew_hp ~ 0.008, er ~ 0.18) MUST still duck after 2 hops
    let mut mus_mixer = DelayCompensatedMixer::new(0, 1024);
    mus_mixer.set_sample_rate(sr as u32);
    mus_mixer.set_audio_scene(Some(AudioSceneEngine::new(sr as u32)));
    mus_mixer.set_music_strength(MusicStrength::Ultra);
    mus_mixer.set_wet_mix(1.0);

    let mut out_mus_sq = 0.0_f64;
    let mut wet_mus_sq = 0.0_f64;
    for b in 0..50_usize {
        for i in 0..hop {
            let t = (b * hop + i) as f64 / sr as f64;
            let mus = 0.255 * (2.0 * PI * 260.0 * t).sin();
            let res = 0.0113 * (2.0 * PI * 260.0 * t).sin();
            dry_l[i] = mus as f32;
            dry_r[i] = mus as f32;
            wet_l[i] = res as f32;
            wet_r[i] = res as f32;
        }
        mus_mixer.process_block(
            &dry_l,
            &dry_r,
            Some((&wet_l, &wet_r)),
            &mut out_l,
            &mut out_r,
            None,
        );
        if b >= 35 {
            for i in 0..hop {
                out_mus_sq += (out_l[i] as f64) * (out_l[i] as f64);
                wet_mus_sq += (wet_l[i] as f64) * (wet_l[i] as f64);
            }
        }
    }
    assert!((out_mus_sq / wet_mus_sq).sqrt() < 0.5);

    // 3. AudioSceneEngine classifies loud music + active speech as SpeechPlusMusic
    //    and pure music as MusicOnlySuppress.
    let mut cls_scene = AudioSceneEngine::new(sr as u32);
    for b in 0..40_usize {
        for i in 0..hop {
            let t = (b * hop + i) as f64 / sr as f64;
            let mus = 0.255 * (2.0 * PI * 260.0 * t).sin();
            let sp = 0.085 * (2.0 * PI * 440.0 * t).sin();
            cls_scene.step_sample((mus + sp) as f32, (mus + sp) as f32, sp as f32, sp as f32);
        }
    }
    assert_eq!(cls_scene.state(), AudioSceneState::SpeechPlusMusic);

    let mut pure_mus_scene = AudioSceneEngine::new(sr as u32);
    for b in 0..40_usize {
        for i in 0..hop {
            let t = (b * hop + i) as f64 / sr as f64;
            let mus = 0.255 * (2.0 * PI * 260.0 * t).sin();
            let res = 0.0014 * (2.0 * PI * 260.0 * t).sin();
            pure_mus_scene.step_sample(mus as f32, mus as f32, res as f32, res as f32);
        }
    }
    assert_eq!(pure_mus_scene.state(), AudioSceneState::MusicOnlySuppress);
}

#[test]
fn spatial_guide_matches_typescript_complex_bins() {
    let cases = parse_json(include_str!("fixtures/spatial_golden.json"));
    let mut guide = clearspeech_dsp::spatial::SpatialGuide::default();
    for case in cases.as_arr() {
        let side = case.get("side").as_f64() as f32;
        let pan = case.get("pan").as_f64() as f32;
        let mut left = [0.0; FREQ_BINS_960 * 2];
        let mut right = [0.0; FREQ_BINS_960 * 2];
        left[10..12].copy_from_slice(&[1.0, -0.5]);
        right[10..12].copy_from_slice(&[pan, -0.5 * pan]);
        left[40..42].copy_from_slice(&[0.25, side]);
        right[40..42].copy_from_slice(&[0.25 * pan, -side]);
        guide.analyze(&left, &right);
        assert!((guide.confidence() - case.get("confidence").as_f64()).abs() < 1e-12);

        let mut power = [0.0; FREQ_BINS_960];
        power[5] = case.get("low").as_f64();
        power[20] = 0.5;
        let mut wet = [0.0; FREQ_BINS_960 * 2];
        wet[10..12].copy_from_slice(&[0.2, -0.1]);
        wet[40..42].copy_from_slice(&[0.15, 0.05]);
        guide.refine(&left, &mut wet, &power, &[0.2; FREQ_BINS_960], 0.85, 0.75);
        let expected = case.get("wet").to_f32_vec();
        assert_eq!([wet[10], wet[11], wet[40], wet[41]], expected.as_slice());
    }
}

#[test]
fn enhanced_auto_pause_and_stereo_matches_ts_golden_and_partitions() {
    use clearspeech_dsp::auto_leveler::AutoLeveler;
    use clearspeech_dsp::MusicStrength;

    let g = load_golden();
    let ea = g.get("enhancedAuto");
    let total = ea.get("total").as_f64() as usize;
    let stride = ea.get("stride").as_f64() as usize;
    let ref_l = ea.get("sampledL").to_f32_vec();
    let ref_r = ea.get("sampledR").to_f32_vec();
    let sr = 48_000_u32;

    let mut dry_l = vec![0.0_f32; total];
    let mut dry_r = vec![0.0_f32; total];
    let mut wet_l = vec![0.0_f32; total];
    let mut wet_r = vec![0.0_f32; total];
    for i in 0..total {
        let t = i as f64 / sr as f64;
        if t < 0.10 {
            continue;
        }
        let m_mid = 0.16 * (2.0 * PI * 190.0 * t).sin() + 0.10 * (2.0 * PI * 330.0 * t).sin();
        let m_side =
            0.12 * (2.0 * PI * 277.0 * t + 0.7).sin() + 0.08 * (2.0 * PI * 415.0 * t).cos();
        let m_l = m_mid + m_side;
        let m_r = m_mid - m_side;
        let sp = 0.12 * (2.0 * PI * 220.0 * t).sin() + 0.06 * (2.0 * PI * 520.0 * t).sin();
        if t < 0.45 {
            dry_l[i] = (sp + m_l) as f32;
            dry_r[i] = (sp + m_r) as f32;
            wet_l[i] = (sp + 0.12 * m_l) as f32;
            wet_r[i] = (sp + 0.12 * m_r) as f32;
        } else if t < 0.85 {
            dry_l[i] = m_l as f32;
            dry_r[i] = m_r as f32;
            wet_l[i] = (0.015 * m_l) as f32;
            wet_r[i] = (0.015 * m_r) as f32;
        } else if t < 1.05 {
            dry_l[i] = (0.35 * sp + m_l) as f32;
            dry_r[i] = (0.35 * sp + m_r) as f32;
            wet_l[i] = (0.35 * sp + 0.05 * m_l) as f32;
            wet_r[i] = (0.35 * sp + 0.05 * m_r) as f32;
        } else if t < 1.25 {
            dry_l[i] = (sp + m_l) as f32;
            dry_r[i] = (-sp + m_r) as f32;
            wet_l[i] = (sp + 0.05 * m_l) as f32;
            wet_r[i] = (-sp + 0.05 * m_r) as f32;
        } else {
            dry_l[i] = (sp + m_l) as f32;
            dry_r[i] = m_r as f32;
            wet_l[i] = (sp + 0.02 * m_l) as f32;
            wet_r[i] = (0.02 * m_r) as f32;
        }
    }

    let run_part = |block_size: usize| -> (Vec<f32>, Vec<f32>) {
        let mut mx = DelayCompensatedMixer::new(0, 4096);
        mx.set_sample_rate(sr);
        let mut sc = AudioSceneEngine::new(sr);
        sc.set_enabled(true);
        mx.set_audio_scene(Some(sc));
        mx.set_auto_leveler(Some(AutoLeveler::new(sr)));
        mx.set_music_strength(MusicStrength::Balanced);
        mx.set_wet_mix(1.0);
        mx.set_enhanced_auto_dsp(true);
        let mut out_l = vec![0.0_f32; total];
        let mut out_r = vec![0.0_f32; total];
        let mut pos = 0;
        while pos < total {
            let end = (pos + block_size).min(total);
            mx.process_block(
                &dry_l[pos..end],
                &dry_r[pos..end],
                Some((&wet_l[pos..end], &wet_r[pos..end])),
                &mut out_l[pos..end],
                &mut out_r[pos..end],
                None,
            );
            pos = end;
        }
        (out_l, out_r)
    };

    let (o480_l, o480_r) = run_part(480);
    let (o128_l, o128_r) = run_part(128);
    assert!(max_abs_diff_f32(&o480_l, &o128_l) <= 1e-6);
    assert!(max_abs_diff_f32(&o480_r, &o128_r) <= 1e-6);

    let sampled_l: Vec<f32> = (0..total).step_by(stride).map(|i| o480_l[i]).collect();
    let sampled_r: Vec<f32> = (0..total).step_by(stride).map(|i| o480_r[i]).collect();
    let diff_l = max_abs_diff_f32(&sampled_l, &ref_l);
    let diff_r = max_abs_diff_f32(&sampled_r, &ref_r);
    assert!(
        diff_l <= 2e-5 && diff_r <= 2e-5,
        "enhancedAuto Rust/TS golden diff_l={diff_l:.3e} diff_r={diff_r:.3e}"
    );
}

#[test]
fn enhanced_auto_positive_veto_leveler_hold_and_legacy_invariants() {
    use clearspeech_dsp::auto_leveler::AutoLeveler;
    use clearspeech_dsp::MusicStrength;

    let sr = 48_000_u32;
    let hop = 480_usize;

    // 1. Legacy invariance: enhanced_auto_dsp=false, Ultra, and standalone CleanSpeechGuard
    let run_mixer = |enhanced: bool, strength: MusicStrength, guard_only: bool| -> Vec<f32> {
        let mut mx = DelayCompensatedMixer::new(0, 4096);
        mx.set_sample_rate(sr);
        if guard_only {
            mx.set_clean_speech_guard(Some(CleanSpeechGuard::new(sr)));
        } else {
            let mut sc = AudioSceneEngine::new(sr);
            sc.set_enabled(true);
            mx.set_audio_scene(Some(sc));
        }
        mx.set_auto_leveler(Some(AutoLeveler::new(sr)));
        mx.set_music_strength(strength);
        mx.set_enhanced_auto_dsp(enhanced);
        let mut out = vec![0.0_f32; hop * 20];
        let mut d_l = [0.0_f32; 480];
        let mut d_r = [0.0_f32; 480];
        let mut w_l = [0.0_f32; 480];
        let mut w_r = [0.0_f32; 480];
        let mut o_l = [0.0_f32; 480];
        let mut o_r = [0.0_f32; 480];
        for h in 0..20 {
            for i in 0..hop {
                let t = (h * hop + i) as f64 / sr as f64;
                d_l[i] = (0.25 * (2.0 * PI * 220.0 * t).sin()) as f32;
                d_r[i] = (0.25 * (2.0 * PI * 220.0 * t + 0.5).sin()) as f32;
                w_l[i] = (0.004 * (2.0 * PI * 220.0 * t).sin()) as f32;
                w_r[i] = w_l[i];
            }
            mx.process_block(&d_l, &d_r, Some((&w_l, &w_r)), &mut o_l, &mut o_r, None);
            out[h * hop..(h + 1) * hop].copy_from_slice(&o_l);
        }
        out
    };

    assert_eq!(
        run_mixer(true, MusicStrength::Ultra, false),
        run_mixer(false, MusicStrength::Ultra, false)
    );
    assert_eq!(
        run_mixer(true, MusicStrength::Balanced, true),
        run_mixer(false, MusicStrength::Balanced, true)
    );

    // 2. Explicit leveler hold pins target_gain and discards partial sums while g_eff==0 keeps exact dry
    let mut lv = AutoLeveler::new(sr);
    for _ in 0..sr {
        let _ = lv.process_sample_with_mode(0.04, 0.04, 1.0, true, false);
    }
    let g_before = lv.current_gain();
    assert!(g_before > 1.05);
    for _ in 0..(sr / 2) {
        let _ = lv.process_sample_with_mode(0.001, 0.001, 1.0, true, true);
    }
    assert!((lv.current_gain() - g_before).abs() < 1e-12);
    let (dl, dr, lim) = lv.process_sample_with_mode(0.12345_f32, -0.54321_f32, 0.0, false, true);
    assert_eq!(dl, 0.12345_f32);
    assert_eq!(dr, -0.54321_f32);
    assert!(!lim);
}
