#!/usr/bin/env python3
"""
ClearSpeech Local v0.3.2 deterministic Auto-mode evaluation and gate harness.

Run via:
  uv run --with numpy --with scipy python3 scripts/eval_auto.py ...

Generates the fixed regression corpus under rust/target/v0.3.2-eval/inputs/
from test-audio/real/ (48 kHz) and test-audio/synthetic/dialogue_only_48000.wav,
invokes an explicit clearspeech-native or extracted AppRun binary with identical
Auto flags (--model dpdfnet_hr --music-strength balanced --sfx-mode standard),
scores dev (0-6 s), heldout (6-11.95 s, full-stream history intact) and full
(0-11.95 s) splits, and enforces all v0.3.2 Section 6 release gates without
pre-gate rounding.
"""
from __future__ import annotations

import argparse
import concurrent.futures
import hashlib
import json
import math
import os
import subprocess
import sys
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import numpy as np
from scipy.io import wavfile

ROOT = Path(__file__).resolve().parent.parent
REAL_DIR = ROOT / "test-audio" / "real"
SYNTH_DIR = ROOT / "test-audio" / "synthetic"
DEFAULT_OUT_ROOT = ROOT / "rust" / "target" / "v0.3.2-eval"

SR = 48_000
DELAY_SAMPLES = 2_400
FRAME_SAMPLES = 2_400  # 50 ms at 48 kHz
BLOCK_10MS = 480  # 10 ms at 48 kHz
FULL_LEN = 12 * SR  # 576_000 samples (12.0 s)
ALIGNED_LEN = FULL_LEN - DELAY_SAMPLES  # 573_600 samples (11.95 s = 239 frames)
HALF_SAMPLES = 6 * SR  # 288_000 samples (6.0 s = 120 frames)
DEV_FRAMES = 120
HELDOUT_FRAMES = 119
FULL_FRAMES = 239
EPS_E = 1e-12
RMS_FLOOR_80 = 10.0 ** (-80.0 / 20.0)  # 1e-4 (-80 dBFS)

# Controlled gaps inside each 6 s half (seconds relative to half start)
GAP_SPECS_SEC: tuple[tuple[float, float], ...] = (
    (1.0, 1.35),
    (2.4, 3.0),
    (4.0, 4.9),
)
GAP_EDGE_SAMPLES = 480  # 10 ms half-cosine edges outside gaps
GAP_SCORE_LEAD = 4_800  # 100 ms after gap start
GAP_SCORE_TRAIL = 960  # 20 ms before gap end
RETURN_WINDOW_SAMPLES = 7_200  # first 150 ms after gap end
QUIET_RETURN_SAMPLES = 9_600  # 200 ms reduced by 6 dB
QUIET_RETURN_GAIN = 10.0 ** (-6.0 / 20.0)

# Moving pan transition centers (seconds) and exclusion margin
MOVING_PAN_XFADE_HALF = 2_400  # 100 ms linear crossfade (+/- 50 ms)
MOVING_PAN_EXCLUDE = 7_200  # +/- 150 ms around transitions

CLI_BASE_ARGS = [
    "--model",
    "dpdfnet_hr",
    "--music-strength",
    "balanced",
    "--sfx-mode",
    "standard",
]


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def verify_manifest_entry(asset_path: Path, manifest_path: Path) -> str:
    actual = sha256_file(asset_path)
    target_name = asset_path.name
    expected: str | None = None
    for line in manifest_path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line:
            continue
        parts = line.split()
        if len(parts) >= 2 and parts[-1] == target_name:
            expected = parts[0].lower()
            break
    if expected is None:
        raise ValueError(f"{target_name} not found in manifest {manifest_path}")
    if actual != expected:
        raise ValueError(
            f"SHA-256 mismatch for {asset_path}: actual={actual} expected={expected}"
        )
    return actual


def read_wav_f32(path: Path) -> tuple[int, np.ndarray]:
    sr, data = wavfile.read(path)
    if data.dtype == np.int16:
        arr = data.astype(np.float32) / 32768.0
    elif data.dtype == np.float32:
        arr = data.astype(np.float32)
    else:
        arr = data.astype(np.float32)
    if arr.ndim == 1:
        arr = np.stack([arr, arr], axis=1)
    return int(sr), arr


def write_wav_f32(path: Path, stereo: np.ndarray, sr: int = SR) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    wavfile.write(path, sr, np.ascontiguousarray(stereo, dtype=np.float32))


def stereo_rms(x: np.ndarray) -> float:
    return float(np.sqrt(np.mean(x.astype(np.float64) ** 2) + EPS_E))


def reconstruct_peak_scale(
    dialogue: np.ndarray, music_base: np.ndarray, snr_db: float
) -> tuple[float, np.ndarray, np.ndarray, np.ndarray]:
    """Match scripts/prepare_test_audio.py:68-84 exactly."""
    m_scaled = music_base.astype(np.float32) * np.float32(10.0 ** (-snr_db / 20.0))
    mix_unscaled = dialogue.astype(np.float32) + m_scaled
    peak = float(np.max(np.abs(mix_unscaled)))
    scale = np.float32(0.95 / peak) if peak > 0.95 else np.float32(1.0)
    mix = (mix_unscaled * scale).astype(np.float32)
    d_scaled = (dialogue.astype(np.float32) * scale).astype(np.float32)
    m_final = (m_scaled * scale).astype(np.float32)
    return float(scale), d_scaled, m_final, mix


def build_wide_music_bed(music_orig: np.ndarray, transform: str) -> np.ndarray:
    """
    Generate wide bed independently in each 6 s half from music mid u.
    transform == 'A': 1776-sample circular delay within the half.
    transform == 'B': time reversal within the half.
    Orthogonalize v against u, match norms, form L/R = 0.8u +/- 0.6v.
    Verify 36% side power and match stereo RMS to original bed per half (and full).
    """
    if transform not in ("A", "B"):
        raise ValueError(f"unknown wide transform: {transform}")
    out = np.zeros_like(music_orig, dtype=np.float64)
    for half_idx in (0, 1):
        s = half_idx * HALF_SAMPLES
        e = s + HALF_SAMPLES
        seg = music_orig[s:e].astype(np.float64)
        u = 0.5 * (seg[:, 0] + seg[:, 1])
        if transform == "A":
            v = np.roll(u, 1776)
        else:
            v = u[::-1].copy()
        u_energy = float(np.dot(u, u))
        if u_energy <= EPS_E:
            raise ValueError(f"zero music mid energy in half {half_idx}")
        v = v - (float(np.dot(v, u)) / u_energy) * u
        v_norm = float(np.linalg.norm(v))
        u_norm = float(np.linalg.norm(u))
        if v_norm <= 1e-12:
            raise ValueError(f"degenerate orthogonal side vector in half {half_idx}")
        v = v * (u_norm / v_norm)
        left = 0.8 * u + 0.6 * v
        right = 0.8 * u - 0.6 * v
        mid_chk = 0.5 * (left + right)
        side_chk = 0.5 * (left - right)
        side_share = float(
            np.sum(side_chk ** 2) / (np.sum(mid_chk ** 2) + np.sum(side_chk ** 2) + EPS_E)
        )
        if abs(side_share - 0.36) > 1e-6:
            raise AssertionError(
                f"Wide bed {transform} half {half_idx} side share {side_share:.8f} != 0.36"
            )
        wide_seg = np.stack([left, right], axis=1)
        orig_rms = float(np.sqrt(np.mean(seg ** 2) + EPS_E))
        wide_rms = float(np.sqrt(np.mean(wide_seg ** 2) + EPS_E))
        wide_seg *= orig_rms / max(wide_rms, 1e-12)
        out[s:e] = wide_seg
    return out.astype(np.float32)


def build_gap_envelope(n_samples: int, quiet_return: bool = False) -> np.ndarray:
    """
    Build controlled-gap envelope across both 6 s halves:
    - Muted (0.0) in [1, 1.35), [2.4, 3.0), [4.0, 4.9) s of each 6 s half.
    - 10 ms half-cosine edges outside the gaps.
    - If quiet_return=True, reduce the first 200 ms after each gap by 6 dB
      with 10 ms half-cosine edge ramps.
    """
    env = np.ones(n_samples, dtype=np.float64)
    k = np.arange(GAP_EDGE_SAMPLES, dtype=np.float64)
    fade_down = 0.5 * (1.0 + np.cos(np.pi * (k + 0.5) / GAP_EDGE_SAMPLES))
    fade_up = 0.5 * (1.0 - np.cos(np.pi * (k + 0.5) / GAP_EDGE_SAMPLES))
    for half_idx in (0, 1):
        h0 = half_idx * HALF_SAMPLES
        for t0, t1 in GAP_SPECS_SEC:
            gs = h0 + int(round(t0 * SR))
            ge = h0 + int(round(t1 * SR))
            env[gs - GAP_EDGE_SAMPLES : gs] = fade_down
            env[gs:ge] = 0.0
            if not quiet_return:
                env[ge : ge + GAP_EDGE_SAMPLES] = fade_up
            else:
                env[ge : ge + GAP_EDGE_SAMPLES] = QUIET_RETURN_GAIN * fade_up
                qr_end = ge + QUIET_RETURN_SAMPLES
                env[ge + GAP_EDGE_SAMPLES : qr_end] = QUIET_RETURN_GAIN
                env[qr_end : qr_end + GAP_EDGE_SAMPLES] = (
                    QUIET_RETURN_GAIN + (1.0 - QUIET_RETURN_GAIN) * fade_up
                )
    return env.astype(np.float32)


def build_moving_pan_gains(n_samples: int) -> tuple[np.ndarray, np.ndarray]:
    """
    Solo left then solo right with a 100 ms linear crossfade centered at 3 s
    in each 6 s half (and a 100 ms linear crossfade centered at 6 s between halves).
    """
    g_l = np.zeros(n_samples, dtype=np.float64)
    g_r = np.zeros(n_samples, dtype=np.float64)
    c1 = 3 * SR  # 3.0 s: L -> R
    c2 = 6 * SR  # 6.0 s: R -> L
    c3 = 9 * SR  # 9.0 s: L -> R
    h = MOVING_PAN_XFADE_HALF  # 2400 samples (50 ms each side => 100 ms total)
    ramp = np.linspace(0.0, 1.0, 2 * h, endpoint=False, dtype=np.float64)

    g_l[: c1 - h] = 1.0
    g_l[c1 - h : c1 + h] = 1.0 - ramp
    g_r[c1 - h : c1 + h] = ramp
    g_r[c1 + h : c2 - h] = 1.0

    g_r[c2 - h : c2 + h] = 1.0 - ramp
    g_l[c2 - h : c2 + h] = ramp
    g_l[c2 + h : c3 - h] = 1.0

    g_l[c3 - h : c3 + h] = 1.0 - ramp
    g_r[c3 - h : c3 + h] = ramp
    g_r[c3 + h :] = 1.0

    return g_l.astype(np.float32), g_r.astype(np.float32)


