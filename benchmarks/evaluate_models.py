#!/usr/bin/env python3
"""
Evaluate StemgenRT (Vocals), DPDFNet-HR, and FastEnhancer-S on:
  1. test-audio/real/      (licensed spoken human dialogue + instrumental music)
  2. test-audio/synthetic/ (offline espeak-ng + polyphonic synthesis)

Measures:
  - dialogue_only: Speech preservation (SI-SDR dB, RMS delta dB, band deltas, Pearson corr)
  - music_only:    Music attenuation (dB)
  - mixtures (+5, 0, -5 dB): Input SI-SDR, Output SI-SDR, Delta SI-SDR, Residual Music dB, RTF
"""
from __future__ import annotations

import argparse
import json
import time
from pathlib import Path

import numpy as np
import onnxruntime as ort
from scipy.io import wavfile
from scipy.signal import resample_poly

ROOT = Path(__file__).resolve().parent.parent
MANIFEST = json.loads((ROOT / "scripts/models-manifest.json").read_text())
OUT_DIR = ROOT / "benchmarks" / "results"
OUT_DIR.mkdir(parents=True, exist_ok=True)


def vorbis_window(n: int) -> np.ndarray:
    half = n / 2.0
    s = np.sin(0.5 * np.pi * (np.arange(n) + 0.5) / half)
    return np.sin(0.5 * np.pi * s * s).astype(np.float32)


def sqrt_hann_window(n: int) -> np.ndarray:
    return np.sqrt(np.maximum(0.0, 0.5 - 0.5 * np.cos(2.0 * np.pi * np.arange(n) / n))).astype(np.float32)


def speech_envelope_stats(ref: np.ndarray, est: np.ndarray, sr: int) -> dict[str, float]:
    r = ref.mean(axis=1) if ref.ndim == 2 else ref
    e = est.mean(axis=1) if est.ndim == 2 else est
    frame = int(sr * 0.05)
    n = min(len(r), len(e)) // frame
    if n < 2:
        return {"speechEnvelopeCorr": 0.0, "medianGainDb": 0.0, "speechDropout10Pct": 0.0, "speechDropout12Pct": 0.0}
    rr = np.sqrt(np.mean(r[: n * frame].reshape(n, frame) ** 2, axis=1) + 1e-12)
    er = np.sqrt(np.mean(e[: n * frame].reshape(n, frame) ** 2, axis=1) + 1e-12)
    corr = float(np.corrcoef(rr, er)[0, 1]) if np.std(rr) > 0 and np.std(er) > 0 else 0.0
    active = rr > np.max(rr) * 0.08
    if not np.any(active):
        return {"speechEnvelopeCorr": round(corr, 4), "medianGainDb": 0.0, "speechDropout10Pct": 0.0, "speechDropout12Pct": 0.0}
    ratio_db = 20.0 * np.log10((er[active] + 1e-12) / (rr[active] + 1e-12))
    med = float(np.median(ratio_db))
    drop10 = float(np.mean((ratio_db - med) < -10.0) * 100.0)
    drop12 = float(np.mean((ratio_db - med) < -12.0) * 100.0)
    return {
        "speechEnvelopeCorr": round(corr, 4),
        "medianGainDb": round(med, 2),
        "speechDropout10Pct": round(drop10, 1),
        "speechDropout12Pct": round(drop12, 1),
    }


def clipping_pct(x: np.ndarray) -> float:
    return round(float(np.mean(np.abs(x) >= 0.99) * 100.0), 4)


def save_wav16(path: Path, x: np.ndarray, sr: int) -> None:
    y = np.clip(x, -1.0, 1.0)
    wavfile.write(path, sr, (y * 32767.0).astype(np.int16))


def align_by_xcorr(ref: np.ndarray, est: np.ndarray, max_lag: int = 4800) -> tuple[np.ndarray, np.ndarray, int]:
    """Align est to ref by finding positive lag where est matches ref best."""
    r_m = ref.mean(axis=1) if ref.ndim == 2 else ref
    e_m = est.mean(axis=1) if est.ndim == 2 else est
    n = min(len(r_m), len(e_m))
    r_seg = r_m[: min(n, 48000 * 4)]
    e_seg = e_m[: min(n, 48000 * 4)]
    corr = np.correlate(e_seg, r_seg, mode="full")
    center = len(r_seg) - 1
    lag = int(np.argmax(corr[center : center + max_lag]))
    valid = min(len(ref), len(est) - lag)
    return ref[:valid], est[lag : lag + valid], lag


