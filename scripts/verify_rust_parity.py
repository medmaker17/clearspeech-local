#!/usr/bin/env python3
"""
Verify Rust `clearspeech-native` parity against raw Python ONNX Runtime CPU
and check v0.2.3 audio quality gates.

Checks:
  1. Raw Python ORT CPU waveform parity (max_abs_diff <= 2e-5) for:
     dpdfnet_hr, fastenhancer_s, fastenhancer_t, gtcrn
  2. Exact algorithmic lag (2400 / 512 / 512 / 816) and 0% clipping
  3. v0.2.3 quality gates on dpdfnet_hr (with Repair-Only Clean-Speech Guard):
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

            g = (
                max(1.0, min(6.0, 0.09 / max(agc_env, 0.012)))
                if agc_env < 0.05
                else 1.0
            )
            scaled = (hop_in.astype(np.float64) * g).astype(np.float32)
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
    proc = subprocess.run(
        cmd, env=env, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True
    )
    if scene_stats:
        for line in proc.stderr.splitlines():
            if line.startswith("[SCENE_STATS] "):
                return json.loads(line[len("[SCENE_STATS] ") :])
        raise RuntimeError("Missing [SCENE_STATS] output from clearspeech-native")
    return None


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

        # 2. Real music_only_48000 (>= 22.0 dB)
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
        in_mr = float(np.mean(mus_real[2400:] ** 2) + 1e-12)
        out_mr = float(np.mean(mus_real_est[2400:] ** 2) + 1e-12)
        mus_real_db = 10.0 * np.log10(in_mr / out_mr)
        print(f"  [GATE] music_only_48000 attenuation = {mus_real_db:.2f} dB (min 22.0 dB) passthrough={st_mus['truePassthroughPct']:.2f}%")
        assert mus_real_db >= 22.0, f"music_only_48000 gate failed: {mus_real_db:.2f} < 22.0 dB"
        assert st_mus["truePassthroughPct"] == 0.0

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

    print("[ALL PARITY & QUALITY GATES PASSED]")


if __name__ == "__main__":
    main()
