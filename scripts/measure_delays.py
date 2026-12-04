#!/usr/bin/env python3
"""
Measure exact algorithmic delay (in samples) of StemgenRT, DPDFNet-HR, and FastEnhancer-S
via impulse / speech-pulse cross-correlation.
"""
import json
from pathlib import Path
import numpy as np
import onnxruntime as ort

ROOT = Path(__file__).resolve().parent.parent
MANIFEST = json.loads((ROOT / "scripts/models-manifest.json").read_text())


def vorbis_window(n: int) -> np.ndarray:
    half = n / 2.0
    s = np.sin(0.5 * np.pi * (np.arange(n) + 0.5) / half)
    return np.sin(0.5 * np.pi * s * s).astype(np.float32)


def measure_lag(x: np.ndarray, y: np.ndarray, max_lag: int = 4800) -> int:
    corr = np.correlate(y, x, mode="full")
    center = len(x) - 1
    window = corr[center : center + max_lag]
    return int(np.argmax(window))


def make_probe(sr: int, n_samples: int) -> np.ndarray:
    t = np.arange(n_samples, dtype=np.float32) / sr
    # Speech-like modulated harmonic burst at t = 0.5s
    env = np.exp(-0.5 * ((t - 0.5) / 0.04) ** 2).astype(np.float32)
    sig = env * (0.5 * np.sin(2 * np.pi * 220 * t) + 0.3 * np.sin(2 * np.pi * 440 * t) + 0.2 * np.sin(2 * np.pi * 880 * t))
    return sig.astype(np.float32)


def measure_stemgen() -> int:
    path = ROOT / "models/non-commercial" / MANIFEST["nonCommercial"]["stemgen_rt"]["file"]
    sess = ort.InferenceSession(str(path), providers=["CPUExecutionProvider"])
    sr = 44100
    x = make_probe(sr, sr)
    hop = 128
    feeds = {i.name: np.zeros(i.shape, np.float32) for i in sess.get_inputs()}
    outs_names = [o.name for o in sess.get_outputs()]
    out_chunks = []
    for pos in range(0, len(x) - hop + 1, hop):
        chunk = x[pos : pos + hop]
        feeds["audio_chunk"] = np.stack([chunk, chunk], axis=0)[None, :, :]
        res = sess.run(outs_names, feeds)
        for n, v in zip(outs_names, res):
            if n.startswith("next_"):
                feeds[n[5:]] = v
        out_chunks.append(res[0][0, 0, 0])
    # In StemgenRT: first hop is invalid preroll, output hop k aligns to input hop k-1 (128 samples)
    # Plus synthesis frame overlap -> let's measure raw lag without discarding preroll
    y = np.concatenate(out_chunks)
    lag = measure_lag(x[: len(y)], y)
    print(f"StemgenRT raw lag (samples @ 44.1kHz): {lag} ({lag / sr * 1000:.2f} ms)")
    return lag


def measure_dpdfnet() -> int:
    path = ROOT / "models/permissive" / MANIFEST["permissive"]["dpdfnet_hr"]["file"]
    meta = json.loads((ROOT / "models/permissive" / MANIFEST["permissive"]["dpdfnet_hr"]["metaFile"]).read_text())
    sess = ort.InferenceSession(str(path), providers=["CPUExecutionProvider"])
    sr = 48000
    win_len = 960
    hop = 480
    win = vorbis_window(win_len)
    init_state = np.zeros(meta["state_size"], np.float32)
    init_state[: meta["erb_norm_state_size"]] = meta["erb_norm_init"]
    init_state[meta["erb_norm_state_size"] : meta["erb_norm_state_size"] + meta["spec_norm_state_size"]] = meta["spec_norm_init"]

    x = make_probe(sr, sr)
    state = init_state.copy()
    out_buf = np.zeros(win_len, np.float32)
    out_chunks = []
    in_spec, in_state = sess.get_inputs()[0].name, sess.get_inputs()[1].name
    out_spec, out_state = sess.get_outputs()[0].name, sess.get_outputs()[1].name
    for pos in range(0, len(x) - win_len + 1, hop):
        frame = x[pos : pos + win_len] * win
        spec_c = np.fft.rfft(frame, n=win_len)
        spec_ri = np.stack([spec_c.real.astype(np.float32), spec_c.imag.astype(np.float32)], axis=-1)[None, None, :, :]
        spec_e, state = sess.run([out_spec, out_state], {in_spec: spec_ri, in_state: state})
        ri = spec_e[0, 0]
        tf = (np.fft.irfft(ri[:, 0] + 1j * ri[:, 1], n=win_len) * win).astype(np.float32)
        out_buf += tf
        out_chunks.append(out_buf[:hop].copy())
        out_buf[: win_len - hop] = out_buf[hop:]
        out_buf[win_len - hop :] = 0.0
    y = np.concatenate(out_chunks)
    lag = measure_lag(x[: len(y)], y)
    print(f"DPDFNet-HR raw lag (samples @ 48kHz): {lag} ({lag / sr * 1000:.2f} ms)")
    return lag


def measure_fastenhancer(label: str, filename: str) -> int:
    path = ROOT / "models/permissive" / filename
    sess = ort.InferenceSession(str(path), providers=["CPUExecutionProvider"])
    sr = 48000
    hop = 512
    x = make_probe(sr, sr)
    feeds = {i.name: np.zeros(i.shape, np.float32) for i in sess.get_inputs()}
    outs_names = [o.name for o in sess.get_outputs()]
    out_chunks = []
    for pos in range(0, len(x) - hop + 1, hop):
        feeds["wav_in"] = x[pos : pos + hop][None, :]
        res = sess.run(outs_names, feeds)
        for j, v in enumerate(res[1:]):
            feeds[f"cache_in_{j}"] = v
        out_chunks.append(res[0][0])
    y = np.concatenate(out_chunks)
    lag = measure_lag(x[: len(y)], y)
    print(f"{label} raw lag (samples @ 48kHz): {lag} ({lag / sr * 1000:.2f} ms)")
    return lag


if __name__ == "__main__":
    measure_stemgen()
    measure_dpdfnet()
    measure_fastenhancer("FastEnhancer-S v1", MANIFEST["permissive"]["fastenhancer"]["file"])
    measure_fastenhancer("FastEnhancer-S convstft", MANIFEST["permissive"]["fastenhancer"]["convstftFile"])