def si_sdr(ref: np.ndarray, est: np.ndarray) -> float:
    r = ref.reshape(-1).astype(np.float64)
    e = est.reshape(-1).astype(np.float64)
    r = r - np.mean(r)
    e = e - np.mean(e)
    dot = np.dot(e, r)
    s_target = (dot / (np.dot(r, r) + 1e-12)) * r
    e_noise = e - s_target
    return float(10.0 * np.log10((np.dot(s_target, s_target) + 1e-12) / (np.dot(e_noise, e_noise) + 1e-12)))


def rms_db(x: np.ndarray) -> float:
    return float(10.0 * np.log10(np.mean(x.astype(np.float64) ** 2) + 1e-12))


def pearson_corr(a: np.ndarray, b: np.ndarray) -> float:
    x = a.reshape(-1).astype(np.float64)
    y = b.reshape(-1).astype(np.float64)
    x -= np.mean(x)
    y -= np.mean(y)
    return float(np.dot(x, y) / (np.linalg.norm(x) * np.linalg.norm(y) + 1e-12))


def band_energy_deltas(ref: np.ndarray, est: np.ndarray, sr: int) -> dict[str, float]:
    r_m = ref.mean(axis=1) if ref.ndim == 2 else ref
    e_m = est.mean(axis=1) if est.ndim == 2 else est
    n = min(len(r_m), len(e_m))
    rf = np.abs(np.fft.rfft(r_m[:n])) ** 2
    ef = np.abs(np.fft.rfft(e_m[:n])) ** 2
    freqs = np.fft.rfftfreq(n, 1.0 / sr)
    bands = [("sub", 20, 120), ("low", 120, 400), ("mid", 400, 2000), ("high", 2000, 8000), ("air", 8000, 20000)]
    out = {}
    for name, lo, hi in bands:
        mask = (freqs >= lo) & (freqs < hi)
        er = float(np.sum(rf[mask]) + 1e-12)
        ee = float(np.sum(ef[mask]) + 1e-12)
        out[name] = round(10.0 * np.log10(ee / er), 2)
    return out


def residual_music_reduction_db(mix_in: np.ndarray, est: np.ndarray, clean_speech: np.ndarray, clean_music: np.ndarray) -> float:
    """Estimate residual music attenuation by removing clean speech projection."""
    e = est.reshape(-1).astype(np.float64)
    s = clean_speech.reshape(-1).astype(np.float64)
    m = clean_music.reshape(-1).astype(np.float64)
    alpha = np.dot(e, s) / (np.dot(s, s) + 1e-12)
    residual = e - alpha * s
    # Measure reduction in residual energy relative to original music energy in mixture
    # (mixture = clean_speech + scaled_music -> residual of mixture is scaled_music)
    mix_res = mix_in.reshape(-1).astype(np.float64) - s
    e_in = np.mean(mix_res ** 2) + 1e-12
    e_out = np.mean(residual ** 2) + 1e-12
    return float(10.0 * np.log10(e_in / e_out))


def make_session(path: Path) -> ort.InferenceSession:
    opts = ort.SessionOptions()
    opts.intra_op_num_threads = 1
    opts.inter_op_num_threads = 1
    opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    return ort.InferenceSession(str(path), sess_options=opts, providers=["CPUExecutionProvider"])


def run_stemgen(wav: np.ndarray, sess: ort.InferenceSession) -> tuple[np.ndarray, float]:
    hop = 128
    feeds = {i.name: np.zeros(i.shape, np.float32) for i in sess.get_inputs()}
    outs = [o.name for o in sess.get_outputs()]
    chunks = []
    t0 = time.perf_counter()
    for pos in range(0, len(wav) - hop + 1, hop):
        c = wav[pos : pos + hop].T[None, :, :].astype(np.float32)
        feeds["audio_chunk"] = c
        res = sess.run(outs, feeds)
        for n, v in zip(outs, res):
            if n.startswith("next_"):
                feeds[n[5:]] = v
        chunks.append(res[0][0, 0].T)
    elapsed = time.perf_counter() - t0
    y = np.concatenate(chunks, axis=0)
    rtf = elapsed / (len(y) / 44100.0)
    return y, rtf