@dataclass
class EvalCase:
    name: str
    category: str
    synthetic_bed: bool
    input_wav: Path
    mix: np.ndarray  # (N, 2) float32
    ref_d: np.ndarray  # (N, 2) float32 scaled clean dialogue
    ref_m: np.ndarray  # (N, 2) float32 scaled music
    has_gaps: bool = False
    has_quiet_returns: bool = False
    is_two_voice: bool = False
    is_hard_pan: bool = False
    hard_pan_ear: int | None = None  # 0 for L, 1 for R
    is_moving_pan: bool = False
    is_music_only: bool = False
    is_dual_mono_input: bool = False
    peak_scale: float = 1.0
    notes: str = ""
    # For two-voice, distinct scaled references (L voice, R voice)
    ref_voice_l: np.ndarray | None = None
    ref_voice_r: np.ndarray | None = None


def generate_corpus(inputs_dir: Path) -> list[EvalCase]:
    inputs_dir.mkdir(parents=True, exist_ok=True)
    sr_d, d0 = read_wav_f32(REAL_DIR / "dialogue_only_48000.wav")
    sr_m, m0 = read_wav_f32(REAL_DIR / "music_only_48000.wav")
    sr_s, synth_d = read_wav_f32(SYNTH_DIR / "dialogue_only_48000.wav")
    assert sr_d == SR and sr_m == SR and sr_s == SR
    assert d0.shape == (FULL_LEN, 2) and m0.shape == (FULL_LEN, 2)

    # Verify unmodified mix WAVs match reconstructed peak scaling from stems
    orig_scales: dict[str, tuple[float, np.ndarray, np.ndarray, np.ndarray]] = {}
    for snr_db, tag in ((5.0, "plus5"), (0.0, "0"), (-5.0, "minus5")):
        sr_x, wav_x = read_wav_f32(REAL_DIR / f"mix_snr_{tag}_48000.wav")
        assert sr_x == SR and wav_x.shape == (FULL_LEN, 2)
        scale, d_sc, m_sc, mix_rec = reconstruct_peak_scale(d0, m0, snr_db)
        max_diff = float(np.max(np.abs(mix_rec - wav_x)))
        if max_diff > 1e-5:
            raise AssertionError(
                f"Reconstructed stem sum for mix_snr_{tag}_48000.wav differs by {max_diff:.3e}"
            )
        orig_scales[tag] = (scale, d_sc, m_sc, wav_x)

    wide_A = build_wide_music_bed(m0, "A")
    wide_B = build_wide_music_bed(m0, "B")
    gap_env = build_gap_envelope(FULL_LEN, quiet_return=False)
    qr_env = build_gap_envelope(FULL_LEN, quiet_return=True)

    cases: list[EvalCase] = []

    def add_case(case: EvalCase, write_wav: bool = True) -> None:
        if write_wav:
            write_wav_f32(case.input_wav, case.mix, SR)
        cases.append(case)

    # 1. Unmodified original mixes + standalone stems
    for tag in ("plus5", "0", "minus5"):
        scale, d_sc, m_sc, wav_x = orig_scales[tag]
        add_case(
            EvalCase(
                name=f"orig_{tag}",
                category="original_mix",
                synthetic_bed=False,
                input_wav=REAL_DIR / f"mix_snr_{tag}_48000.wav",
                mix=wav_x,
                ref_d=d_sc,
                ref_m=m_sc,
                peak_scale=scale,
            ),
            write_wav=False,
        )

    add_case(
        EvalCase(
            name="dialogue_only",
            category="clean_speech",
            synthetic_bed=False,
            input_wav=REAL_DIR / "dialogue_only_48000.wav",
            mix=d0,
            ref_d=d0,
            ref_m=np.zeros_like(d0),
            is_dual_mono_input=bool(np.max(np.abs(d0[:, 0] - d0[:, 1])) == 0.0),
        ),
        write_wav=False,
    )
    add_case(
        EvalCase(
            name="music_only",
            category="music_only",
            synthetic_bed=False,
            input_wav=REAL_DIR / "music_only_48000.wav",
            mix=m0,
            ref_d=np.zeros_like(m0),
            ref_m=m0,
            is_music_only=True,
        ),
        write_wav=False,
    )

    # 2. Synthetic wide beds at 0 and -5 dB
    wide_scales: dict[tuple[str, str], tuple[float, np.ndarray, np.ndarray, np.ndarray]] = {}
    for wname, wbed in (("A", wide_A), ("B", wide_B)):
        for snr_db, tag in ((0.0, "0"), (-5.0, "minus5")):
            scale, d_sc, m_sc, mix = reconstruct_peak_scale(d0, wbed, snr_db)
            wide_scales[(wname, tag)] = (scale, d_sc, m_sc, mix)
            cname = f"synthetic_wide_{wname}_{tag}"
            add_case(
                EvalCase(
                    name=cname,
                    category="wide_mix",
                    synthetic_bed=True,
                    input_wav=inputs_dir / f"{cname}.wav",
                    mix=mix,
                    ref_d=d_sc,
                    ref_m=m_sc,
                    peak_scale=scale,
                    notes=f"Synthetic wide bed transform {wname}, 36% side power, SNR={snr_db:+.0f} dB",
                )
            )

    # 3. Controlled gaps (all 3 original SNRs + both wide -5 beds), keeping music & original scaling unchanged
    for tag in ("plus5", "0", "minus5"):
        scale, d_sc, m_sc, _ = orig_scales[tag]
        d_gap = (d_sc * gap_env[:, None]).astype(np.float32)
        mix_gap = (d_gap + m_sc).astype(np.float32)
        cname = f"gap_orig_{tag}"
        add_case(
            EvalCase(
                name=cname,
                category="controlled_gap",
                synthetic_bed=False,
                input_wav=inputs_dir / f"{cname}.wav",
                mix=mix_gap,
                ref_d=d_gap,
                ref_m=m_sc,
                has_gaps=True,
                peak_scale=scale,
            )
        )
    for wname in ("A", "B"):
        scale, d_sc, m_sc, _ = wide_scales[(wname, "minus5")]
        d_gap = (d_sc * gap_env[:, None]).astype(np.float32)
        mix_gap = (d_gap + m_sc).astype(np.float32)
        cname = f"gap_synthetic_wide_{wname}_minus5"
        add_case(
            EvalCase(
                name=cname,
                category="controlled_gap_wide",
                synthetic_bed=True,
                input_wav=inputs_dir / f"{cname}.wav",
                mix=mix_gap,
                ref_d=d_gap,
                ref_m=m_sc,
                has_gaps=True,
                peak_scale=scale,
                notes=f"Synthetic wide bed transform {wname}, controlled gaps, SNR=-5 dB",
            )
        )

    # 4. Quiet returns (-6 dB for first 200 ms after each controlled gap)
    for label, synth_flag, (scale, d_sc, m_sc, _) in (
        ("quiet_return_orig_minus5", False, orig_scales["minus5"]),
        ("quiet_return_synthetic_wide_A_minus5", True, wide_scales[("A", "minus5")]),
        ("quiet_return_synthetic_wide_B_minus5", True, wide_scales[("B", "minus5")]),
    ):
        d_qr = (d_sc * qr_env[:, None]).astype(np.float32)
        mix_qr = (d_qr + m_sc).astype(np.float32)
        add_case(
            EvalCase(
                name=label,
                category="quiet_return",
                synthetic_bed=synth_flag,
                input_wav=inputs_dir / f"{label}.wav",
                mix=mix_qr,
                ref_d=d_qr,
                ref_m=m_sc,
                has_gaps=True,
                has_quiet_returns=True,
                peak_scale=scale,
            )
        )

    # 5. Pan, simultaneous two-voice, and moving pan (-5 dB original music + music-free)
    target_d_rms = stereo_rms(d0)
    d_mono = d0[:, 0].astype(np.float64)

    def normalize_d_stereo(arr: np.ndarray) -> np.ndarray:
        cur = stereo_rms(arr)
        return (arr * (target_d_rms / max(cur, 1e-12))).astype(np.float32)

    def make_pan_pair(
        base_name: str,
        d_stereo: np.ndarray,
        is_hard: bool = False,
        hard_ear: int | None = None,
        is_moving: bool = False,
        is_two: bool = False,
        notes: str = "",
    ) -> None:
        d_norm = normalize_d_stereo(d_stereo)
        # -5 dB with original music
        scale, d_sc, m_sc, mix = reconstruct_peak_scale(d_norm, m0, -5.0)
        add_case(
            EvalCase(
                name=f"{base_name}_minus5",
                category="two_voice" if is_two else ("moving_pan" if is_moving else "pan"),
                synthetic_bed=False,
                input_wav=inputs_dir / f"{base_name}_minus5.wav",
                mix=mix,
                ref_d=d_sc,
                ref_m=m_sc,
                is_two_voice=is_two,
                is_hard_pan=is_hard,
                hard_pan_ear=hard_ear,
                is_moving_pan=is_moving,
                peak_scale=scale,
                notes=notes,
                ref_voice_l=d_sc[:, 0].copy() if is_two else None,
                ref_voice_r=d_sc[:, 1].copy() if is_two else None,
            )
        )
        # Corresponding music-free pan test
        peak_c = float(np.max(np.abs(d_norm)))
        scale_c = np.float32(0.95 / peak_c) if peak_c > 0.95 else np.float32(1.0)
        d_c = (d_norm * scale_c).astype(np.float32)
        add_case(
            EvalCase(
                name=f"clean_{base_name}",
                category="clean_two_voice" if is_two else ("clean_moving_pan" if is_moving else "clean_pan"),
                synthetic_bed=False,
                input_wav=inputs_dir / f"clean_{base_name}.wav",
                mix=d_c,
                ref_d=d_c,
                ref_m=np.zeros_like(d_c),
                is_two_voice=is_two,
                is_hard_pan=is_hard,
                hard_pan_ear=hard_ear,
                is_moving_pan=is_moving,
                peak_scale=float(scale_c),
                notes=notes,
                ref_voice_l=d_c[:, 0].copy() if is_two else None,
                ref_voice_r=d_c[:, 1].copy() if is_two else None,
            )
        )

    make_pan_pair("pan_soft_L", np.stack([d_mono, d_mono / 3.0], axis=1))
    make_pan_pair("pan_soft_R", np.stack([d_mono / 3.0, d_mono], axis=1))
    make_pan_pair(
        "pan_hard_L",
        np.stack([d_mono, np.zeros_like(d_mono)], axis=1),
        is_hard=True,
        hard_ear=0,
    )
    make_pan_pair(
        "pan_hard_R",
        np.stack([np.zeros_like(d_mono), d_mono], axis=1),
        is_hard=True,
        hard_ear=1,
    )

    # Simultaneous hard-separated real (L) and synthetic (R) dialogue
    # Trim to 12 s (or zero-pad if shorter; test-audio/synthetic is 10 s -> 2 s trailing zeros)
    synth_mono = np.zeros(FULL_LEN, dtype=np.float64)
    n_copy = min(len(synth_d), FULL_LEN)
    synth_mono[:n_copy] = synth_d[:n_copy, 0].astype(np.float64)
    # Match RMS to real dialogue over the 12 s buffer
    real_rms = float(np.sqrt(np.mean(d_mono ** 2) + EPS_E))
    synth_rms = float(np.sqrt(np.mean(synth_mono ** 2) + EPS_E))
    synth_mono *= real_rms / max(synth_rms, 1e-12)
    make_pan_pair(
        "two_voice_LR",
        np.stack([d_mono, synth_mono], axis=1),
        is_two=True,
        notes=f"Simultaneous real(L) + synthetic(R), synthetic len={len(synth_d)}/{FULL_LEN}",
    )

    # Moving pan: solo L -> solo R with 100 ms linear crossfade centered at 3 s in each half
    mp_l, mp_r = build_moving_pan_gains(FULL_LEN)
    make_pan_pair(
        "moving_pan",
        np.stack([d_mono * mp_l, d_mono * mp_r], axis=1),
        is_moving=True,
        notes="Solo L->R with 100 ms linear xfade at 3 s, 6 s, 9 s",
    )

    return cases


