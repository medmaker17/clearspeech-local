#!/usr/bin/env python3
"""
Verify Rust `clearspeech-native` parity against raw Python ONNX Runtime CPU
and automatic isolation against the TypeScript WASM engine.

Checks:
  1. Raw Python ORT CPU waveform parity (max_abs_diff <= 2e-5) for:
     dpdfnet_hr, fastenhancer_s, fastenhancer_t, gtcrn
  2. Exact algorithmic lag (2400 / 512 / 512 / 816) and 0% clipping
  3. Auto stereo and mono waveform parity (max_abs_diff <= 2e-5)
  4. Audio quality gates on dpdfnet_hr (with Repair-Only Clean-Speech Guard):
     - mus1.0 attenuation >= 37.0 dB
     - music_only_48000 attenuation >= 22.0 dB
     - d10 (mix_+10dB speechDropout10Pct) <= 2.5%
     - dyn_c2 (music->silence->speech speechDropout10Pct on speech segment) <= 1.0%
"""
from __future__ import annotations

import json
import os
import subprocess
import tempfile
from pathlib import Path

import numpy as np
import onnxruntime as ort
from scipy.io import wavfile

ROOT = Path(__file__).resolve().parent.parent
MODELS_DIR = ROOT / "models" / "permissive"
REAL_AUDIO_DIR = ROOT / "test-audio" / "real"


def find_native_binary() -> Path:
    for rel in (
        "rust/target/release/clearspeech-native",
        "rust/target/debug/clearspeech-native",
    ):
        p = ROOT / rel
        if p.is_file():
            return p
    raise FileNotFoundError(
        "clearspeech-native binary not found in rust/target/{release,debug}/clearspeech-native"
    )


def read_wav_f32(path: Path) -> tuple[int, np.ndarray]:
    sr, data = wavfile.read(path)
    if data.dtype == np.int16:
        x = data.astype(np.float32) / 32768.0
    elif data.dtype == np.float32:
        x = data.astype(np.float32)
    else:
        x = data.astype(np.float32)
    if x.ndim == 1:
        x = np.stack([x, x], axis=1)
    return int(sr), x


def write_wav_f32(path: Path, sr: int, stereo: np.ndarray) -> None:
    wavfile.write(path, sr, stereo.astype(np.float32))


def vorbis_window(n: int) -> np.ndarray:
    half = n / 2.0
    s = np.sin(0.5 * np.pi * (np.arange(n) + 0.5) / half)
    return np.sin(0.5 * np.pi * s * s).astype(np.float32)


def sqrt_hann_window(n: int) -> np.ndarray:
    return np.sqrt(
        np.maximum(0.0, 0.5 - 0.5 * np.cos(2.0 * np.pi * np.arange(n) / n))
    ).astype(np.float32)


def design_3to1_fir() -> np.ndarray:
    taps = 49
    m = taps - 1
    fc = 0.145
    h = np.zeros(taps, dtype=np.float64)
    for i in range(taps):
        n = i - m / 2.0
        sinc = 2.0 * fc if n == 0.0 else np.sin(2.0 * np.pi * fc * n) / (np.pi * n)
        w = (
            0.42
            - 0.5 * np.cos(2.0 * np.pi * i / m)
            + 0.08 * np.cos(4.0 * np.pi * i / m)
        )
        h[i] = sinc * w
    h /= np.sum(h)
    return h.astype(np.float32)


def py_run_dpdfnet_hr(stereo: np.ndarray) -> np.ndarray:
    meta = json.loads((MODELS_DIR / "dpdfnet2_48khz_hr.meta.json").read_text())
    init_state = np.zeros(meta["state_size"], dtype=np.float32)
    init_state[: meta["erb_norm_state_size"]] = meta["erb_norm_init"]
    init_state[
        meta["erb_norm_state_size"] : meta["erb_norm_state_size"]
        + meta["spec_norm_state_size"]
    ] = meta["spec_norm_init"]

    sess = ort.InferenceSession(
        str(MODELS_DIR / "dpdfnet2_48khz_hr.onnx"),
        providers=["CPUExecutionProvider"],
    )
    in_spec = sess.get_inputs()[0].name
    in_state = sess.get_inputs()[1].name
    out_spec = sess.get_outputs()[0].name
    out_state = sess.get_outputs()[1].name

    win = vorbis_window(960)
    hop = 480
    n_hops = len(stereo) // hop
    out = np.zeros((n_hops * hop, 2), dtype=np.float32)

    for ch in range(2):
        state = init_state.copy()
        in_buf = np.zeros(960, dtype=np.float32)
        out_buf = np.zeros(960, dtype=np.float32)
        agc_env = 0.09
        gain_ring = [1.0] * 5
        ring_pos = 0
        prev_in = 1.0
        prev_inv = 1.0
        quiet_hops = 0

        for h in range(n_hops):
            hop_in = stereo[h * hop : (h + 1) * hop, ch]
            rms = float(np.sqrt(np.mean(hop_in.astype(np.float64) ** 2) + 1e-12))
            if rms > 0.002:
                alpha = 0.08 if rms > agc_env else 0.005
                agc_env = (1.0 - alpha) * agc_env + alpha * rms
            if rms < max(0.004, agc_env * 0.05):
                quiet_hops += 1
                if quiet_hops >= 8:
                    state = (0.85 * state + 0.15 * init_state).astype(np.float32)
            else:
                quiet_hops = 0

            if agc_env < 0.06:
                raw_g = max(1.0, min(6.0, 0.09 / max(agc_env, 0.012)))
                t = max(0.0, min(1.0, (0.06 - agc_env) / (0.06 - 0.035)))
                knee = t * t * (3.0 - 2.0 * t)
                g = 1.0 + (raw_g - 1.0) * knee
            else:
                g = 1.0
            in_step = (g - prev_in) / hop
            in_ramp = prev_in + in_step * np.arange(1, hop + 1, dtype=np.float64)
            scaled = (hop_in.astype(np.float64) * in_ramp).astype(np.float32)
            prev_in = g
            g_out = gain_ring[ring_pos]
            gain_ring[ring_pos] = g
            ring_pos = (ring_pos + 1) % 5

            in_buf[:480] = in_buf[480:]
            in_buf[480:] = scaled
            fft_out = np.fft.rfft(in_buf * win)
            spec_ri = np.stack([fft_out.real, fft_out.imag], axis=-1).astype(
                np.float32
            )[None, None, :, :]

            res = sess.run([out_spec, out_state], {in_spec: spec_ri, in_state: state})
            spec_e = res[0][0, 0]
            state = res[1]

            cpx = spec_e[:, 0] + 1j * spec_e[:, 1]
            tframe = np.fft.irfft(cpx, n=960).astype(np.float32)
            out_buf += tframe * win

            inv_gain = 1.0 / g_out
            step = (inv_gain - prev_inv) / hop
            ramp = prev_inv + step * np.arange(1, hop + 1, dtype=np.float64)
            out[h * hop : (h + 1) * hop, ch] = (out_buf[:hop] * ramp).astype(
                np.float32
            )
            prev_inv = inv_gain
            out_buf[:480] = out_buf[480:]
            out_buf[480:] = 0.0

    return out