def run_dpdfnet(wav: np.ndarray, sess: ort.InferenceSession, meta: dict) -> tuple[np.ndarray, float]:
    win_len, hop = 960, 480
    win = vorbis_window(win_len)
    init_state = np.zeros(meta["state_size"], np.float32)
    init_state[: meta["erb_norm_state_size"]] = meta["erb_norm_init"]
    init_state[meta["erb_norm_state_size"] : meta["erb_norm_state_size"] + meta["spec_norm_state_size"]] = meta["spec_norm_init"]
    in_spec, in_state = sess.get_inputs()[0].name, sess.get_inputs()[1].name
    out_spec, out_state = sess.get_outputs()[0].name, sess.get_outputs()[1].name

    out_ch = []
    t0 = time.perf_counter()
    for ch in range(2):
        x = wav[:, ch]
        state = init_state.copy()
        in_buf = np.zeros(win_len, np.float32)
        out_buf = np.zeros(win_len, np.float32)
        chunks = []
        for pos in range(0, len(x) - hop + 1, hop):
            in_buf[:hop] = in_buf[hop:]
            in_buf[hop:] = x[pos : pos + hop]
            spec_c = np.fft.rfft(in_buf * win, n=win_len)
            spec_ri = np.stack([spec_c.real.astype(np.float32), spec_c.imag.astype(np.float32)], axis=-1)[None, None, :, :]
            spec_e, state = sess.run([out_spec, out_state], {in_spec: spec_ri, in_state: state})
            ri = spec_e[0, 0]
            tf = (np.fft.irfft(ri[:, 0] + 1j * ri[:, 1], n=win_len) * win).astype(np.float32)
            out_buf += tf
            chunks.append(out_buf[:hop].copy())
            out_buf[:hop] = out_buf[hop:]
            out_buf[hop:] = 0.0
        out_ch.append(np.concatenate(chunks))
    elapsed = time.perf_counter() - t0
    y = np.stack(out_ch, axis=1)
    rtf = elapsed / (len(y) / 48000.0)
    return y, rtf


def run_fastenhancer(wav: np.ndarray, sess: ort.InferenceSession, hop: int = 512) -> tuple[np.ndarray, float]:
    outs = [o.name for o in sess.get_outputs()]
    out_ch = []
    t0 = time.perf_counter()
    for ch in range(2):
        x = wav[:, ch]
        feeds = {i.name: np.zeros(i.shape, np.float32) for i in sess.get_inputs()}
        chunks = []
        for pos in range(0, len(x) - hop + 1, hop):
            feeds["wav_in"] = x[pos : pos + hop][None, :]
            res = sess.run(outs, feeds)
            for j, v in enumerate(res[1:]):
                feeds[f"cache_in_{j}"] = v
            chunks.append(res[0][0])
        out_ch.append(np.concatenate(chunks))
    elapsed = time.perf_counter() - t0
    y = np.stack(out_ch, axis=1)
    rtf = elapsed / (len(y) / 48000.0)
    return y, rtf


def run_gtcrn_48k(wav48: np.ndarray, sess: ort.InferenceSession) -> tuple[np.ndarray, float]:
    w16 = resample_poly(wav48, 1, 3, axis=0).astype(np.float32)
    win = sqrt_hann_window(512)
    hop = 256
    out_ch = []
    t0 = time.perf_counter()
    for ch in range(2):
        x = w16[:, ch]
        cc = np.zeros((2, 1, 16, 16, 33), np.float32)
        tc = np.zeros((2, 3, 1, 1, 16), np.float32)
        ic = np.zeros((2, 1, 33, 16), np.float32)
        in_buf = np.zeros(512, np.float32)
        out_buf = np.zeros(512, np.float32)
        chunks = []
        for pos in range(0, len(x) - hop + 1, hop):
            in_buf[:hop] = in_buf[hop:]
            in_buf[hop:] = x[pos : pos + hop]
            sc = np.fft.rfft(in_buf * win, n=512)
            sri = np.stack([sc.real.astype(np.float32), sc.imag.astype(np.float32)], axis=-1)[None, :, None, :]
            enh, cc, tc, ic = sess.run(None, {"mix": sri, "conv_cache": cc, "tra_cache": tc, "inter_cache": ic})
            ri = enh[0, :, 0, :]
            tf = (np.fft.irfft(ri[:, 0] + 1j * ri[:, 1], n=512) * win).astype(np.float32)
            out_buf += tf
            chunks.append(out_buf[:hop].copy())
            out_buf[:hop] = out_buf[hop:]
            out_buf[hop:] = 0.0
        out_ch.append(np.concatenate(chunks))
    y16 = np.stack(out_ch, axis=1)
    y48 = resample_poly(y16, 3, 1, axis=0).astype(np.float32)
    elapsed = time.perf_counter() - t0
    rtf = elapsed / (len(y48) / 48000.0)
    return y48, rtf