# ---------------------------------------------------------------------------
# Metrics (pure functions, unit-tested in tests/test_eval_auto.py)
# ---------------------------------------------------------------------------


def frame_rms_1d(x: np.ndarray, frame_len: int = FRAME_SAMPLES) -> np.ndarray:
    nf = len(x) // frame_len
    if nf <= 0:
        raise ValueError("input shorter than one frame")
    f = x[: nf * frame_len].astype(np.float64).reshape(nf, frame_len)
    return np.sqrt(np.mean(f * f, axis=1) + EPS_E)


def compute_voiced_masks(
    ref_full_ear: np.ndarray,
) -> tuple[float, np.ndarray, np.ndarray]:
    """
    Per voiced reference ear use its full-clip RMS-frame peak P:
      active > 0.08 * P
      soft in (0.06 * P, 0.25 * P)
    Returns (P, active_frame_mask, soft_frame_mask) over all complete 50 ms frames.
    """
    rr = frame_rms_1d(ref_full_ear, FRAME_SAMPLES)
    peak_p = float(np.max(rr))
    if peak_p <= 1e-6:
        return peak_p, np.zeros(len(rr), dtype=bool), np.zeros(len(rr), dtype=bool)
    act = rr > (0.08 * peak_p)
    soft = (rr > (0.06 * peak_p)) & (rr < (0.25 * peak_p))
    return peak_p, act, soft


def signed_projection_db(y: np.ndarray, d: np.ndarray) -> tuple[float, float, bool]:
    """
    Signed projection gain in dB: 20 * log10(dot(y, d) / dot(d, d)).
    Nonpositive projection returns (alpha, -inf, False).
    """
    y64 = y.astype(np.float64)
    d64 = d.astype(np.float64)
    denom = float(np.dot(d64, d64))
    if denom <= EPS_E:
        raise ValueError("empty/zero reference energy in signed_projection_db")
    alpha = float(np.dot(y64, d64) / (denom + EPS_E))
    if not math.isfinite(alpha) or alpha <= 0.0:
        return alpha, float("-inf"), False
    db = float(20.0 * math.log10(alpha))
    if not math.isfinite(db):
        return alpha, float("-inf"), False
    return alpha, db, True


def compute_si_sdr_db(y: np.ndarray, d: np.ndarray) -> float:
    """SI-SDR on concatenated active samples per verify_rust_parity.py:951-962."""
    y64 = y.astype(np.float64)
    d64 = d.astype(np.float64)
    denom = float(np.dot(d64, d64))
    if denom <= EPS_E:
        raise ValueError("empty/zero reference energy in compute_si_sdr_db")
    alpha = float(np.dot(y64, d64) / (denom + EPS_E))
    target = alpha * d64
    err = y64 - target
    sdr = float(
        10.0 * math.log10((float(np.sum(target * target)) + EPS_E) / (float(np.sum(err * err)) + EPS_E))
    )
    if not math.isfinite(sdr):
        raise ValueError("nonfinite SI-SDR")
    return sdr


def compute_d6_and_soft_rms(
    y_split: np.ndarray,
    d_split: np.ndarray,
    act_frames: np.ndarray,
    soft_frames: np.ndarray,
    baseline_med: float | None = None,
) -> dict[str, Any]:
    nf = len(act_frames)
    if nf == 0 or not np.any(act_frames):
        raise ValueError("empty active mask in compute_d6_and_soft_rms")
    rr = frame_rms_1d(d_split[: nf * FRAME_SAMPLES], FRAME_SAMPLES)
    er = frame_rms_1d(y_split[: nf * FRAME_SAMPLES], FRAME_SAMPLES)
    rdb = 20.0 * np.log10((er[act_frames] + EPS_E) / (rr[act_frames] + EPS_E))
    med = float(np.median(rdb))
    d6_self = float(np.mean((rdb - med) < -6.0) * 100.0)
    d6_ref = (
        float(np.mean((rdb - baseline_med) < -6.0) * 100.0)
        if baseline_med is not None
        else d6_self
    )
    soft_rms_db: float | None = None
    if np.any(soft_frames):
        soft_rms_db = float(
            np.median(20.0 * np.log10((er[soft_frames] + EPS_E) / (rr[soft_frames] + EPS_E)))
        )
    return {
        "active_median_db": med,
        "d6_pct": d6_self,
        "d6_ref_med_pct": d6_ref,
        "soft_rms_ratio_db": soft_rms_db,
        "active_frame_count": int(np.sum(act_frames)),
        "soft_frame_count": int(np.sum(soft_frames)),
    }


def compute_ear_metrics(
    y_ear: np.ndarray,
    d_ear: np.ndarray,
    act_frames: np.ndarray,
    soft_frames: np.ndarray,
    baseline_med: float | None = None,
) -> dict[str, Any]:
    nf = len(act_frames)
    n_samp = nf * FRAME_SAMPLES
    y_s = y_ear[:n_samp]
    d_s = d_ear[:n_samp]
    if not np.any(act_frames):
        raise ValueError("empty active mask in compute_ear_metrics")
    act_mask = np.repeat(act_frames, FRAME_SAMPLES)
    si_sdr = compute_si_sdr_db(y_s[act_mask], d_s[act_mask])
    act_alpha, act_proj_db, act_pos = signed_projection_db(y_s[act_mask], d_s[act_mask])

    soft_alpha: float | None = None
    soft_proj_db: float | None = None
    soft_pos = True
    if np.any(soft_frames):
        soft_mask = np.repeat(soft_frames, FRAME_SAMPLES)
        soft_alpha, soft_proj_db, soft_pos = signed_projection_db(y_s[soft_mask], d_s[soft_mask])

    d6_info = compute_d6_and_soft_rms(y_s, d_s, act_frames, soft_frames, baseline_med)
    return {
        "si_sdr_db": si_sdr,
        "active_alpha": act_alpha,
        "active_proj_db": act_proj_db,
        "active_proj_positive": act_pos,
        "soft_alpha": soft_alpha,
        "soft_proj_db": soft_proj_db,
        "soft_proj_positive": soft_pos,
        **d6_info,
    }


def compute_side_mid_ratio_db(y_stereo: np.ndarray, active_sample_mask: np.ndarray) -> float:
    if len(active_sample_mask) == 0 or not np.any(active_sample_mask):
        raise ValueError("empty active sample mask for side/mid ratio")
    y_a = y_stereo[: len(active_sample_mask)][active_sample_mask].astype(np.float64)
    mid = 0.5 * (y_a[:, 0] + y_a[:, 1])
    side = 0.5 * (y_a[:, 0] - y_a[:, 1])
    val = float(10.0 * math.log10((float(np.sum(side * side)) + EPS_E) / (float(np.sum(mid * mid)) + EPS_E)))
    if not math.isfinite(val):
        raise ValueError("nonfinite side/mid ratio")
    return val


def compute_hard_pan_separation_db(
    y_stereo: np.ndarray,
    d_intended: np.ndarray,
    intended_ear: int,
    active_sample_mask: np.ndarray,
) -> dict[str, Any]:
    if not np.any(active_sample_mask):
        raise ValueError("empty active mask for hard-pan separation")
    opp_ear = 1 - intended_ear
    d_a = d_intended[: len(active_sample_mask)][active_sample_mask].astype(np.float64)
    y_int = y_stereo[: len(active_sample_mask), intended_ear][active_sample_mask].astype(np.float64)
    y_opp = y_stereo[: len(active_sample_mask), opp_ear][active_sample_mask].astype(np.float64)
    denom = float(np.dot(d_a, d_a)) + EPS_E
    p_int = abs(float(np.dot(y_int, d_a))) / denom
    p_opp = abs(float(np.dot(y_opp, d_a))) / denom
    p_int_db = 20.0 * math.log10(max(p_int, 1e-12))
    p_opp_db = max(20.0 * math.log10(max(p_opp, 1e-12)), -60.0)
    sep_db = float(p_int_db - p_opp_db)
    return {
        "intended_mag": p_int,
        "opposite_mag": p_opp,
        "opposite_db_floored": p_opp_db,
        "separation_db": sep_db,
    }