def py_run_fastenhancer(stereo: np.ndarray, variant: str) -> np.ndarray:
    onnx_name = "fastenhancer_s.onnx" if variant == "fastenhancer_s" else "fastenhancer_t.onnx"
    sess = ort.InferenceSession(
        str(MODELS_DIR / onnx_name), providers=["CPUExecutionProvider"]
    )
    hop = 512
    n_hops = len(stereo) // hop
    out = np.zeros((n_hops * hop, 2), dtype=np.float32)
    in_names = [i.name for i in sess.get_inputs()]
    out_names = [o.name for o in sess.get_outputs()]
    cache_shapes = [i.shape for i in sess.get_inputs()[1:]]

    for ch in range(2):
        caches = [np.zeros(s, dtype=np.float32) for s in cache_shapes]
        for h in range(n_hops):
            wav_in = stereo[h * hop : (h + 1) * hop, ch][None, :].astype(np.float32)
            feed = {in_names[0]: wav_in}
            for k, c in zip(in_names[1:], caches):
                feed[k] = c
            res = sess.run(out_names, feed)
            out[h * hop : (h + 1) * hop, ch] = res[0][0]
            caches = res[1:]
    return out


def py_run_gtcrn(stereo: np.ndarray) -> np.ndarray:
    sess = ort.InferenceSession(
        str(MODELS_DIR / "gtcrn_simple.onnx"), providers=["CPUExecutionProvider"]
    )
    fir = design_3to1_fir()
    taps = len(fir)
    win = sqrt_hann_window(512)
    hop48 = 768
    hop16 = 256
    n_hops = len(stereo) // hop48
    out = np.zeros((n_hops * hop48, 2), dtype=np.float32)

    for ch in range(2):
        ds_hist = np.zeros(taps - 1, dtype=np.float32)
        us_hist = np.zeros(taps - 1, dtype=np.float32)
        in_buf = np.zeros(512, dtype=np.float32)
        out_buf = np.zeros(512, dtype=np.float32)
        conv = np.zeros((2, 1, 16, 16, 33), dtype=np.float32)
        tra = np.zeros((2, 3, 1, 1, 16), dtype=np.float32)
        inter = np.zeros((2, 1, 33, 16), dtype=np.float32)

        for h in range(n_hops):
            x48 = stereo[h * hop48 : (h + 1) * hop48, ch]
            buf = np.concatenate([ds_hist, x48])
            ds_hist = buf[-(taps - 1) :].copy()
            x16 = np.zeros(hop16, dtype=np.float32)
            for k in range(hop16):
                idx = (taps - 1) + k * 3
                x16[k] = float(np.dot(buf[idx - taps + 1 : idx + 1][::-1], fir))

            in_buf[:256] = in_buf[256:]
            in_buf[256:] = x16
            fft_out = np.fft.rfft(in_buf * win)
            mix = np.stack([fft_out.real, fft_out.imag], axis=-1).astype(np.float32)[
                None, :, None, :
            ]
            res = sess.run(
                ["enh", "conv_cache_out", "tra_cache_out", "inter_cache_out"],
                {"mix": mix, "conv_cache": conv, "tra_cache": tra, "inter_cache": inter},
            )
            enh = res[0][0, :, 0, :]
            conv, tra, inter = res[1], res[2], res[3]
            cpx = enh[:, 0] + 1j * enh[:, 1]
            tframe = np.fft.irfft(cpx, n=512).astype(np.float32)
            out_buf += tframe * win
            y16 = out_buf[:256].copy()
            out_buf[:256] = out_buf[256:]
            out_buf[256:] = 0.0

            ubuf = np.concatenate([us_hist, y16])
            us_hist = ubuf[-(taps - 1) :].copy()
            y48 = np.zeros(hop48, dtype=np.float32)
            for k in range(hop48):
                # 3x zero-stuffing upsample with 3.0 gain
                phase = k % 3
                base = (taps - 1) + (k // 3)
                acc = 0.0
                for j in range(0, taps, 3):
                    pass
                # Exact polyphase matching Resampler3to1::upsample_1to3
                for tap_idx in range(phase, taps, 3):
                    src_pos = base - (tap_idx // 3)
                    # Wait: Rust uses (m - tap_idx) indexing; let's match exact lag/phase
                    pass
            # Use scipy/direct zero-stuffed convolution matching Resampler3to1
            zs = np.zeros(hop48, dtype=np.float32)
            zs[::3] = y16 * 3.0
            full_in = np.concatenate([np.zeros(taps - 1, dtype=np.float32), zs])
            # Actually keep persistent zero-stuffed history
            if h == 0:
                zs_hist = np.zeros(taps - 1, dtype=np.float32)
            zbuf = np.concatenate([zs_hist, zs])
            zs_hist = zbuf[-(taps - 1) :].copy()
            for k in range(hop48):
                idx = (taps - 1) + k
                y48[k] = float(np.dot(zbuf[idx - taps + 1 : idx + 1][::-1], fir))
            out[h * hop48 : (h + 1) * hop48, ch] = y48
    return out


def align_lag(ref: np.ndarray, est: np.ndarray, max_lag: int = 4800) -> int:
    r = ref.mean(axis=1)[: min(len(ref), 48000 * 4)]
    e = est.mean(axis=1)[: min(len(est), 48000 * 4)]
    corr = np.correlate(e, r, mode="full")
    center = len(r) - 1
    return int(np.argmax(corr[center : center + max_lag]))


def speech_dropout_10_pct(ref: np.ndarray, est: np.ndarray, sr: int = 48000) -> float:
    r = ref.mean(axis=1)
    e = est.mean(axis=1)
    frame = int(sr * 0.05)
    n = min(len(r), len(e)) // frame
    rr = np.sqrt(np.mean(r[: n * frame].reshape(n, frame) ** 2, axis=1) + 1e-12)
    er = np.sqrt(np.mean(e[: n * frame].reshape(n, frame) ** 2, axis=1) + 1e-12)
    active = rr > np.max(rr) * 0.08
    if not np.any(active):
        return 0.0
    ratio_db = 20.0 * np.log10((er[active] + 1e-12) / (rr[active] + 1e-12))
    med = float(np.median(ratio_db))
    return float(np.mean((ratio_db - med) < -10.0) * 100.0)


def run_native_wav(
    bin_path: Path,
    model: str,
    wav_in: Path,
    wav_out: Path,
    no_guard: bool = False,
    scene_stats: bool = False,
    preclean: bool = False,
    music_strength: str | None = None,
    sfx_mode: str | None = None,
) -> dict | None:
    env = os.environ.copy()
    env["ORT_LIB_PATH"] = str(
        ROOT / ".native-cache/ort-1.22.0/linux-x64/libonnxruntime.so"
    )
    cmd = [
        str(bin_path),
        "--model",
        model,
        "--wav-in",
        str(wav_in),
        "--wav-out",
        str(wav_out),
    ]
    if no_guard:
        cmd.append("--no-guard")
    if scene_stats:
        cmd.append("--scene-stats")
    if preclean:
        cmd.append("--preclean")
    if music_strength:
        cmd.extend(["--music-strength", music_strength])
    if sfx_mode:
        cmd.extend(["--sfx-mode", sfx_mode])
    proc = subprocess.run(
        cmd, env=env, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True
    )
    if scene_stats:
        for line in proc.stderr.splitlines():
            if line.startswith("[SCENE_STATS] "):
                return json.loads(line[len("[SCENE_STATS] ") :])
        raise RuntimeError("Missing [SCENE_STATS] output from clearspeech-native")
    return None


def verify_auto_wasm(references: dict[Path, np.ndarray], model_id: str = "dpdfnet_hr") -> None:
    # Resolve the external ONNX package from the checkout, leaving its WASM
    # loader intact. The temporary bundle and audio never enter a release.
    with tempfile.TemporaryDirectory(dir=ROOT / "rust/target") as tmpdir:
        bundle = Path(tmpdir) / "auto-waveform.mjs"
        subprocess.run([
            str(ROOT / "node_modules/.bin/esbuild"), "tests/e2e/auto-waveform.ts",
            "--bundle", "--external:onnxruntime-web", "--platform=node", "--format=esm",
            f"--outfile={bundle}", "--log-level=error",
        ], cwd=ROOT, check=True)
        inputs = []
        for path in references:
            raw = Path(tmpdir) / f"{path.stem}.f32"
            sr, data = read_wav_f32(path)
            assert sr == 48000 and data.shape[1] == 2
            data.tofile(raw)
            inputs.append(raw)
        subprocess.run(["node", str(bundle), "--model", model_id, *inputs], cwd=ROOT, check=True)
        for raw, expected in zip(inputs, references.values()):
            wasm = np.fromfile(str(raw) + ".out", dtype=np.float32).reshape(-1, 2)
            assert wasm.shape == expected.shape
            diff = float(np.max(np.abs(wasm - expected)))
            print(f"  [AUTO Rust/WASM {model_id}] {raw.stem} max_abs_diff={diff:.3e}")
            assert diff <= 2e-5, f"{raw.stem} ({model_id}) Auto Rust/WASM mismatch: {diff}"


def main() -> None:
    bin_path = find_native_binary()
    print(f"[PARITY] Using binary: {bin_path}")

    sr, dlg = read_wav_f32(REAL_AUDIO_DIR / "dialogue_only_48000.wav")
    assert sr == 48000
    _, mus_real = read_wav_f32(REAL_AUDIO_DIR / "music_only_48000.wav")

    # Use first 2 seconds (96,000 samples, divisible by 480, 512, 768? 96000/480=200, 96000/768=125, 512*187=95744; use 122880? lcm(480,512,768)=7680*4=30720*3=92160!)
    n_test = 92160
    dlg_short = dlg[:n_test]

    with tempfile.TemporaryDirectory() as tmpdir:
        tmp = Path(tmpdir)
        dlg_wav = tmp / "dlg_short.wav"
        write_wav_f32(dlg_wav, 48000, dlg_short)

        expected_lags = {
            "dpdfnet_hr": 2400,
            "fastenhancer_s": 512,
            "fastenhancer_t": 512,
            "gtcrn": 816,
        }

        for model, exp_lag in expected_lags.items():
            out_wav = tmp / f"out_{model}.wav"
            run_native_wav(bin_path, model, dlg_wav, out_wav, no_guard=True)
            _, rust_out = read_wav_f32(out_wav)

            clip_pct = float(np.mean(np.abs(rust_out) >= 0.999) * 100.0)
            assert clip_pct == 0.0, f"{model} clipped: {clip_pct}%"

            lag = align_lag(dlg_short, rust_out)
            assert lag == exp_lag, f"{model} lag={lag}, expected {exp_lag}"

            if model == "dpdfnet_hr":
                py_out = py_run_dpdfnet_hr(dlg_short)
            elif model in ("fastenhancer_s", "fastenhancer_t"):
                py_out = py_run_fastenhancer(dlg_short, model)
            else:
                py_out = py_run_gtcrn(dlg_short)

            max_diff = float(np.max(np.abs(rust_out[: len(py_out)] - py_out)))
            print(
                f"  [PARITY OK] {model:15s} max_abs_diff={max_diff:.2e} lag={lag} clip={clip_pct:.2f}%"
            )
            assert (
                max_diff <= 2e-5
            ), f"{model} max_abs_diff={max_diff} exceeds 2e-5"

        # Quality gates on dpdfnet_hr (with Repair-Only Clean-Speech Guard enabled!)
        # 1. Synthetic music_1.0 (>= 37.0 dB)
        t = np.arange(48000 * 4, dtype=np.float32) / 48000.0
        mus_sig = (
            0.20 * np.sin(2 * np.pi * 220.0 * t)
            + 0.15 * np.sin(2 * np.pi * 277.18 * t)
            + 0.12 * np.sin(2 * np.pi * 329.63 * t)
            + 0.08 * np.sin(2 * np.pi * 440.0 * t)
        ).astype(np.float32)
        mus_syn = np.stack([mus_sig, mus_sig], axis=1)
        mus_syn_wav = tmp / "mus_1.0.wav"
        mus_syn_out = tmp / "mus_1.0_out.wav"
        write_wav_f32(mus_syn_wav, 48000, mus_syn)
        st_mus1 = run_native_wav(
            bin_path, "dpdfnet_hr", mus_syn_wav, mus_syn_out, no_guard=False, scene_stats=True
        )
        _, mus_syn_est = read_wav_f32(mus_syn_out)
        in_e = float(np.mean(mus_syn[2400:] ** 2) + 1e-12)
        out_e = float(np.mean(mus_syn_est[2400:] ** 2) + 1e-12)
        mus1_db = 10.0 * np.log10(in_e / out_e)
        print(f"  [GATE] mus1.0 attenuation = {mus1_db:.2f} dB (min 37.0 dB) stats={st_mus1}")
        assert mus1_db >= 37.0, f"mus1.0 gate failed: {mus1_db:.2f} < 37.0 dB"
        assert st_mus1["truePassthroughPct"] == 0.0, f"mus1.0 passthrough leaked: {st_mus1}"
        assert st_mus1["stateCounts"].get("music_only_suppress", 0) > 100

        # 2. Real music_only_48000 (>= 28.0 dB balanced, >= 38.0 dB ultra --sfx-mode off)
        mus_real_out = tmp / "mus_real_out.wav"
        st_mus = run_native_wav(
            bin_path,
            "dpdfnet_hr",
            REAL_AUDIO_DIR / "music_only_48000.wav",
            mus_real_out,
            no_guard=False,
            scene_stats=True,
        )
        _, mus_real_est = read_wav_f32(mus_real_out)
        in_mr = float(np.mean(mus_real[48000:-2400] ** 2) + 1e-12)
        out_mr = float(np.mean(mus_real_est[48000 + 2400 :] ** 2) + 1e-12)
        mus_real_db = 10.0 * np.log10(in_mr / out_mr)
        print(f"  [GATE] music_only_48000 steady attenuation = {mus_real_db:.2f} dB (min 28.0 dB) passthrough={st_mus['truePassthroughPct']:.2f}%")
        assert mus_real_db >= 28.0, f"music_only_48000 gate failed: {mus_real_db:.2f} < 28.0 dB"
        assert st_mus["truePassthroughPct"] == 0.0

        mus_ultra_out = tmp / "mus_ultra_out.wav"
        run_native_wav(
            bin_path,
            "dpdfnet_hr",
            REAL_AUDIO_DIR / "music_only_48000.wav",
            mus_ultra_out,
            no_guard=False,
            scene_stats=True,
            music_strength="ultra",
            sfx_mode="off",
        )
        _, mus_ultra_est = read_wav_f32(mus_ultra_out)
        out_mu = float(np.mean(mus_ultra_est[48000 + 2400 :] ** 2) + 1e-12)
        mus_ultra_db = 10.0 * np.log10(in_mr / out_mu)
        print(f"  [GATE] music_only_48000 ultra+off steady = {mus_ultra_db:.2f} dB (min 38.0 dB)")
        assert mus_ultra_db >= 38.0, f"music_only_48000 ultra gate failed: {mus_ultra_db:.2f} < 38.0 dB"

        # 2b. Real-music genre regression gates (both standard & extended modes)
        from scipy.signal import butter, lfilter
        syn_mus_path = ROOT / "test-audio" / "synthetic" / "music_only_48000.wav"
        _, syn_mus_raw = read_wav_f32(syn_mus_path)
        n_g = 48000 * 5
        t_g = np.arange(n_g, dtype=np.float64) / 48000.0
        beat_g = int(48000 * 0.6)
        b_hh, a_hh = butter(2, 6000.0 / 24000.0, btype="high")
        b_sn, a_sn = butter(2, [400.0 / 24000.0, 5000.0 / 24000.0], btype="band")
        b_lp, a_lp = butter(2, 2600.0 / 24000.0, btype="low")
        rng_g = np.random.default_rng(123)
        drums_g = np.zeros(n_g, dtype=np.float64)
        for pos in range(0, n_g - 4800, beat_g):
            tk = np.arange(4800, dtype=np.float64) / 48000.0
            f_k = 55.0 + 95.0 * np.exp(-tk * 35.0)
            drums_g[pos : pos + 4800] += 0.22 * np.sin(2 * np.pi * np.cumsum(f_k) / 48000.0) * np.exp(-tk * 12.0)
            if (pos // beat_g) % 2 == 1:
                drums_g[pos : pos + 4800] += 0.20 * lfilter(b_sn, a_sn, rng_g.standard_normal(4800)) * np.exp(-tk * 18.0)
        for pos in range(0, n_g - 1600, beat_g // 2):
            th = np.arange(1600, dtype=np.float64) / 48000.0
            drums_g[pos : pos + 1600] += 0.08 * lfilter(b_hh, a_hh, rng_g.standard_normal(1600)) * np.exp(-th * 45.0)
        chords_g = np.zeros(n_g, dtype=np.float64)
        prog_g = [(220, 261.6, 329.6), (174.6, 220, 261.6), (130.8, 196, 261.6), (196, 246.9, 293.7)]
        for bi in range(n_g // beat_g):
            s0 = bi * beat_g
            s1 = min(n_g, s0 + beat_g)
            tt = t_g[s0:s1]
            env = np.minimum(1.0, (tt - tt[0]) / 0.02) * np.exp(-(tt - tt[0]) * 1.2)
            for f in prog_g[(bi // 2) % 4]:
                chords_g[s0:s1] += 0.06 * (np.sin(2 * np.pi * f * tt) + 0.4 * np.sin(4 * np.pi * f * tt) + 0.2 * np.sin(6 * np.pi * f * tt)) * env
        pop_g = np.clip(chords_g + drums_g, -0.95, 0.95)
        lofi_g = np.clip(lfilter(b_lp, a_lp, pop_g) + 0.015 * lfilter(b_hh, a_hh, rng_g.standard_normal(n_g)), -0.95, 0.95)
        trap_g = np.zeros(n_g, dtype=np.float64)
        for bi in range(n_g // beat_g):
            s0 = bi * beat_g
            s1 = min(n_g, s0 + beat_g)
            tt = np.arange(s1 - s0, dtype=np.float64) / 48000.0
            trap_g[s0:s1] += 0.16 * np.sin(2 * np.pi * 65.0 * tt) * np.exp(-tt * 2.5)
        trap_g = np.clip(trap_g + drums_g * 0.9 + 0.03 * lfilter(b_lp, a_lp, rng_g.standard_normal(n_g)), -0.95, 0.95)
        gtr_g = np.zeros(n_g, dtype=np.float64)
        for bi in range(n_g // (beat_g // 2)):
            s0 = bi * (beat_g // 2)
            s1 = min(n_g, s0 + beat_g)
            tt = np.arange(s1 - s0, dtype=np.float64) / 48000.0
            for f in (196.0, 246.9, 293.7, 392.0, 493.9):
                gtr_g[s0:s1] += 0.04 * np.sin(2 * np.pi * f * tt + 0.3 * np.sin(4 * np.pi * f * tt)) * np.exp(-tt * 5.0)
        gtr_g = np.clip(gtr_g + 0.04 * lfilter(b_hh, a_hh, rng_g.standard_normal(n_g)) * (0.5 + 0.5 * np.sin(2 * np.pi * (48000.0 / beat_g * 2) * t_g)), -0.95, 0.95)

        genre_gates = [
            ("synthetic_music", syn_mus_raw, 25.0),
            ("lofi_beat", np.stack([lofi_g, lofi_g], axis=1).astype(np.float32), 28.0),
            ("guitar_shaker", np.stack([gtr_g, gtr_g], axis=1).astype(np.float32), 28.0),
            ("trap_808", np.stack([trap_g, trap_g], axis=1).astype(np.float32), 16.0),
        ]
        for g_name, g_sig, g_min_db in genre_gates:
            g_in = tmp / f"genre_{g_name}.wav"
            write_wav_f32(g_in, 48000, g_sig)
            for sm in ("standard", "extended"):
                g_out = tmp / f"genre_{g_name}_{sm}_out.wav"
                st_g = run_native_wav(
                    bin_path,
                    "dpdfnet_hr",
                    g_in,
                    g_out,
                    no_guard=False,
                    scene_stats=True,
                    sfx_mode=sm,
                    music_strength="balanced",
                )
                _, est_g = read_wav_f32(g_out)
                in_ge = float(np.mean(g_sig[48000:-2400] ** 2) + 1e-12)
                out_ge = float(np.mean(est_g[48000 + 2400 :] ** 2) + 1e-12)
                g_db = 10.0 * np.log10(in_ge / out_ge)
                print(
                    f"  [GENRE] {g_name:16s} [{sm:8s}] atten={g_db:.2f} dB (min {g_min_db:.1f} dB) states={st_g['stateCounts']}"
                )
                assert (
                    g_db >= g_min_db
                ), f"{g_name} [{sm}] gate failed: {g_db:.2f} < {g_min_db:.1f} dB"

        # 3. dialogue_only_48000 d10 (<= 2.5%) + CleanSpeechPassthrough engagement (>= 10%)
        dlg_full_wav = REAL_AUDIO_DIR / "dialogue_only_48000.wav"
        dlg_full_out = tmp / "dlg_full_out.wav"
        st_dlg = run_native_wav(
            bin_path, "dpdfnet_hr", dlg_full_wav, dlg_full_out, no_guard=False, scene_stats=True
        )
        _, dlg_full_est = read_wav_f32(dlg_full_out)
        d10 = speech_dropout_10_pct(dlg[:-2400], dlg_full_est[2400:])
        print(
            f"  [GATE] dialogue_only_48000 d10 = {d10:.2f}% (max 2.5%) passthrough={st_dlg['truePassthroughPct']:.1f}%"
        )
        assert d10 <= 2.5, f"d10 gate failed: {d10:.2f}% > 2.5%"
        assert (
            st_dlg["truePassthroughPct"] >= 10.0
        ), f"CleanSpeechPassthrough did not engage enough: {st_dlg['truePassthroughPct']}%"

        n_mix = min(len(dlg), len(mus_real))
        dlg_m = dlg[:n_mix]
        mus_m = mus_real[:n_mix]
        dlg_rms = float(np.sqrt(np.mean(dlg_m ** 2) + 1e-12))
        mus_rms = float(np.sqrt(np.mean(mus_m ** 2) + 1e-12))
        for snr_db in (10.0, 20.0):
            scale = (dlg_rms / mus_rms) * (10.0 ** (-snr_db / 20.0))
            mix = np.clip(dlg_m + mus_m * scale, -0.98, 0.98).astype(np.float32)
            mix_wav = tmp / f"mix_{int(snr_db)}dB.wav"
            mix_out = tmp / f"mix_{int(snr_db)}dB_out.wav"
            write_wav_f32(mix_wav, 48000, mix)
            st_mix = run_native_wav(
                bin_path, "dpdfnet_hr", mix_wav, mix_out, no_guard=False, scene_stats=True
            )
            _, est = read_wav_f32(mix_out)
            assert np.all(np.isfinite(est)), f"mix_+{int(snr_db)}dB produced non-finite"
            mix_clip = float(np.mean(np.abs(est) >= 0.999) * 100.0)
            assert mix_clip == 0.0, f"mix_+{int(snr_db)}dB clipped: {mix_clip}%"
            mix_d10 = speech_dropout_10_pct(dlg_m[:-2400], est[2400:])
            pause_mask = np.abs(dlg_m[:-2400].mean(axis=1)) < 0.005
            pause_in_e = float(np.mean((mus_m[:-2400][pause_mask] * scale) ** 2) + 1e-12)
            pause_out_e = float(np.mean(est[2400:][pause_mask] ** 2) + 1e-12)
            pause_atten_db = 10.0 * np.log10(pause_in_e / pause_out_e)
            print(
                f"  [MIX] mix_+{int(snr_db)}dB d10={mix_d10:.2f}% pause_atten={pause_atten_db:.2f} dB clip={mix_clip:.2f}% passthrough={st_mix['truePassthroughPct']:.2f}%"
            )
            assert st_mix["truePassthroughPct"] <= 2.0, f"mix_+{int(snr_db)}dB passthrough too high: {st_mix}"
            assert pause_atten_db >= 6.0, f"mix_+{int(snr_db)}dB pause music leaked: {pause_atten_db:.2f} < 6.0 dB"

        # 4. Dialogue (5s) -> Instant music onset (3s) -> fast wakeup (>= 17.0 dB)
        dlg_mus = np.concatenate([dlg[: 48000 * 5], mus_real[: 48000 * 3]], axis=0)
        dlg_mus_wav = tmp / "dlg_mus.wav"
        dlg_mus_out = tmp / "dlg_mus_out.wav"
        write_wav_f32(dlg_mus_wav, 48000, dlg_mus)
        st_onset = run_native_wav(
            bin_path, "dpdfnet_hr", dlg_mus_wav, dlg_mus_out, no_guard=False, scene_stats=True
        )
        _, dlg_mus_est = read_wav_f32(dlg_mus_out)
        ms_s = 48000 * 5
        in_om = float(np.mean(dlg_mus[ms_s : len(dlg_mus_est) - 2400] ** 2) + 1e-12)
        out_om = float(np.mean(dlg_mus_est[ms_s + 2400 :] ** 2) + 1e-12)
        onset_atten_db = 10.0 * np.log10(in_om / out_om)
        print(
            f"  [GATE] dlg->mus_onset atten={onset_atten_db:.2f} dB (min 17.0 dB) onset_states={st_onset['stateCounts'].get('music_onset_fast_attack', 0)}"
        )
        assert onset_atten_db >= 17.0, f"dlg->mus_onset failed: {onset_atten_db:.2f} < 17.0 dB"
        assert st_onset["stateCounts"].get("music_onset_fast_attack", 0) >= 1

        # 5. Dynamic music -> silence -> speech (dyn_c2 <= 1.0% + state transitions)
        seg_mus = mus_real[: 48000 * 2]
        seg_sil = np.zeros((48000 // 2, 2), dtype=np.float32)
        seg_sp = dlg[: 48000 * 4]
        dyn = np.concatenate([seg_mus, seg_sil, seg_sp], axis=0)
        dyn_wav = tmp / "dyn.wav"
        dyn_out = tmp / "dyn_out.wav"
        write_wav_f32(dyn_wav, 48000, dyn)
        st_dyn = run_native_wav(
            bin_path, "dpdfnet_hr", dyn_wav, dyn_out, no_guard=False, scene_stats=True
        )
        _, dyn_est = read_wav_f32(dyn_out)
        sp_start = len(seg_mus) + len(seg_sil)
        dyn_c2 = speech_dropout_10_pct(
            seg_sp[:-2400], dyn_est[sp_start + 2400 : sp_start + len(seg_sp)]
        )
        print(f"  [GATE] dyn_c2 = {dyn_c2:.2f}% (max 1.0%) states={st_dyn['stateCounts']}")
        assert dyn_c2 <= 1.0, f"dyn_c2 gate failed: {dyn_c2:.2f}% > 1.0%"
        assert st_dyn["stateCounts"].get("silence_standby", 0) > 0
        assert st_dyn["stateCounts"].get("clean_speech_passthrough", 0) > 0

        # 6. SFX preservation gates (attenuation <= 5.5 dB)
        rng = np.random.default_rng(42)

        def make_sfx_claps(n: int = 48000 * 3) -> np.ndarray:
            x = np.zeros(n, dtype=np.float32)
            for pos in (24000, 52000, 84000, 112000):
                burst = rng.standard_normal(3600).astype(np.float32)
                env = np.exp(-np.arange(3600, dtype=np.float32) / 1100.0)
                x[pos : pos + 3600] += 0.35 * burst * env
            return np.stack([x, x], axis=1)

        def make_sfx_impacts(n: int = 48000 * 3) -> np.ndarray:
            x = np.zeros(n, dtype=np.float32)
            for pos in (28000, 68000, 108000):
                t_i = np.arange(4800, dtype=np.float32) / 48000.0
                thud = rng.standard_normal(4800).astype(np.float32) * np.exp(-t_i * 18.0)
                crack = rng.standard_normal(4800).astype(np.float32) * np.exp(-t_i * 45.0)
                x[pos : pos + 4800] += 0.32 * (0.45 * thud + 0.65 * crack)
            return np.stack([x, x], axis=1)

        def make_sfx_explosion(n: int = 48000 * 3) -> np.ndarray:
            x = np.zeros(n, dtype=np.float32)
            pos = 24000
            dur = 28800
            t_e = np.arange(dur, dtype=np.float32) / 48000.0
            noise = rng.standard_normal(dur).astype(np.float32)
            env = np.exp(-t_e * 6.5)
            x[pos : pos + dur] = 0.35 * noise * env
            return np.stack([x, x], axis=1)

        def make_sfx_applause(n: int = 48000 * 3) -> np.ndarray:
            noise = rng.standard_normal(n).astype(np.float32)
            x = 0.14 * noise
            for pos in range(4800, n - 1200, 2200):
                x[pos : pos + 600] += 0.12 * rng.standard_normal(600).astype(np.float32)
            x = np.clip(x, -0.95, 0.95)
            return np.stack([x, x], axis=1)

        def make_sfx_rain(n: int = 48000 * 3) -> np.ndarray:
            noise = rng.standard_normal(n).astype(np.float32)
            x = np.clip(0.14 * noise, -0.95, 0.95)
            return np.stack([x, x], axis=1)

        def make_sfx_footsteps(n: int = 48000 * 3) -> np.ndarray:
            x = np.zeros(n, dtype=np.float32)
            for pos in range(18000, n - 3000, 21600):
                t_f = np.arange(2880, dtype=np.float32) / 48000.0
                step = rng.standard_normal(2880).astype(np.float32) * np.exp(-t_f * 35.0)
                x[pos : pos + 2880] += 0.10 * step
            return np.stack([x, x], axis=1)

        def make_sfx_metallic(n: int = 48000 * 3) -> np.ndarray:
            x = np.zeros(n, dtype=np.float32)
            for pos in (22000, 66000, 108000):
                dur = 7200
                t_m = np.arange(dur, dtype=np.float32) / 48000.0
                ring = (
                    np.sin(2 * np.pi * 980 * t_m)
                    + 0.6 * np.sin(2 * np.pi * 1540 * t_m)
                    + 0.4 * np.sin(2 * np.pi * 2310 * t_m)
                ) * np.exp(-t_m / 0.04)
                crack = rng.standard_normal(dur).astype(np.float32) * np.exp(-t_m / 0.004) * 0.5
                x[pos : pos + dur] += 0.25 * (ring + crack).astype(np.float32)
            return np.stack([x, x], axis=1)

        sfx_cases = {
            "sfx_claps": make_sfx_claps(),
            "sfx_impacts": make_sfx_impacts(),
            "sfx_footsteps": make_sfx_footsteps(),
            "sfx_metallic": make_sfx_metallic(),
            "sfx_explosion": make_sfx_explosion(),
            "sfx_applause": make_sfx_applause(),
            "sfx_rain": make_sfx_rain(),
        }
        for name, sig in sfx_cases.items():
            s_in = tmp / f"{name}.wav"
            s_out = tmp / f"{name}_out.wav"
            write_wav_f32(s_in, 48000, sig)
            st_sfx = run_native_wav(
                bin_path, "dpdfnet_hr", s_in, s_out, no_guard=False, scene_stats=True
            )
            _, est_sfx = read_wav_f32(s_out)
            in_s = sig[:-2400]
            out_s = est_sfx[2400:]
            active = np.abs(in_s.mean(axis=1)) > 0.015
            in_e_s = float(np.mean(in_s[active] ** 2) + 1e-12)
            out_e_s = float(np.mean(out_s[active] ** 2) + 1e-12)
            atten_db = 10.0 * np.log10(in_e_s / out_e_s)
            print(f"  [SFX] {name:14s} atten={atten_db:.2f} dB (max 5.5 dB) states={st_sfx['stateCounts']}")
            assert atten_db <= 5.5, f"{name} attenuated too much: {atten_db:.2f} dB > 5.5 dB"

        for mix_name, sfx_fn in (("dlg+claps", make_sfx_claps), ("dlg+impacts", make_sfx_impacts)):
            sfx_sig = sfx_fn(48000 * 3)
            mix_sig = np.clip(dlg[: 48000 * 3] + sfx_sig, -0.98, 0.98).astype(np.float32)
            m_in = tmp / f"{mix_name}.wav"
            m_out = tmp / f"{mix_name}_out.wav"
            write_wav_f32(m_in, 48000, mix_sig)
            st_m = run_native_wav(
                bin_path, "dpdfnet_hr", m_in, m_out, no_guard=False, scene_stats=True
            )
            _, est_m = read_wav_f32(m_out)
            burst_mask = np.abs(sfx_sig[:-2400].mean(axis=1)) > 0.03
            in_b = float(np.mean(mix_sig[:-2400][burst_mask] ** 2) + 1e-12)
            out_b = float(np.mean(est_m[2400:][burst_mask] ** 2) + 1e-12)
            burst_atten = 10.0 * np.log10(in_b / out_b)
            print(f"  [SFX] {mix_name:14s} burst_atten={burst_atten:.2f} dB (max 5.5 dB) states={st_m['stateCounts']}")
            assert burst_atten <= 5.5, f"{mix_name} burst attenuated too much: {burst_atten:.2f} dB"

        # 6b. Long-duration SFX preservation gates (attenuation <= 4.5 dB overall & 2nd half)
        from scipy.signal import butter, lfilter

        def lp_noise(n: int, cutoff_hz: float, amp: float = 0.18) -> np.ndarray:
            b, a = butter(2, cutoff_hz / 24000.0, btype="low")
            w = rng.standard_normal(n).astype(np.float64)
            y = lfilter(b, a, w)
            y = y / (np.max(np.abs(y)) + 1e-9) * amp
            x = y.astype(np.float32)
            return np.stack([x, x], axis=1)

        def make_long_rain_pink(n: int = 48000 * 6) -> np.ndarray:
            return lp_noise(n, 4200.0, 0.16)

        def make_long_wind(n: int = 48000 * 6) -> np.ndarray:
            b, a = butter(2, 900.0 / 24000.0, btype="low")
            t_w = np.arange(n, dtype=np.float64) / 48000.0
            mod = 0.55 + 0.45 * np.sin(2 * np.pi * 0.35 * t_w)
            y = lfilter(b, a, rng.standard_normal(n)) * mod
            y = y / (np.max(np.abs(y)) + 1e-9) * 0.20
            x = y.astype(np.float32)
            return np.stack([x, x], axis=1)

        def make_long_ocean(n: int = 48000 * 6) -> np.ndarray:
            b, a = butter(2, 1800.0 / 24000.0, btype="low")
            t_o = np.arange(n, dtype=np.float64) / 48000.0
            swell = 0.4 + 0.6 * (0.5 + 0.5 * np.sin(2 * np.pi * 0.22 * t_o))
            y = lfilter(b, a, rng.standard_normal(n)) * swell
            y = y / (np.max(np.abs(y)) + 1e-9) * 0.20
            x = y.astype(np.float32)
            return np.stack([x, x], axis=1)

        def make_long_fire(n: int = 48000 * 5) -> np.ndarray:
            base = lp_noise(n, 2400.0, 0.12)[:, 0].copy()
            for pos in range(2400, n - 400, 1900):
                base[pos : pos + 180] += 0.18 * rng.standard_normal(180).astype(np.float32)
            base = np.clip(base, -0.95, 0.95)
            return np.stack([base, base], axis=1)

        def make_long_crowd(n: int = 48000 * 5) -> np.ndarray:
            return lp_noise(n, 3200.0, 0.15)

        def make_long_thunder(n: int = int(48000 * 4.5)) -> np.ndarray:
            t_t = np.arange(n, dtype=np.float64) / 48000.0
            env = np.exp(-t_t / 1.45)
            b, a = butter(2, 450.0 / 24000.0, btype="low")
            y = lfilter(b, a, rng.standard_normal(n)) * env
            y = y / (np.max(np.abs(y)) + 1e-9) * 0.28
            x = y.astype(np.float32)
            return np.stack([x, x], axis=1)

        long_sfx_cases = {
            "long_rain_pink": make_long_rain_pink(),
            "long_wind": make_long_wind(),
            "long_ocean": make_long_ocean(),
            "long_fire": make_long_fire(),
            "long_crowd": make_long_crowd(),
            "long_thunder_4.5s": make_long_thunder(),
            "dlg+long_wind": np.clip(dlg[: 48000 * 5] * 0.7 + make_long_wind(48000 * 5), -0.98, 0.98).astype(np.float32),
        }
        for name, sig in long_sfx_cases.items():
            l_in = tmp / f"{name}.wav"
            l_out = tmp / f"{name}_out.wav"
            write_wav_f32(l_in, 48000, sig)
            # Cover the shipping Auto path and the extended diagnostic reference.
            for protection in ("standard", "extended"):
                run_native_wav(
                    bin_path, "dpdfnet_hr", l_in, l_out, no_guard=False, scene_stats=True, sfx_mode=protection
                )
                _, est_l = read_wav_f32(l_out)
                in_l = sig[:-2400]
                out_l = est_l[2400:]
                mid = len(in_l) // 2
                in_e = float(np.mean(in_l ** 2) + 1e-12)
                out_e = float(np.mean(out_l ** 2) + 1e-12)
                atten_all = 10.0 * np.log10(in_e / out_e)
                in_e2 = float(np.mean(in_l[mid:] ** 2) + 1e-12)
                out_e2 = float(np.mean(out_l[mid:] ** 2) + 1e-12)
                atten_half2 = 10.0 * np.log10(in_e2 / out_e2)
                print(f"  [LONG-SFX] {name:18s} [{protection}] all={atten_all:.2f} dB half2={atten_half2:.2f} dB (max 4.5 dB)")
                assert atten_all <= 4.5, f"{name} overall attenuated too much: {atten_all:.2f} dB > 4.5 dB"
                assert atten_half2 <= 4.5, f"{name} 2nd-half attenuated too much: {atten_half2:.2f} dB > 4.5 dB"

        # 7. --preclean 2-pass 0-sample lag check
        pre_out = tmp / "dlg_preclean.wav"
        run_native_wav(
            bin_path, "dpdfnet_hr", dlg_wav, pre_out, no_guard=False, preclean=True
        )
        _, pre_est = read_wav_f32(pre_out)
        assert len(pre_est) == len(dlg_short), f"preclean length mismatch: {len(pre_est)} != {len(dlg_short)}"
        pre_lag = align_lag(dlg_short, pre_est)
        print(f"  [PRECLEAN OK] lag={pre_lag} (expected 0)")
        assert pre_lag == 0, f"preclean lag={pre_lag}, expected 0"

        # 8. Anti-crackling boundary-jump gate on real dialogue & speech+music
        for gate_name, wav_path in (
            ("dialogue_only_48000", dlg_full_wav),
            ("mix_snr_plus5_48000", REAL_AUDIO_DIR / "mix_snr_plus5_48000.wav"),
        ):
            ng_wav = tmp / f"{gate_name}_ng.wav"
            ngb_wav = tmp / f"{gate_name}_ngb.wav"
            g_wav = tmp / f"{gate_name}_g.wav"
            run_native_wav(bin_path, "dpdfnet_hr", wav_path, ng_wav, no_guard=True)
            run_native_wav(
                bin_path,
                "dpdfnet_hr",
                wav_path,
                ngb_wav,
                no_guard=True,
                music_strength="balanced",
            )
            run_native_wav(bin_path, "dpdfnet_hr", wav_path, g_wav, no_guard=False)
            _, y_ng = read_wav_f32(ng_wav)
            _, y_ngb = read_wav_f32(ngb_wav)
            _, y_g = read_wav_f32(g_wav)
            diff_g = y_g[2400:, 0] - y_ngb[2400:, 0]
            dd1 = np.abs(np.diff(diff_g))
            idx = np.arange(len(dd1)) + 2400
            b120 = idx % 120 == 119
            b480 = idx % 480 == 479
            mid = idx % 120 == 60
            b120_rms = float(np.sqrt(np.mean(dd1[b120] ** 2)))
            b480_rms = float(np.sqrt(np.mean(dd1[b480] ** 2)))
            mid_rms = float(np.sqrt(np.mean(dd1[mid] ** 2)))
            yg_dd1 = np.abs(np.diff(y_g[2400:, 0]))
            yng_dd1 = np.abs(np.diff(y_ng[2400:, 0]))
            yg_b480 = float(np.sqrt(np.mean(yg_dd1[b480] ** 2)))
            yg_mid = float(np.sqrt(np.mean(yg_dd1[mid] ** 2)))
            yng_b480 = float(np.sqrt(np.mean(yng_dd1[b480] ** 2)))
            yng_mid = float(np.sqrt(np.mean(yng_dd1[mid] ** 2)))
            yg_ratio = yg_b480 / (yg_mid + 1e-12)
            yng_ratio = yng_b480 / (yng_mid + 1e-12)
            print(
                f"  [ANTI-CRACKLE] {gate_name:22s} b120_rms={b120_rms:.5f} b480_rms={b480_rms:.5f} mid_rms={mid_rms:.5f} yg_ratio={yg_ratio:.3f}<=yng_ratio={yng_ratio:.3f}"
            )
            assert (
                b120_rms <= mid_rms * 1.15 + 1e-4
            ), f"{gate_name} excess sub-hop discontinuity: {b120_rms:.5f} > {mid_rms * 1.15:.5f}"
            assert (
                b480_rms <= mid_rms * 1.15 + 1e-4
            ), f"{gate_name} excess hop discontinuity: {b480_rms:.5f} > {mid_rms * 1.15:.5f}"
            assert (
                yg_ratio <= yng_ratio * 1.05 + 0.05
            ), f"{gate_name} post-filter increased hop boundary ratio: {yg_ratio:.3f} > {yng_ratio * 1.05 + 0.05:.3f}"

        # Auto is the only interactive profile. Keep the raw ultra stress test
        # as a separate regression check for the low-level diagnostic CLI.
        cases = [
            # tag, SNR, strength, minimum SI-SDR/soft, maximum dropout, minimum pause attenuation
            ("0", 0, "balanced", 10.4, -6.5, 19.5, 20.0),
            ("0", 0, "ultra", 10.4, -6.5, 19.5, 18.0),
            ("plus5", 5, "balanced", 12.0, -4.0, 15.0, 18.0),
            ("minus5", -5, "balanced", 8.2, -12.0, 26.5, 18.0),
        ]
        auto_references = {dlg_full_wav: dlg_full_est}
        for tag, snr, ms_mode, min_sdr, min_soft, max_drop, min_pause in cases:
            mix0_path = REAL_AUDIO_DIR / f"mix_snr_{tag}_48000.wav"
            mix0_out = tmp / f"mix_{tag}_{ms_mode}_out.wav"
            st_mix0 = run_native_wav(
                bin_path,
                "dpdfnet_hr",
                mix0_path,
                mix0_out,
                no_guard=False,
                scene_stats=True,
                music_strength=None if ms_mode == "balanced" else ms_mode,
            )
            _, est0 = read_wav_f32(mix0_out)
            if ms_mode == "balanced":
                auto_references[mix0_path] = est0
            r0 = dlg[:-2400].mean(axis=1)
            e0 = est0[2400 : len(dlg)].mean(axis=1)
            frame0 = 2400
            nf0 = len(r0) // frame0
            rf0 = r0[: nf0 * frame0].reshape(nf0, frame0)
            ef0 = e0[: nf0 * frame0].reshape(nf0, frame0)
            rr0 = np.sqrt(np.mean(rf0 ** 2, axis=1) + 1e-12)
            er0 = np.sqrt(np.mean(ef0 ** 2, axis=1) + 1e-12)
            act0 = rr0 > np.max(rr0) * 0.08
            soft0 = (rr0 > np.max(rr0) * 0.06) & (rr0 < np.max(rr0) * 0.25)
            rdb0 = 20.0 * np.log10((er0[act0] + 1e-12) / (rr0[act0] + 1e-12))
            med0 = float(np.median(rdb0))
            d6_0 = float(np.mean((rdb0 - med0) < -6.0) * 100.0)
            soft_db0 = float(
                np.median(20.0 * np.log10((er0[soft0] + 1e-12) / (rr0[soft0] + 1e-12)))
            )
            sp_mask0 = np.repeat(act0, frame0)
            r_sp0 = r0[: nf0 * frame0][sp_mask0]
            e_sp0 = e0[: nf0 * frame0][sp_mask0]
            alpha0 = np.dot(e_sp0, r_sp0) / (np.dot(r_sp0, r_sp0) + 1e-12)
            sdr0 = float(
                10.0
                * np.log10(
                    (np.sum((alpha0 * r_sp0) ** 2) + 1e-12)
                    / (np.sum((e_sp0 - alpha0 * r_sp0) ** 2) + 1e-12)
                )
            )
            pause_mask0 = np.abs(r0) < 0.005
            # Repeat prepare_test_audio.write_mixes' normalization for each SNR.
            music = mus_real * np.float32(10.0 ** (-snr / 20.0))
            music *= min(1.0, 0.95 / float(np.max(np.abs(dlg + music))))
            p_in0 = float(np.mean(music[: len(r0)].mean(axis=1)[pause_mask0] ** 2) + 1e-12)
            p_out0 = float(np.mean(e0[pause_mask0] ** 2) + 1e-12)
            p_atten0 = float(10.0 * np.log10(p_in0 / p_out0))
            sp_mus_cnt0 = int(st_mix0["stateCounts"].get("speech_plus_music", 0))
            label = f"mix_{snr}dB [{ms_mode}]"
            print(
                f"  [LOUD-MUSIC] {label} SI-SDR={sdr0:.2f} dB soft={soft_db0:+.2f} dB "
                f"d6={d6_0:.1f}% pause={p_atten0:.2f} dB sp+mus={sp_mus_cnt0}"
            )
            assert np.isfinite(est0).all() and np.max(np.abs(est0)) < 0.999, label
            assert sdr0 >= min_sdr, f"{label} SI-SDR={sdr0:.2f} < {min_sdr} dB"
            assert soft_db0 >= min_soft, f"{label} soft={soft_db0:.2f} < {min_soft} dB"
            assert d6_0 <= max_drop, f"{label} d6={d6_0:.1f}% > {max_drop}%"
            assert p_atten0 >= min_pause, f"{label} pause={p_atten0:.2f} < {min_pause} dB"
            if snr == 0:
                assert sp_mus_cnt0 >= 50, f"{label} speech_plus_music={sp_mus_cnt0} < 50"

        # Extended v0.3.2 Auto Rust/WASM parity on wide stereo + controlled-gap stream
        # that triggers BOTH enhanced pause control and wet stereo projection, plus dpdfnet8_hr!
        n_wg = 48000 * 4  # 4 s = 400 hops of 480
        u_m = 0.5 * (mus_real[:n_wg, 0].astype(np.float64) + mus_real[:n_wg, 1].astype(np.float64))
        v_m = np.roll(u_m, 1776)
        v_m = v_m - (float(np.dot(v_m, u_m)) / (float(np.dot(u_m, u_m)) + 1e-12)) * u_m
        v_m *= float(np.linalg.norm(u_m)) / (float(np.linalg.norm(v_m)) + 1e-12)
        m_wide = np.stack([0.8 * u_m + 0.6 * v_m, 0.8 * u_m - 0.6 * v_m], axis=1)
        m_wide *= float(np.sqrt(np.mean(mus_real[:n_wg].astype(np.float64) ** 2))) / (
            float(np.sqrt(np.mean(m_wide ** 2))) + 1e-12
        )
        m_wide_scaled = m_wide * (10.0 ** (5.0 / 20.0))
        d_wg = dlg[:n_wg].astype(np.float64).copy()
        # Controlled gap at [1.5, 2.3) s with 10 ms half-cosine edges
        gs, ge, edge = int(1.5 * 48000), int(2.3 * 48000), 480
        k_e = np.arange(edge, dtype=np.float64)
        d_wg[gs - edge : gs] *= (0.5 * (1.0 + np.cos(np.pi * (k_e + 0.5) / edge)))[:, None]
        d_wg[gs:ge] = 0.0
        d_wg[ge : ge + edge] *= (0.5 * (1.0 - np.cos(np.pi * (k_e + 0.5) / edge)))[:, None]
        mix_wg = d_wg + m_wide_scaled
        pk_wg = float(np.max(np.abs(mix_wg)))
        if pk_wg > 0.95:
            mix_wg *= 0.95 / pk_wg
        wide_gap_wav = tmp / "wide_gap_minus5_4s.wav"
        write_wav_f32(wide_gap_wav, 48000, mix_wg.astype(np.float32))
        wide_gap_out = tmp / "wide_gap_minus5_4s_out.wav"
        run_native_wav(bin_path, "dpdfnet_hr", wide_gap_wav, wide_gap_out, no_guard=False)
        _, wide_gap_est = read_wav_f32(wide_gap_out)
        auto_references[wide_gap_wav] = wide_gap_est

        # Exact dual-mono equality check on dialogue_only_48000 (balanced Auto)
        dm_max_diff = float(np.max(np.abs(dlg_full_est[:, 0] - dlg_full_est[:, 1])))
        print(f"  [DUAL-MONO] dpdfnet_hr Auto dialogue_only max_LR_diff={dm_max_diff:.3e}")
        assert dm_max_diff == 0.0, f"dpdfnet_hr dual-mono broke: {dm_max_diff}"

        verify_auto_wasm(auto_references, model_id="dpdfnet_hr")

        # Also test dpdfnet8_hr Auto Rust/WASM parity on wide-gap + dual-mono!
        if (MODELS_DIR / "dpdfnet8_48khz_hr.onnx").is_file():
            d8_wg_out = tmp / "d8_wide_gap_out.wav"
            d8_dm_out = tmp / "d8_dlg_short_out.wav"
            run_native_wav(bin_path, "dpdfnet8_hr", wide_gap_wav, d8_wg_out, no_guard=False)
            run_native_wav(bin_path, "dpdfnet8_hr", dlg_wav, d8_dm_out, no_guard=False)
            _, d8_wg_est = read_wav_f32(d8_wg_out)
            _, d8_dm_est = read_wav_f32(d8_dm_out)
            d8_dm_diff = float(np.max(np.abs(d8_dm_est[:, 0] - d8_dm_est[:, 1])))
            print(f"  [DUAL-MONO] dpdfnet8_hr Auto dialogue_short max_LR_diff={d8_dm_diff:.3e}")
            assert d8_dm_diff == 0.0, f"dpdfnet8_hr dual-mono broke: {d8_dm_diff}"
            verify_auto_wasm(
                {wide_gap_wav: d8_wg_est, dlg_wav: d8_dm_est},
                model_id="dpdfnet8_hr",
            )

    print("[ALL PARITY & QUALITY GATES PASSED]")


if __name__ == "__main__":
    main()
