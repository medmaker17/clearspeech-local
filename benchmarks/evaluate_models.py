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

import json
import time
from pathlib import Path

import numpy as np
import onnxruntime as ort
from scipy.io import wavfile

ROOT = Path(__file__).resolve().parent.parent
MANIFEST = json.loads((ROOT / "scripts/models-manifest.json").read_text())
OUT_DIR = ROOT / "benchmarks" / "results"
OUT_DIR.mkdir(parents=True, exist_ok=True)


def vorbis_window(n: int) -> np.ndarray:
    half = n / 2.0
    s = np.sin(0.5 * np.pi * (np.arange(n) + 0.5) / half)
    return np.sin(0.5 * np.pi * s * s).astype(np.float32)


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


def run_fastenhancer(wav: np.ndarray, sess: ort.InferenceSession) -> tuple[np.ndarray, float]:
    hop = 512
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


def evaluate_suite(suite_name: str, suite_dir: Path, engines: dict) -> dict:
    results = {}
    for eng_id, eng in engines.items():
        sr = eng["sr"]
        run_fn = eng["fn"]
        _, dlg = wavfile.read(suite_dir / f"dialogue_only_{sr}.wav")
        _, mus = wavfile.read(suite_dir / f"music_only_{sr}.wav")

        # 1. Dialogue only
        y_dlg, rtf_dlg = run_fn(dlg)
        r_d, e_d, lag_d = align_by_xcorr(dlg, y_dlg)
        dlg_metrics = {
            "measuredLagSamples": lag_d,
            "measuredLagMs": round(lag_d / sr * 1000, 2),
            "siSdrDb": round(si_sdr(r_d, e_d), 2),
            "rmsDeltaDb": round(rms_db(e_d) - rms_db(r_d), 2),
            "corr": round(pearson_corr(r_d, e_d), 4),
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
        for tag in ("plus5", "0", "minus5"):
            _, mix = wavfile.read(suite_dir / f"mix_snr_{tag}_{sr}.wav")
            y_mix, rtf_mix = run_fn(mix)
            # Use dialogue alignment lag for consistent reference alignment
            valid = min(len(dlg), len(y_mix) - lag_d)
            d_ref = dlg[:valid]
            m_ref = mus[:valid]
            mix_ref = mix[:valid]
            e_mix = y_mix[lag_d : lag_d + valid]

            in_sisdr = si_sdr(d_ref, mix_ref)
            out_sisdr = si_sdr(d_ref, e_mix)
            mix_metrics[f"snr_{tag}"] = {
                "inputSiSdrDb": round(in_sisdr, 2),
                "outputSiSdrDb": round(out_sisdr, 2),
                "deltaSiSdrDb": round(out_sisdr - in_sisdr, 2),
                "musicReductionDb": round(residual_music_reduction_db(mix_ref, e_mix, d_ref, m_ref), 2),
                "speechCorr": round(pearson_corr(d_ref, e_mix), 4),
                "pythonCpuRtf": round(rtf_mix, 3),
            }

        results[eng_id] = {
            "sampleRate": sr,
            "dialogueOnly": dlg_metrics,
            "musicOnly": mus_metrics,
            "mixtures": mix_metrics,
        }
        print(f"[{suite_name}] {eng_id}: dlg_SISDR={dlg_metrics['siSdrDb']}dB, mus_atten={mus_metrics['attenuationDb']}dB, snr0_dSISDR={mix_metrics['snr_0']['deltaSiSdrDb']}dB, snr0_musRed={mix_metrics['snr_0']['musicReductionDb']}dB, RTF={mix_metrics['snr_0']['pythonCpuRtf']}")
    return results


def main() -> int:
    sg_sess = make_session(ROOT / "models/non-commercial" / MANIFEST["nonCommercial"]["stemgen_rt"]["file"])
    dp_sess = make_session(ROOT / "models/permissive" / MANIFEST["permissive"]["dpdfnet_hr"]["file"])
    dp_meta = json.loads((ROOT / "models/permissive" / MANIFEST["permissive"]["dpdfnet_hr"]["metaFile"]).read_text())
    fe_sess = make_session(ROOT / "models/permissive" / MANIFEST["permissive"]["fastenhancer"]["file"])

    engines = {
        "stemgen_rt": {"sr": 44100, "fn": lambda w: run_stemgen(w, sg_sess)},
        "dpdfnet_hr": {"sr": 48000, "fn": lambda w: run_dpdfnet(w, dp_sess, dp_meta)},
        "fastenhancer": {"sr": 48000, "fn": lambda w: run_fastenhancer(w, fe_sess)},
    }

    report = {
        "realDialogueAndMusic": evaluate_suite("real", ROOT / "test-audio/real", engines),
        "syntheticDialogueAndMusic": evaluate_suite("synthetic", ROOT / "test-audio/synthetic", engines),
    }
    out_path = OUT_DIR / "offline-quality.json"
    out_path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(f"\nSaved offline quality report to {out_path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