def compute_two_voice_joint(
    y_stereo: np.ndarray,
    ref_l: np.ndarray,
    ref_r: np.ndarray,
    act_l_frames: np.ndarray,
    act_r_frames: np.ndarray,
) -> dict[str, Any]:
    union_frames = act_l_frames | act_r_frames
    if not np.any(union_frames):
        raise ValueError("empty union active mask in two-voice regression")
    n_samp = len(union_frames) * FRAME_SAMPLES
    mask = np.repeat(union_frames, FRAME_SAMPLES)
    x_mat = np.stack(
        [ref_l[:n_samp][mask].astype(np.float64), ref_r[:n_samp][mask].astype(np.float64)],
        axis=1,
    )
    res: dict[str, Any] = {"union_active_frames": int(np.sum(union_frames))}
    for ear_idx, ear_name in ((0, "L"), (1, "R")):
        y_vec = y_stereo[:n_samp, ear_idx][mask].astype(np.float64)
        coef, _, _, _ = np.linalg.lstsq(x_mat, y_vec, rcond=None)
        c_int = float(coef[ear_idx])
        c_opp = float(coef[1 - ear_idx])
        pos = math.isfinite(c_int) and c_int > 0.0
        int_db = float(20.0 * math.log10(c_int)) if pos else float("-inf")
        opp_db = max(20.0 * math.log10(max(abs(c_opp), 1e-12)), -60.0)
        res[ear_name] = {
            "intended_coef": c_int,
            "opposite_coef": c_opp,
            "intended_coef_db": int_db,
            "intended_positive": pos,
            "separation_db": float(20.0 * math.log10(max(abs(c_int), 1e-12)) - opp_db),
        }
    return res


def compute_gap_and_pumping_metrics(
    y_aligned: np.ndarray,
    x_aligned: np.ndarray,
    m_aligned: np.ndarray,
    d_aligned: np.ndarray,
    split_start_sample: int,
    split_end_sample: int,
) -> dict[str, Any]:
    """
    Score all controlled gaps inside [split_start_sample, split_end_sample).
    - Pause attenuation: 10 log10(sum music^2 / sum output^2), stereo without downmix,
      plus per-ear and per-gap.
    - Pumping proxy: p95 absolute adjacent 10 ms changes of output/input RMS ratio in dB
      within the same scored gap, RMS floored at -80 dBFS, pooled within case.
    - Gap-to-speech transitions reported separately.
    - Pooled first 150 ms after returns projection gain per ear.
    """
    per_gap: list[dict[str, Any]] = []
    sum_m_st = 0.0
    sum_y_st = 0.0
    sum_m_l = 0.0
    sum_y_l = 0.0
    sum_m_r = 0.0
    sum_y_r = 0.0
    pooled_pump_diffs: list[np.ndarray] = []
    pooled_trans_diffs: list[np.ndarray] = []
    ret_y_l: list[np.ndarray] = []
    ret_d_l: list[np.ndarray] = []
    ret_y_r: list[np.ndarray] = []
    ret_d_r: list[np.ndarray] = []

    for half_idx in (0, 1):
        h0 = half_idx * HALF_SAMPLES
        for gap_idx, (t0, t1) in enumerate(GAP_SPECS_SEC):
            gs = h0 + int(round(t0 * SR))
            ge = h0 + int(round(t1 * SR))
            sc_s = gs + GAP_SCORE_LEAD
            sc_e = ge - GAP_SCORE_TRAIL
            if sc_s < split_start_sample or sc_e > split_end_sample:
                continue
            if sc_e <= sc_s:
                raise ValueError("empty scored gap interval")

            y_g = y_aligned[sc_s:sc_e].astype(np.float64)
            x_g = x_aligned[sc_s:sc_e].astype(np.float64)
            m_g = m_aligned[sc_s:sc_e].astype(np.float64)

            em_st = float(np.sum(m_g * m_g))
            ey_st = float(np.sum(y_g * y_g))
            em_l = float(np.sum(m_g[:, 0] ** 2))
            ey_l = float(np.sum(y_g[:, 0] ** 2))
            em_r = float(np.sum(m_g[:, 1] ** 2))
            ey_r = float(np.sum(y_g[:, 1] ** 2))

            sum_m_st += em_st
            sum_y_st += ey_st
            sum_m_l += em_l
            sum_y_l += ey_l
            sum_m_r += em_r
            sum_y_r += ey_r

            att_st = float(10.0 * math.log10((em_st + EPS_E) / (ey_st + EPS_E)))
            att_l = float(10.0 * math.log10((em_l + EPS_E) / (ey_l + EPS_E)))
            att_r = float(10.0 * math.log10((em_r + EPS_E) / (ey_r + EPS_E)))

            # Pumping proxy: 10 ms non-overlapping blocks inside scored gap
            nb = len(y_g) // BLOCK_10MS
            if nb < 2:
                raise ValueError("too few 10 ms blocks in scored gap for pumping")
            yb = y_g[: nb * BLOCK_10MS].reshape(nb, BLOCK_10MS, 2)
            xb = x_g[: nb * BLOCK_10MS].reshape(nb, BLOCK_10MS, 2)
            rms_y = np.maximum(np.sqrt(np.mean(yb * yb, axis=(1, 2))), RMS_FLOOR_80)
            rms_x = np.maximum(np.sqrt(np.mean(xb * xb, axis=(1, 2))), RMS_FLOOR_80)
            ratio_db = 20.0 * np.log10(rms_y / rms_x)
            diffs = np.abs(np.diff(ratio_db))
            pooled_pump_diffs.append(diffs)

            # Gap-to-speech transition diagnostic: [ge - 30ms, ge + 150ms)
            tr_s = max(split_start_sample, ge - 3 * BLOCK_10MS)
            tr_e = min(split_end_sample, ge + RETURN_WINDOW_SAMPLES)
            tr_nb = (tr_e - tr_s) // BLOCK_10MS
            if tr_nb >= 2:
                yt = y_aligned[tr_s : tr_s + tr_nb * BLOCK_10MS].astype(np.float64).reshape(tr_nb, BLOCK_10MS, 2)
                xt = x_aligned[tr_s : tr_s + tr_nb * BLOCK_10MS].astype(np.float64).reshape(tr_nb, BLOCK_10MS, 2)
                ry_t = np.maximum(np.sqrt(np.mean(yt * yt, axis=(1, 2))), RMS_FLOOR_80)
                rx_t = np.maximum(np.sqrt(np.mean(xt * xt, axis=(1, 2))), RMS_FLOOR_80)
                pooled_trans_diffs.append(np.abs(np.diff(20.0 * np.log10(ry_t / rx_t))))

            # First 150 ms after gap end (return window)
            rw_e = min(split_end_sample, ge + RETURN_WINDOW_SAMPLES)
            if rw_e > ge:
                ret_y_l.append(y_aligned[ge:rw_e, 0])
                ret_d_l.append(d_aligned[ge:rw_e, 0])
                ret_y_r.append(y_aligned[ge:rw_e, 1])
                ret_d_r.append(d_aligned[ge:rw_e, 1])

            per_gap.append(
                {
                    "gap_id": f"h{half_idx}_g{gap_idx}",
                    "scored_samples": sc_e - sc_s,
                    "stereo_atten_db": att_st,
                    "L_atten_db": att_l,
                    "R_atten_db": att_r,
                    "pumping_p95_db": float(np.percentile(diffs, 95)),
                    "pumping_blocks": nb,
                }
            )

    if not per_gap:
        raise ValueError("no controlled gaps found inside split")

    all_diffs = np.concatenate(pooled_pump_diffs)
    all_trans = np.concatenate(pooled_trans_diffs) if pooled_trans_diffs else np.array([0.0])

    ret_l_alpha, ret_l_db, ret_l_pos = signed_projection_db(
        np.concatenate(ret_y_l), np.concatenate(ret_d_l)
    )
    ret_r_alpha, ret_r_db, ret_r_pos = signed_projection_db(
        np.concatenate(ret_y_r), np.concatenate(ret_d_r)
    )

    return {
        "gap_count": len(per_gap),
        "per_gap": per_gap,
        "aggregate_stereo_atten_db": float(10.0 * math.log10((sum_m_st + EPS_E) / (sum_y_st + EPS_E))),
        "aggregate_L_atten_db": float(10.0 * math.log10((sum_m_l + EPS_E) / (sum_y_l + EPS_E))),
        "aggregate_R_atten_db": float(10.0 * math.log10((sum_m_r + EPS_E) / (sum_y_r + EPS_E))),
        "pumping_p95_db": float(np.percentile(all_diffs, 95)),
        "pumping_max_db": float(np.max(all_diffs)),
        "pumping_diff_count": int(len(all_diffs)),
        "gap_to_speech_p95_db": float(np.percentile(all_trans, 95)),
        "gap_to_speech_max_db": float(np.max(all_trans)),
        "return_proj_L_db": ret_l_db,
        "return_proj_L_alpha": ret_l_alpha,
        "return_proj_L_positive": ret_l_pos,
        "return_proj_R_db": ret_r_db,
        "return_proj_R_alpha": ret_r_alpha,
        "return_proj_R_positive": ret_r_pos,
    }