def evaluate_suite(suite_name: str, suite_dir: Path, engines: dict, save_dir: Path | None = None) -> dict:
    results = {}
    if save_dir is not None:
        suite_out = save_dir / suite_name
        suite_out.mkdir(parents=True, exist_ok=True)
        _, dlg48 = wavfile.read(suite_dir / "dialogue_only_48000.wav")
        _, mus48 = wavfile.read(suite_dir / "music_only_48000.wav")
        _, mix48 = wavfile.read(suite_dir / "mix_snr_0_48000.wav")
        save_wav16(suite_out / "orig_dialogue.wav", dlg48[: 48000 * 6], 48000)
        save_wav16(suite_out / "orig_music.wav", mus48[: 48000 * 6], 48000)
        save_wav16(suite_out / "orig_mix0.wav", mix48[: 48000 * 6], 48000)

    for eng_id, eng in engines.items():
        sr = eng["sr"]
        run_fn = eng["fn"]
        _, dlg = wavfile.read(suite_dir / f"dialogue_only_{sr}.wav")
        _, mus = wavfile.read(suite_dir / f"music_only_{sr}.wav")

        # 1. Dialogue only
        y_dlg, rtf_dlg = run_fn(dlg)
        r_d, e_d, lag_d = align_by_xcorr(dlg, y_dlg)
        dlg_env = speech_envelope_stats(r_d, e_d, sr)
        dlg_metrics = {
            "measuredLagSamples": lag_d,
            "measuredLagMs": round(lag_d / sr * 1000, 2),
            "siSdrDb": round(si_sdr(r_d, e_d), 2),
            "rmsDeltaDb": round(rms_db(e_d) - rms_db(r_d), 2),
            "corr": round(pearson_corr(r_d, e_d), 4),
            **dlg_env,
            "clippingPct": clipping_pct(e_d),
            "bandDeltasDb": band_energy_deltas(r_d, e_d, sr),
            "pythonCpuRtf": round(rtf_dlg, 3),
        }

        # 2. Music only
        y_mus, _ = run_fn(mus)
        mus_metrics = {
            "attenuationDb": round(rms_db(mus) - rms_db(y_mus), 2),
        }

        # 3. Mixtures
        mix_metrics = {}
        y_mix0_aligned = None
        for tag in ("plus5", "0", "minus5"):
            _, mix = wavfile.read(suite_dir / f"mix_snr_{tag}_{sr}.wav")
            y_mix, rtf_mix = run_fn(mix)
            # Use dialogue alignment lag for consistent reference alignment
            valid = min(len(dlg), len(y_mix) - lag_d)
            d_ref = dlg[:valid]
            m_ref = mus[:valid]
            mix_ref = mix[:valid]
            e_mix = y_mix[lag_d : lag_d + valid]
            if tag == "0":
                y_mix0_aligned = e_mix

            in_sisdr = si_sdr(d_ref, mix_ref)
            out_sisdr = si_sdr(d_ref, e_mix)
            mix_env = speech_envelope_stats(d_ref, e_mix, sr)
            mix_metrics[f"snr_{tag}"] = {
                "inputSiSdrDb": round(in_sisdr, 2),
                "outputSiSdrDb": round(out_sisdr, 2),
                "deltaSiSdrDb": round(out_sisdr - in_sisdr, 2),
                "musicReductionDb": round(residual_music_reduction_db(mix_ref, e_mix, d_ref, m_ref), 2),
                "speechCorr": round(pearson_corr(d_ref, e_mix), 4),
                **mix_env,
                "clippingPct": clipping_pct(e_mix),
                "pythonCpuRtf": round(rtf_mix, 3),
            }

        if save_dir is not None:
            suite_out = save_dir / suite_name
            save_wav16(suite_out / f"{eng_id}_dialogue.wav", e_d[: sr * 6], sr)
            save_wav16(suite_out / f"{eng_id}_music.wav", y_mus[: sr * 6], sr)
            if y_mix0_aligned is not None:
                save_wav16(suite_out / f"{eng_id}_mix0.wav", y_mix0_aligned[: sr * 6], sr)

        results[eng_id] = {
            "sampleRate": sr,
            "dialogueOnly": dlg_metrics,
            "musicOnly": mus_metrics,
            "mixtures": mix_metrics,
        }
        print(
            f"[{suite_name}] {eng_id}: dlg_SISDR={dlg_metrics['siSdrDb']}dB "
            f"dlg_drop10={dlg_metrics['speechDropout10Pct']}% "
            f"mus_atten={mus_metrics['attenuationDb']}dB "
            f"snr0_dSISDR={mix_metrics['snr_0']['deltaSiSdrDb']}dB "
            f"snr0_musRed={mix_metrics['snr_0']['musicReductionDb']}dB "
            f"snr0_envCorr={mix_metrics['snr_0']['speechEnvelopeCorr']} "
            f"snr0_drop10={mix_metrics['snr_0']['speechDropout10Pct']}% "
            f"RTF={mix_metrics['snr_0']['pythonCpuRtf']}"
        )
    return results


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--save-samples-dir", type=Path, default=None)
    args = parser.parse_args()

    sg_sess = make_session(ROOT / "models/non-commercial" / MANIFEST["nonCommercial"]["stemgen_rt"]["file"])
    dp2_sess = make_session(ROOT / "models/permissive" / MANIFEST["permissive"]["dpdfnet_hr"]["file"])
    dp2_meta = json.loads((ROOT / "models/permissive" / MANIFEST["permissive"]["dpdfnet_hr"]["metaFile"]).read_text())
    dp8_sess = make_session(ROOT / "models/permissive" / MANIFEST["permissive"]["dpdfnet8_hr"]["file"])
    dp8_meta = json.loads((ROOT / "models/permissive" / MANIFEST["permissive"]["dpdfnet8_hr"]["metaFile"]).read_text())
    fe_s_sess = make_session(ROOT / "models/permissive" / MANIFEST["permissive"]["fastenhancer"]["file"])
    fe_t_sess = make_session(ROOT / "models/permissive" / MANIFEST["permissive"]["fastenhancer_t"]["file"])
    fe_m_sess = make_session(ROOT / "models/permissive" / MANIFEST["permissive"]["fastenhancer_m"]["file"])
    gt_sess = make_session(ROOT / "models/permissive" / MANIFEST["permissive"]["gtcrn"]["file"])

    engines = {
        "dpdfnet_hr": {"sr": 48000, "fn": lambda w: run_dpdfnet(w, dp2_sess, dp2_meta)},
        "dpdfnet8_hr": {"sr": 48000, "fn": lambda w: run_dpdfnet(w, dp8_sess, dp8_meta)},
        "fastenhancer": {"sr": 48000, "fn": lambda w: run_fastenhancer(w, fe_s_sess, 512)},
        "fastenhancer_t": {"sr": 48000, "fn": lambda w: run_fastenhancer(w, fe_t_sess, 512)},
        "fastenhancer_m": {"sr": 48000, "fn": lambda w: run_fastenhancer(w, fe_m_sess, 320)},
        "gtcrn": {"sr": 48000, "fn": lambda w: run_gtcrn_48k(w, gt_sess)},
        "stemgen_rt": {"sr": 44100, "fn": lambda w: run_stemgen(w, sg_sess)},
    }

    report = {
        "realDialogueAndMusic": evaluate_suite("real", ROOT / "test-audio/real", engines, args.save_samples_dir),
        "syntheticDialogueAndMusic": evaluate_suite("synthetic", ROOT / "test-audio/synthetic", engines, args.save_samples_dir),
    }
    out_path = OUT_DIR / "offline-quality.json"
    out_path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(f"\nSaved offline quality report to {out_path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