def score_split(
    case: EvalCase,
    y_aligned: np.ndarray,
    x_aligned: np.ndarray,
    d_aligned: np.ndarray,
    m_aligned: np.ndarray,
    full_masks: dict[str, Any],
    split_name: str,
    baseline_split: dict[str, Any] | None = None,
) -> dict[str, Any]:
    if split_name == "dev":
        f0, f1 = 0, DEV_FRAMES
    elif split_name == "heldout":
        f0, f1 = DEV_FRAMES, FULL_FRAMES
    elif split_name == "full":
        f0, f1 = 0, FULL_FRAMES
    else:
        raise ValueError(f"unknown split {split_name}")

    s0 = f0 * FRAME_SAMPLES
    s1 = f1 * FRAME_SAMPLES
    y_sp = y_aligned[s0:s1]
    x_sp = x_aligned[s0:s1]
    d_sp = d_aligned[s0:s1]
    m_sp = m_aligned[s0:s1]

    out: dict[str, Any] = {
        "split": split_name,
        "frame_range": [f0, f1],
        "sample_range": [s0, s1],
        "excluded_ears": [],
    }

    if case.is_music_only:
        e_in = float(np.sum(x_sp.astype(np.float64) ** 2))
        e_out = float(np.sum(y_sp.astype(np.float64) ** 2))
        e_in_l = float(np.sum(x_sp[:, 0].astype(np.float64) ** 2))
        e_out_l = float(np.sum(y_sp[:, 0].astype(np.float64) ** 2))
        e_in_r = float(np.sum(x_sp[:, 1].astype(np.float64) ** 2))
        e_out_r = float(np.sum(y_sp[:, 1].astype(np.float64) ** 2))
        out["music_only_stereo_atten_db"] = float(10.0 * math.log10((e_in + EPS_E) / (e_out + EPS_E)))
        out["music_only_L_atten_db"] = float(10.0 * math.log10((e_in_l + EPS_E) / (e_out_l + EPS_E)))
        out["music_only_R_atten_db"] = float(10.0 * math.log10((e_in_r + EPS_E) / (e_out_r + EPS_E)))
        return out

    if case.is_moving_pan:
        # Score stable L and stable R sections separately, excluding +/- 150 ms around transitions
        # Transitions at 3 s, 6 s, 9 s
        sections_spec = []
        if split_name in ("dev", "full"):
            sections_spec.append(("dev_L", 0, 0, 3 * SR - MOVING_PAN_EXCLUDE))
            sections_spec.append(("dev_R", 1, 3 * SR + MOVING_PAN_EXCLUDE, 6 * SR - MOVING_PAN_EXCLUDE))
        if split_name in ("heldout", "full"):
            sections_spec.append(("heldout_L", 0, 6 * SR + MOVING_PAN_EXCLUDE, 9 * SR - MOVING_PAN_EXCLUDE))
            sections_spec.append(("heldout_R", 1, 9 * SR + MOVING_PAN_EXCLUDE, FULL_FRAMES * FRAME_SAMPLES))

        sec_results: dict[str, Any] = {}
        for sec_name, intended_ear, a_s, a_e in sections_spec:
            # Align to complete 50 ms frames inside [a_s, a_e)
            fa = (a_s + FRAME_SAMPLES - 1) // FRAME_SAMPLES
            fb = a_e // FRAME_SAMPLES
            act_f = full_masks["act"][intended_ear][fa:fb]
            soft_f = full_masks["soft"][intended_ear][fa:fb]
            base_med = (
                baseline_split["sections"][sec_name]["ear"]["active_median_db"]
                if baseline_split and "sections" in baseline_split and sec_name in baseline_split["sections"]
                else None
            )
            ya_s = y_aligned[fa * FRAME_SAMPLES : fb * FRAME_SAMPLES]
            da_s = d_aligned[fa * FRAME_SAMPLES : fb * FRAME_SAMPLES]
            ear_m = compute_ear_metrics(
                ya_s[:, intended_ear], da_s[:, intended_ear], act_f, soft_f, base_med
            )
            sep_m = compute_hard_pan_separation_db(
                ya_s, da_s[:, intended_ear], intended_ear, np.repeat(act_f, FRAME_SAMPLES)
            )
            sec_results[sec_name] = {
                "intended_ear": "L" if intended_ear == 0 else "R",
                "excluded_silent_ear": "R" if intended_ear == 0 else "L",
                "frame_range": [fa, fb],
                "ear": ear_m,
                "hard_pan_separation": sep_m,
            }
        out["sections"] = sec_results
        return out

    # Standard stereo / panned / two-voice / gap cases
    ears_out: dict[str, Any] = {}
    for ear_idx, ear_name in ((0, "L"), (1, "R")):
        peak_p = full_masks["peak"][ear_idx]
        if peak_p <= 1e-6:
            out["excluded_ears"].append({"ear": ear_name, "reason": "structurally_silent_reference"})
            continue
        act_f = full_masks["act"][ear_idx][f0:f1]
        soft_f = full_masks["soft"][ear_idx][f0:f1]
        base_med = (
            baseline_split["ears"][ear_name]["active_median_db"]
            if baseline_split and "ears" in baseline_split and ear_name in baseline_split["ears"]
            else None
        )
        ears_out[ear_name] = compute_ear_metrics(
            y_sp[:, ear_idx], d_sp[:, ear_idx], act_f, soft_f, base_med
        )

    out["ears"] = ears_out
    if "L" in ears_out and "R" in ears_out:
        s_l = ears_out["L"]["si_sdr_db"]
        s_r = ears_out["R"]["si_sdr_db"]
        out["si_sdr_mean_db"] = 0.5 * (s_l + s_r)
        out["si_sdr_min_db"] = min(s_l, s_r)
        # Active side/mid ratio over identical clean active mask (union/common voiced mask; identical for centered dialogue)
        act_common = full_masks["act"][0][f0:f1] & full_masks["act"][1][f0:f1]
        if np.any(act_common):
            out["active_side_mid_db"] = compute_side_mid_ratio_db(
                y_sp, np.repeat(act_common, FRAME_SAMPLES)
            )
            out["input_active_side_mid_db"] = compute_side_mid_ratio_db(
                x_sp, np.repeat(act_common, FRAME_SAMPLES)
            )

    if case.is_hard_pan and case.hard_pan_ear is not None:
        ie = case.hard_pan_ear
        act_f = full_masks["act"][ie][f0:f1]
        out["hard_pan_separation"] = compute_hard_pan_separation_db(
            y_sp, d_sp[:, ie], ie, np.repeat(act_f, FRAME_SAMPLES)
        )

    if case.is_two_voice:
        assert case.ref_voice_l is not None and case.ref_voice_r is not None
        out["two_voice_joint"] = compute_two_voice_joint(
            y_sp,
            case.ref_voice_l[s0:s1],
            case.ref_voice_r[s0:s1],
            full_masks["act"][0][f0:f1],
            full_masks["act"][1][f0:f1],
        )

    if case.has_gaps:
        out["gaps"] = compute_gap_and_pumping_metrics(
            y_aligned, x_aligned, m_aligned, d_aligned, s0, s1
        )
    else:
        # Natural low-level frames diagnostic only
        if "L" in ears_out and "R" in ears_out:
            d_mid = 0.5 * (d_sp[:, 0] + d_sp[:, 1])
            low_mask = np.abs(d_mid) < 0.005
            if np.any(low_mask):
                em = float(np.sum(m_sp[low_mask].astype(np.float64) ** 2))
                ey = float(np.sum(y_sp[low_mask].astype(np.float64) ** 2))
                out["diag_natural_low_atten_db"] = float(10.0 * math.log10((em + EPS_E) / (ey + EPS_E)))
                out["diag_natural_low_samples"] = int(np.sum(low_mask))

    return out


def run_binary_on_case(
    exe_path: Path,
    case: EvalCase,
    out_wav: Path,
    clean_env: bool = False,
) -> tuple[str, float, str]:
    out_wav.parent.mkdir(parents=True, exist_ok=True)
    cmd = [
        str(exe_path),
        *CLI_BASE_ARGS,
        "--wav-in",
        str(case.input_wav.resolve()),
        "--wav-out",
        str(out_wav.resolve()),
    ]
    env = os.environ.copy()
    if clean_env:
        env.pop("CLEARSPEECH_MODELS_DIR", None)
        env.pop("ORT_LIB_PATH", None)
    t0 = time.perf_counter()
    proc = subprocess.run(cmd, env=env, capture_output=True, text=True, check=False)
    dt = time.perf_counter() - t0
    if proc.returncode != 0:
        raise RuntimeError(
            f"Binary failed on {case.name} (rc={proc.returncode}):\n"
            f"cmd={' '.join(cmd)}\nstdout={proc.stdout}\nstderr={proc.stderr}"
        )
    return case.name, dt, proc.stdout.strip()


def evaluate_run(
    run_name: str,
    exe_path: Path,
    cases: list[EvalCase],
    out_root: Path,
    splits: list[str],
    clean_env: bool = False,
    workers: int = 4,
    baseline_v031: dict[str, Any] | None = None,
    appimage_info: dict[str, Any] | None = None,
) -> dict[str, Any]:
    run_dir = out_root / "runs" / run_name
    wav_dir = run_dir / "outputs"
    wav_dir.mkdir(parents=True, exist_ok=True)

    exe_resolved = exe_path.resolve()
    if not exe_resolved.is_file():
        raise FileNotFoundError(f"Executable not found: {exe_resolved}")

    # Run all cases
    timings: dict[str, float] = {}
    stdouts: dict[str, str] = {}
    if workers <= 1:
        for c in cases:
            name, dt, so = run_binary_on_case(exe_resolved, c, wav_dir / f"{c.name}.wav", clean_env)
            timings[name] = dt
            stdouts[name] = so
    else:
        with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
            futs = [
                pool.submit(run_binary_on_case, exe_resolved, c, wav_dir / f"{c.name}.wav", clean_env)
                for c in cases
            ]
            for fut in concurrent.futures.as_completed(futs):
                name, dt, so = fut.result()
                timings[name] = dt
                stdouts[name] = so

    case_results: dict[str, Any] = {}
    for c in cases:
        out_wav = wav_dir / f"{c.name}.wav"
        sr_y, y = read_wav_f32(out_wav)
        if sr_y != SR:
            raise AssertionError(f"{c.name}: output sample rate {sr_y} != {SR}")
        if y.shape != c.mix.shape:
            raise AssertionError(f"{c.name}: output shape {y.shape} != input shape {c.mix.shape}")
        if not np.isfinite(y).all():
            raise AssertionError(f"{c.name}: non-finite samples in output")
        peak_abs = float(np.max(np.abs(y)))
        clipped = peak_abs >= 1.0

        y_al = y[DELAY_SAMPLES:]
        x_al = c.mix[:-DELAY_SAMPLES]
        d_al = c.ref_d[:-DELAY_SAMPLES]
        m_al = c.ref_m[:-DELAY_SAMPLES]
        assert len(y_al) == ALIGNED_LEN

        dual_mono_max_diff: float | None = None
        if c.is_dual_mono_input:
            dual_mono_max_diff = float(np.max(np.abs(y[:, 0] - y[:, 1])))

        # Precompute full-clip masks per ear
        p0, a0, s0 = compute_voiced_masks(d_al[:, 0])
        p1, a1, s1 = compute_voiced_masks(d_al[:, 1])
        full_masks = {"peak": [p0, p1], "act": [a0, a1], "soft": [s0, s1]}

        base_case = baseline_v031["cases"].get(c.name) if baseline_v031 else None
        split_scores: dict[str, Any] = {}
        for sp in splits:
            base_sp = base_case["splits"].get(sp) if base_case else None
            split_scores[sp] = score_split(c, y_al, x_al, d_al, m_al, full_masks, sp, base_sp)

        case_results[c.name] = {
            "category": c.category,
            "synthetic_bed": c.synthetic_bed,
            "input_wav": str(c.input_wav.resolve()),
            "input_sha256": sha256_file(c.input_wav),
            "output_wav": str(out_wav.resolve()),
            "output_sha256": sha256_file(out_wav),
            "wall_sec": timings[c.name],
            "cli_stdout": stdouts[c.name],
            "peak_abs": peak_abs,
            "clipped": clipped,
            "finite": True,
            "length_ok": True,
            "dual_mono_max_diff": dual_mono_max_diff,
            "peak_scale": c.peak_scale,
            "notes": c.notes,
            "splits": split_scores,
        }

    report = {
        "run_name": run_name,
        "executable": str(exe_resolved),
        "executable_sha256": sha256_file(exe_resolved),
        "appimage_verification": appimage_info,
        "cli_args": CLI_BASE_ARGS,
        "clean_env": clean_env,
        "splits_evaluated": splits,
        "sample_rate": SR,
        "delay_samples": DELAY_SAMPLES,
        "cases": case_results,
    }
    report_path = run_dir / "metrics.json"
    report_path.write_text(json.dumps(report, indent=2), encoding="utf-8")
    return report


# ---------------------------------------------------------------------------
# Section 6 gate checker (no rounding before gating)
# ---------------------------------------------------------------------------


@dataclass
class GateCheck:
    gate_id: str
    group: str
    case: str
    passed: bool
    required: str
    actual: float | str
    baseline: float | str | None = None
    delta: float | None = None
    detail: str = ""


def check_section6_gates(
    cand: dict[str, Any],
    base_v031: dict[str, Any],
    base_preedit: dict[str, Any] | None,
    split: str = "heldout",
) -> dict[str, Any]:
    checks: list[GateCheck] = []

    def add(
        gate_id: str,
        group: str,
        case: str,
        passed: bool,
        required: str,
        actual: float | str,
        baseline: float | str | None = None,
        delta: float | None = None,
        detail: str = "",
    ) -> None:
        checks.append(
            GateCheck(gate_id, group, case, bool(passed), required, actual, baseline, delta, detail)
        )

    # 1. Controlled-gap stereo attenuation (>=4 dB orig, >=6 dB wide, no gap/ear worse >1 dB)
    for cname, req_db in (
        ("gap_orig_plus5", 4.0),
        ("gap_orig_0", 4.0),
        ("gap_orig_minus5", 4.0),
        ("gap_synthetic_wide_A_minus5", 6.0),
        ("gap_synthetic_wide_B_minus5", 6.0),
    ):
        cg = cand["cases"][cname]["splits"][split]["gaps"]
        bg = base_v031["cases"][cname]["splits"][split]["gaps"]
        delta = cg["aggregate_stereo_atten_db"] - bg["aggregate_stereo_atten_db"]
        add(
            f"gap_atten:{cname}",
            "controlled_gap_attenuation",
            cname,
            delta >= req_db,
            f">= +{req_db:.1f} dB vs v0.3.1",
            cg["aggregate_stereo_atten_db"],
            bg["aggregate_stereo_atten_db"],
            delta,
        )
        for ear_key in ("aggregate_L_atten_db", "aggregate_R_atten_db"):
            ed = cg[ear_key] - bg[ear_key]
            add(
                f"gap_ear_noreg:{cname}:{ear_key}",
                "controlled_gap_attenuation",
                cname,
                ed >= -1.0,
                "no ear worse by >1 dB",
                cg[ear_key],
                bg[ear_key],
                ed,
            )
        for c_item, b_item in zip(cg["per_gap"], bg["per_gap"]):
            assert c_item["gap_id"] == b_item["gap_id"]
            for fld in ("stereo_atten_db", "L_atten_db", "R_atten_db"):
                gd = c_item[fld] - b_item[fld]
                add(
                    f"gap_indiv_noreg:{cname}:{c_item['gap_id']}:{fld}",
                    "controlled_gap_attenuation",
                    cname,
                    gd >= -1.0,
                    "no individual gap/ear worse by >1 dB",
                    c_item[fld],
                    b_item[fld],
                    gd,
                )

    # 2. Active SI-SDR, centered wide -5
    wide5_deltas = []
    for cname in ("synthetic_wide_A_minus5", "synthetic_wide_B_minus5"):
        cs = cand["cases"][cname]["splits"][split]
        bs = base_v031["cases"][cname]["splits"][split]
        d_mean = cs["si_sdr_mean_db"] - bs["si_sdr_mean_db"]
        d_min = cs["si_sdr_min_db"] - bs["si_sdr_min_db"]
        wide5_deltas.append(d_mean)
        add(
            f"wide5_sisdr_pos:{cname}",
            "active_sisdr_wide_minus5",
            cname,
            d_mean > 0.0,
            "> 0.0 dB mean-ear improvement",
            cs["si_sdr_mean_db"],
            bs["si_sdr_mean_db"],
            d_mean,
        )
        add(
            f"wide5_sisdr_min:{cname}",
            "active_sisdr_wide_minus5",
            cname,
            d_min >= 0.0,
            "worse-ear score no regression (>= 0.0 dB)",
            cs["si_sdr_min_db"],
            bs["si_sdr_min_db"],
            d_min,
        )
    avg_wide5_delta = 0.5 * (wide5_deltas[0] + wide5_deltas[1])
    add(
        "wide5_sisdr_avg_AB",
        "active_sisdr_wide_minus5",
        "synthetic_wide_A+B_minus5",
        avg_wide5_delta >= 0.30,
        ">= +0.30 dB mean-ear improvement averaged over A and B",
        avg_wide5_delta,
        0.0,
        avg_wide5_delta,
    )

    # 3. Active SI-SDR, original mixes and wide 0 (mean and min within 0.1 dB or better)
    for cname in ("orig_plus5", "orig_0", "orig_minus5", "synthetic_wide_A_0", "synthetic_wide_B_0"):
        cs = cand["cases"][cname]["splits"][split]
        bs = base_v031["cases"][cname]["splits"][split]
        d_mean = cs["si_sdr_mean_db"] - bs["si_sdr_mean_db"]
        d_min = cs["si_sdr_min_db"] - bs["si_sdr_min_db"]
        add(
            f"sisdr_mean_noreg:{cname}",
            "active_sisdr_orig_and_wide0",
            cname,
            d_mean >= -0.1,
            ">= -0.1 dB mean SI-SDR vs v0.3.1",
            cs["si_sdr_mean_db"],
            bs["si_sdr_mean_db"],
            d_mean,
        )
        add(
            f"sisdr_min_noreg:{cname}",
            "active_sisdr_orig_and_wide0",
            cname,
            d_min >= -0.1,
            ">= -0.1 dB min-ear SI-SDR vs v0.3.1",
            cs["si_sdr_min_db"],
            bs["si_sdr_min_db"],
            d_min,
        )

    # 4. Original unmodified -5 vs pre-edit Auto
    if base_preedit is not None:
        cs = cand["cases"]["orig_minus5"]["splits"][split]
        ps = base_preedit["cases"]["orig_minus5"]["splits"][split]
        sm_red = ps["active_side_mid_db"] - cs["active_side_mid_db"]
        d_mean = cs["si_sdr_mean_db"] - ps["si_sdr_mean_db"]
        add(
            "orig_minus5_vs_preedit_sidemid",
            "orig_minus5_vs_preedit",
            "orig_minus5",
            sm_red >= 2.0,
            ">= 2.0 dB less active side/mid energy ratio vs pre-edit Auto",
            cs["active_side_mid_db"],
            ps["active_side_mid_db"],
            -sm_red,
        )
        add(
            "orig_minus5_vs_preedit_sisdr",
            "orig_minus5_vs_preedit",
            "orig_minus5",
            d_mean >= -0.1,
            "no mean active SI-SDR loss > 0.1 dB vs pre-edit Auto",
            cs["si_sdr_mean_db"],
            ps["si_sdr_mean_db"],
            d_mean,
        )
    else:
        add(
            "orig_minus5_vs_preedit_missing",
            "orig_minus5_vs_preedit",
            "orig_minus5",
            False,
            "pre-edit Auto baseline required",
            "missing",
        )

    # 5. Stereo leakage, centered wide -5 (>=3 dB lower active side/mid ratio per transform)
    for cname in ("synthetic_wide_A_minus5", "synthetic_wide_B_minus5"):
        cs = cand["cases"][cname]["splits"][split]
        bs = base_v031["cases"][cname]["splits"][split]
        sm_red = bs["active_side_mid_db"] - cs["active_side_mid_db"]
        add(
            f"wide5_sidemid:{cname}",
            "stereo_leakage_wide_minus5",
            cname,
            sm_red >= 3.0,
            ">= 3.0 dB lower active side/mid energy ratio vs v0.3.1",
            cs["active_side_mid_db"],
            bs["active_side_mid_db"],
            -sm_red,
        )

    # 6. Voice retention across original, wide, clean, panned, moving-pan and two-voice cases
    standard_voice_cases = [
        "orig_plus5",
        "orig_0",
        "orig_minus5",
        "synthetic_wide_A_0",
        "synthetic_wide_A_minus5",
        "synthetic_wide_B_0",
        "synthetic_wide_B_minus5",
        "dialogue_only",
        "pan_soft_L_minus5",
        "pan_soft_R_minus5",
        "pan_hard_L_minus5",
        "pan_hard_R_minus5",
        "clean_pan_soft_L",
        "clean_pan_soft_R",
        "clean_pan_hard_L",
        "clean_pan_hard_R",
    ]
    for cname in standard_voice_cases:
        cs = cand["cases"][cname]["splits"][split]
        bs = base_v031["cases"][cname]["splits"][split]
        for ear_name, ce in cs["ears"].items():
            be = bs["ears"][ear_name]
            d_act = ce["active_proj_db"] - be["active_proj_db"]
            add(
                f"voice_act_proj:{cname}:{ear_name}",
                "voice_retention",
                cname,
                ce["active_proj_positive"] and abs(d_act) <= 1.0,
                "positive & within +/-1.0 dB vs v0.3.1",
                ce["active_proj_db"],
                be["active_proj_db"],
                d_act,
            )
            if ce["soft_proj_db"] is not None and be["soft_proj_db"] is not None:
                d_soft = ce["soft_proj_db"] - be["soft_proj_db"]
                add(
                    f"voice_soft_proj:{cname}:{ear_name}",
                    "voice_retention",
                    cname,
                    ce["soft_proj_positive"] and d_soft >= -0.5,
                    "positive & soft projection loss <= 0.5 dB",
                    ce["soft_proj_db"],
                    be["soft_proj_db"],
                    d_soft,
                )
            d_d6 = ce["d6_pct"] - be["d6_pct"]
            d_d6_ref = ce["d6_ref_med_pct"] - be["d6_pct"]
            add(
                f"voice_d6:{cname}:{ear_name}",
                "voice_retention",
                cname,
                d_d6 <= 1.0,
                "d6 increase <= 1.0 pp",
                ce["d6_pct"],
                be["d6_pct"],
                d_d6,
            )
            add(
                f"voice_d6_refmed:{cname}:{ear_name}",
                "voice_retention",
                cname,
                d_d6_ref <= 1.0,
                "d6 (baseline median) increase <= 1.0 pp",
                ce["d6_ref_med_pct"],
                be["d6_pct"],
                d_d6_ref,
            )
        if "hard_pan_separation" in cs:
            c_sep = cs["hard_pan_separation"]["separation_db"]
            b_sep = bs["hard_pan_separation"]["separation_db"]
            loss = min(b_sep, 30.0) - min(c_sep, 30.0)
            add(
                f"hard_pan_sep:{cname}",
                "voice_retention",
                cname,
                loss <= 3.0,
                "hard-pan separation loss <= 3.0 dB up to 30 dB",
                c_sep,
                b_sep,
                c_sep - b_sep,
                detail=f"capped_loss={loss:.3f} dB",
            )

    # Moving pan stable sections
    for cname in ("moving_pan_minus5", "clean_moving_pan"):
        cs = cand["cases"][cname]["splits"][split]
        bs = base_v031["cases"][cname]["splits"][split]
        for sec_name, csec in cs["sections"].items():
            bsec = bs["sections"][sec_name]
            ce = csec["ear"]
            be = bsec["ear"]
            d_act = ce["active_proj_db"] - be["active_proj_db"]
            add(
                f"moving_act_proj:{cname}:{sec_name}",
                "voice_retention",
                cname,
                ce["active_proj_positive"] and abs(d_act) <= 1.0,
                "positive & within +/-1.0 dB vs v0.3.1",
                ce["active_proj_db"],
                be["active_proj_db"],
                d_act,
            )
            if ce["soft_proj_db"] is not None and be["soft_proj_db"] is not None:
                d_soft = ce["soft_proj_db"] - be["soft_proj_db"]
                add(
                    f"moving_soft_proj:{cname}:{sec_name}",
                    "voice_retention",
                    cname,
                    ce["soft_proj_positive"] and d_soft >= -0.5,
                    "positive & soft projection loss <= 0.5 dB",
                    ce["soft_proj_db"],
                    be["soft_proj_db"],
                    d_soft,
                )
            d_d6 = ce["d6_pct"] - be["d6_pct"]
            d_d6_ref = ce["d6_ref_med_pct"] - be["d6_pct"]
            add(
                f"moving_d6:{cname}:{sec_name}",
                "voice_retention",
                cname,
                d_d6 <= 1.0,
                "d6 increase <= 1.0 pp",
                ce["d6_pct"],
                be["d6_pct"],
                d_d6,
            )
            add(
                f"moving_d6_refmed:{cname}:{sec_name}",
                "voice_retention",
                cname,
                d_d6_ref <= 1.0,
                "d6 (baseline median) increase <= 1.0 pp",
                ce["d6_ref_med_pct"],
                be["d6_pct"],
                d_d6_ref,
            )
            c_sep = csec["hard_pan_separation"]["separation_db"]
            b_sep = bsec["hard_pan_separation"]["separation_db"]
            loss = min(b_sep, 30.0) - min(c_sep, 30.0)
            add(
                f"moving_pan_sep:{cname}:{sec_name}",
                "voice_retention",
                cname,
                loss <= 3.0,
                "hard-pan separation loss <= 3.0 dB up to 30 dB",
                c_sep,
                b_sep,
                c_sep - b_sep,
                detail=f"capped_loss={loss:.3f} dB",
            )

    # Simultaneous two-voice cases
    for cname in ("two_voice_LR_minus5", "clean_two_voice_LR"):
        cs = cand["cases"][cname]["splits"][split]
        bs = base_v031["cases"][cname]["splits"][split]
        cj = cs["two_voice_joint"]
        bj = bs["two_voice_joint"]
        for ear_name in ("L", "R"):
            d_coef = cj[ear_name]["intended_coef_db"] - bj[ear_name]["intended_coef_db"]
            add(
                f"two_voice_coef:{cname}:{ear_name}",
                "voice_retention",
                cname,
                cj[ear_name]["intended_positive"] and abs(d_coef) <= 1.5,
                "positive & intended two-voice coef within +/-1.5 dB",
                cj[ear_name]["intended_coef_db"],
                bj[ear_name]["intended_coef_db"],
                d_coef,
            )
            ce = cs["ears"][ear_name]
            be = bs["ears"][ear_name]
            if ce["soft_proj_db"] is not None and be["soft_proj_db"] is not None:
                d_soft = ce["soft_proj_db"] - be["soft_proj_db"]
                add(
                    f"two_voice_soft_proj:{cname}:{ear_name}",
                    "voice_retention",
                    cname,
                    ce["soft_proj_positive"] and d_soft >= -0.5,
                    "positive & soft projection loss <= 0.5 dB",
                    ce["soft_proj_db"],
                    be["soft_proj_db"],
                    d_soft,
                )
            d_d6 = ce["d6_pct"] - be["d6_pct"]
            d_d6_ref = ce["d6_ref_med_pct"] - be["d6_pct"]
            add(
                f"two_voice_d6:{cname}:{ear_name}",
                "voice_retention",
                cname,
                d_d6 <= 1.0,
                "d6 increase <= 1.0 pp",
                ce["d6_pct"],
                be["d6_pct"],
                d_d6,
            )
            add(
                f"two_voice_d6_refmed:{cname}:{ear_name}",
                "voice_retention",
                cname,
                d_d6_ref <= 1.0,
                "d6 (baseline median) increase <= 1.0 pp",
                ce["d6_ref_med_pct"],
                be["d6_pct"],
                d_d6_ref,
            )

    # 7. Controlled gaps and quiet returns (return proj loss <=1 dB, active proj loss <=1 dB)
    gap_and_qr_cases = [
        "gap_orig_plus5",
        "gap_orig_0",
        "gap_orig_minus5",
        "gap_synthetic_wide_A_minus5",
        "gap_synthetic_wide_B_minus5",
        "quiet_return_orig_minus5",
        "quiet_return_synthetic_wide_A_minus5",
        "quiet_return_synthetic_wide_B_minus5",
    ]
    for cname in gap_and_qr_cases:
        cs = cand["cases"][cname]["splits"][split]
        bs = base_v031["cases"][cname]["splits"][split]
        cg = cs["gaps"]
        bg = bs["gaps"]
        for ear_name in ("L", "R"):
            d_ret = cg[f"return_proj_{ear_name}_db"] - bg[f"return_proj_{ear_name}_db"]
            add(
                f"return_proj:{cname}:{ear_name}",
                "gaps_and_quiet_returns",
                cname,
                cg[f"return_proj_{ear_name}_positive"] and d_ret >= -1.0,
                "positive & pooled return projection loss <= 1.0 dB",
                cg[f"return_proj_{ear_name}_db"],
                bg[f"return_proj_{ear_name}_db"],
                d_ret,
            )
            ce = cs["ears"][ear_name]
            be = bs["ears"][ear_name]
            d_act = ce["active_proj_db"] - be["active_proj_db"]
            add(
                f"gap_act_proj:{cname}:{ear_name}",
                "gaps_and_quiet_returns",
                cname,
                ce["active_proj_positive"] and d_act >= -1.0,
                "positive & active projection loss <= 1.0 dB",
                ce["active_proj_db"],
                be["active_proj_db"],
                d_act,
            )

    # 8. Pumping and music-only
    for cname in gap_and_qr_cases:
        cg = cand["cases"][cname]["splits"][split]["gaps"]
        bg = base_v031["cases"][cname]["splits"][split]["gaps"]
        d_pump = cg["pumping_p95_db"] - bg["pumping_p95_db"]
        add(
            f"pumping:{cname}",
            "pumping_and_music_only",
            cname,
            d_pump <= 1.0,
            "p95 increase <= 1.0 dB",
            cg["pumping_p95_db"],
            bg["pumping_p95_db"],
            d_pump,
        )

    cm = cand["cases"]["music_only"]["splits"][split]["music_only_stereo_atten_db"]
    bm = base_v031["cases"]["music_only"]["splits"][split]["music_only_stereo_atten_db"]
    add(
        "music_only_atten",
        "pumping_and_music_only",
        "music_only",
        (cm - bm) >= -0.2,
        "music-only stereo attenuation loss <= 0.2 dB",
        cm,
        bm,
        cm - bm,
    )

    # 9. Integrity
    for cname, cr in cand["cases"].items():
        add(
            f"integrity_finite_noclip:{cname}",
            "integrity",
            cname,
            cr["finite"] and cr["length_ok"] and (not cr["clipped"]),
            "finite, same length, peak < 1.0",
            cr["peak_abs"],
        )
        if cr["dual_mono_max_diff"] is not None:
            add(
                f"integrity_dual_mono:{cname}",
                "integrity",
                cname,
                cr["dual_mono_max_diff"] == 0.0,
                "exact dual-mono channels from reset (max_diff == 0.0)",
                cr["dual_mono_max_diff"],
            )

    all_passed = all(c.passed for c in checks)
    failed = [c for c in checks if not c.passed]
    return {
        "split": split,
        "candidate_run": cand["run_name"],
        "baseline_v031_run": base_v031["run_name"],
        "baseline_preedit_run": base_preedit["run_name"] if base_preedit else None,
        "total_checks": len(checks),
        "passed_checks": len(checks) - len(failed),
        "failed_checks": len(failed),
        "all_passed": all_passed,
        "failures": [c.__dict__ for c in failed],
        "checks": [c.__dict__ for c in checks],
    }


def export_listening_pairs(
    cand: dict[str, Any],
    base_v031: dict[str, Any],
    base_preedit: dict[str, Any] | None,
    cases_by_name: dict[str, EvalCase],
    dest_dir: Path,
) -> list[str]:
    """
    Save aligned before/after listening WAVs at original gain and separate
    active-projection-matched copies for real -5, both wide -5, gapped and
    quiet returns under dest_dir.
    """
    dest_dir.mkdir(parents=True, exist_ok=True)
    target_cases = [
        "orig_minus5",
        "synthetic_wide_A_minus5",
        "synthetic_wide_B_minus5",
        "gap_orig_minus5",
        "gap_synthetic_wide_A_minus5",
        "gap_synthetic_wide_B_minus5",
        "quiet_return_orig_minus5",
        "quiet_return_synthetic_wide_A_minus5",
        "quiet_return_synthetic_wide_B_minus5",
    ]
    written: list[str] = []

    def proj_match_gain(y_al: np.ndarray, d_al: np.ndarray) -> float:
        p0, a0, _ = compute_voiced_masks(d_al[:, 0])
        p1, a1, _ = compute_voiced_masks(d_al[:, 1])
        act = np.repeat(a0 & a1, FRAME_SAMPLES)
        n = len(act)
        ya = y_al[:n][act].astype(np.float64)
        da = d_al[:n][act].astype(np.float64)
        alpha = float(np.sum(ya * da) / (np.sum(da * da) + EPS_E))
        if alpha <= 1e-6:
            return 1.0
        return 1.0 / alpha

    for cname in target_cases:
        c = cases_by_name[cname]
        d_al = c.ref_d[:-DELAY_SAMPLES]
        x_al = c.mix[:-DELAY_SAMPLES]
        _, y_cand = read_wav_f32(Path(cand["cases"][cname]["output_wav"]))
        _, y_v031 = read_wav_f32(Path(base_v031["cases"][cname]["output_wav"]))
        y_cand_al = y_cand[DELAY_SAMPLES:]
        y_v031_al = y_v031[DELAY_SAMPLES:]

        items: list[tuple[str, np.ndarray]] = [
            ("input_aligned", x_al),
            ("before_v0.3.1", y_v031_al),
            ("after_v0.3.2", y_cand_al),
        ]
        if base_preedit is not None:
            _, y_pre = read_wav_f32(Path(base_preedit["cases"][cname]["output_wav"]))
            items.append(("before_preedit", y_pre[DELAY_SAMPLES:]))

        for label, sig in items:
            p_orig = dest_dir / f"{cname}__{label}_orig.wav"
            write_wav_f32(p_orig, sig, SR)
            written.append(str(p_orig.resolve()))

            if label != "input_aligned":
                g = proj_match_gain(sig, d_al)
                matched = sig.astype(np.float64) * g
                peak = float(np.max(np.abs(matched)))
                if peak > 0.99:
                    matched *= 0.99 / peak
                p_match = dest_dir / f"{cname}__{label}_projmatched.wav"
                write_wav_f32(p_match, matched.astype(np.float32), SR)
                written.append(str(p_match.resolve()))

    return written


def print_summary(
    report: dict[str, Any],
    gate_summary: dict[str, Any] | None = None,
    split: str = "heldout",
) -> None:
    print(f"\n=== Eval Run: {report['run_name']} (split={split}) ===")
    print(f"Executable: {report['executable']} (sha256={report['executable_sha256'][:12]}...)")
    for cname, cr in report["cases"].items():
        if split not in cr["splits"]:
            continue
        sp = cr["splits"][split]
        if "music_only_stereo_atten_db" in sp:
            print(
                f"  {cname:38s} atten={sp['music_only_stereo_atten_db']:6.2f} dB "
                f"(L={sp['music_only_L_atten_db']:.2f}, R={sp['music_only_R_atten_db']:.2f})"
            )
        elif "gaps" in sp:
            g = sp["gaps"]
            sm = sp.get("active_side_mid_db", float("nan"))
            print(
                f"  {cname:38s} gapAtten={g['aggregate_stereo_atten_db']:6.2f} dB "
                f"pumpP95={g['pumping_p95_db']:5.2f} dB "
                f"retProj=({g['return_proj_L_db']:+.2f},{g['return_proj_R_db']:+.2f}) "
                f"S/M={sm:+6.2f}"
            )
        elif "sections" in sp:
            parts = []
            for sn, sec in sp["sections"].items():
                parts.append(
                    f"{sn}:proj={sec['ear']['active_proj_db']:+.2f},sep={sec['hard_pan_separation']['separation_db']:.1f}"
                )
            print(f"  {cname:38s} " + " | ".join(parts))
        elif "two_voice_joint" in sp:
            tj = sp["two_voice_joint"]
            print(
                f"  {cname:38s} coefL={tj['L']['intended_coef_db']:+.2f} dB (sep={tj['L']['separation_db']:.1f}) "
                f"coefR={tj['R']['intended_coef_db']:+.2f} dB (sep={tj['R']['separation_db']:.1f})"
            )
        elif "si_sdr_mean_db" in sp:
            sm = sp.get("active_side_mid_db", float("nan"))
            print(
                f"  {cname:38s} SI-SDR mean={sp['si_sdr_mean_db']:6.2f} min={sp['si_sdr_min_db']:6.2f} "
                f"S/M={sm:+6.2f} "
                f"proj=({sp['ears']['L']['active_proj_db']:+.2f},{sp['ears']['R']['active_proj_db']:+.2f})"
            )
        else:
            ear_k = next(iter(sp["ears"].keys()))
            em = sp["ears"][ear_k]
            sep = sp.get("hard_pan_separation", {}).get("separation_db", float("nan"))
            print(
                f"  {cname:38s} ear={ear_k} SI-SDR={em['si_sdr_db']:6.2f} "
                f"proj={em['active_proj_db']:+.2f} soft={em['soft_proj_db']:+.2f} sep={sep:.1f}"
            )

    if gate_summary is not None:
        print(
            f"\n=== Section 6 Gates ({gate_summary['split']}): "
            f"{gate_summary['passed_checks']}/{gate_summary['total_checks']} passed, "
            f"{gate_summary['failed_checks']} failed ==="
        )
        for f in gate_summary["failures"]:
            print(
                f"  [FAIL] {f['gate_id']}: actual={f['actual']} baseline={f['baseline']} "
                f"delta={f['delta']} required=({f['required']}) {f['detail']}"
            )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="ClearSpeech Local v0.3.2 Auto evaluation suite")
    parser.add_argument("--run-name", required=True, help="Name of this evaluation run")
    parser.add_argument("--exe", required=True, help="Explicit path to clearspeech-native or AppRun")
    parser.add_argument("--out-root", default=str(DEFAULT_OUT_ROOT), help="Output directory")
    parser.add_argument(
        "--splits",
        default="all",
        choices=("dev", "heldout", "all"),
        help="Which splits to score (use 'dev' during tuning before freeze)",
    )
    parser.add_argument("--clean-env", action="store_true", help="Unset CLEARSPEECH_MODELS_DIR and ORT_LIB_PATH")
    parser.add_argument("--verify-appimage", default=None, help="AppImage path to verify against manifest")
    parser.add_argument("--manifest", default=None, help="SHA256SUMS manifest for --verify-appimage")
    parser.add_argument("--compare-v031", default=None, help="Path to v0.3.1 metrics.json")
    parser.add_argument("--compare-preedit", default=None, help="Path to pre-edit metrics.json")
    parser.add_argument("--gate-split", default="heldout", choices=("dev", "heldout", "full"))
    parser.add_argument("--enforce-gates", action="store_true", help="Exit 1 if any gate fails")
    parser.add_argument("--export-listening", default=None, help="Directory for aligned before/after WAVs")
    parser.add_argument("--workers", type=int, default=4, help="Parallel worker processes")
    args = parser.parse_args(argv)

    out_root = Path(args.out_root)
    inputs_dir = out_root / "inputs"

    appimage_info = None
    if args.verify_appimage:
        if not args.manifest:
            raise ValueError("--manifest is required when --verify-appimage is given")
        digest = verify_manifest_entry(Path(args.verify_appimage), Path(args.manifest))
        appimage_info = {
            "appimage": str(Path(args.verify_appimage).resolve()),
            "manifest": str(Path(args.manifest).resolve()),
            "sha256": digest,
            "verified": True,
        }

    cases = generate_corpus(inputs_dir)
    cases_by_name = {c.name: c for c in cases}

    base_v031 = (
        json.loads(Path(args.compare_v031).read_text(encoding="utf-8"))
        if args.compare_v031
        else None
    )
    base_preedit = (
        json.loads(Path(args.compare_preedit).read_text(encoding="utf-8"))
        if args.compare_preedit
        else None
    )

    splits = ["dev", "heldout", "full"] if args.splits == "all" else [args.splits]
    report = evaluate_run(
        run_name=args.run_name,
        exe_path=Path(args.exe),
        cases=cases,
        out_root=out_root,
        splits=splits,
        clean_env=args.clean_env,
        workers=args.workers,
        baseline_v031=base_v031,
        appimage_info=appimage_info,
    )

    gate_summary = None
    if base_v031 is not None:
        if args.gate_split not in splits:
            raise ValueError(f"--gate-split {args.gate_split} not in evaluated splits {splits}")
        gate_summary = check_section6_gates(report, base_v031, base_preedit, split=args.gate_split)
        gates_path = out_root / "runs" / args.run_name / f"gates_{args.gate_split}.json"
        gates_path.write_text(json.dumps(gate_summary, indent=2), encoding="utf-8")

    display_split = args.gate_split if args.gate_split in splits else splits[0]
    print_summary(report, gate_summary, split=display_split)

    if args.export_listening:
        if base_v031 is None:
            raise ValueError("--compare-v031 is required with --export-listening")
        written = export_listening_pairs(
            report, base_v031, base_preedit, cases_by_name, Path(args.export_listening)
        )
        print(f"\nExported {len(written)} listening WAVs to {Path(args.export_listening).resolve()}")

    if args.enforce_gates and gate_summary is not None and not gate_summary["all_passed"]:
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
