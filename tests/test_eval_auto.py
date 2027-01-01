#!/usr/bin/env python3
"""Unit tests for scripts/eval_auto.py metrics and Section 6 gate logic."""
from __future__ import annotations

import math
import sys
import unittest
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))

import eval_auto as ea  # noqa: E402


def make_synthetic_speech(n: int = ea.ALIGNED_LEN, seed: int = 7) -> np.ndarray:
    rng = np.random.default_rng(seed)
    t = np.arange(n, dtype=np.float64) / ea.SR
    sig = (
        0.18 * np.sin(2 * np.pi * 210.0 * t)
        + 0.11 * np.sin(2 * np.pi * 630.0 * t + 0.4)
        + 0.05 * rng.standard_normal(n)
    )
    # Create varying amplitude envelope with active, soft, and silent frames
    env = np.zeros(n, dtype=np.float64)
    nf = n // ea.FRAME_SAMPLES
    for i in range(nf):
        s = i * ea.FRAME_SAMPLES
        e = s + ea.FRAME_SAMPLES
        m = i % 10
        if m in (0, 1):
            env[s:e] = 0.0  # silent
        elif m in (2, 3):
            env[s:e] = 0.15  # soft (0.06..0.25 of peak)
        else:
            env[s:e] = 0.5 + 0.5 * ((i % 4) / 3.0)  # active
    return (sig * env).astype(np.float32)


class TestEvalAutoMetrics(unittest.TestCase):
    def setUp(self) -> None:
        self.d_mono = make_synthetic_speech(ea.ALIGNED_LEN, seed=11)
        self.d_stereo = np.stack([self.d_mono, self.d_mono], axis=1)
        self.peak, self.act, self.soft = ea.compute_voiced_masks(self.d_mono)
        self.assertGreater(int(np.sum(self.act)), 20)
        self.assertGreater(int(np.sum(self.soft)), 10)

    def test_identity_signal(self) -> None:
        m = ea.compute_ear_metrics(self.d_mono, self.d_mono, self.act, self.soft)
        self.assertTrue(m["active_proj_positive"])
        self.assertTrue(m["soft_proj_positive"])
        self.assertAlmostEqual(m["active_proj_db"], 0.0, places=4)
        self.assertAlmostEqual(m["soft_proj_db"], 0.0, places=4)
        self.assertGreater(m["si_sdr_db"], 90.0)
        self.assertEqual(m["d6_pct"], 0.0)
        self.assertEqual(m["d6_ref_med_pct"], 0.0)

    def test_muted_signal_fails_projection(self) -> None:
        zeros = np.zeros_like(self.d_mono)
        m = ea.compute_ear_metrics(zeros, self.d_mono, self.act, self.soft)
        self.assertFalse(m["active_proj_positive"])
        self.assertFalse(m["soft_proj_positive"])
        self.assertTrue(math.isinf(m["active_proj_db"]) and m["active_proj_db"] < 0)

    def test_global_attenuation_fails_voice_check(self) -> None:
        # Global -6 dB cut preserves SI-SDR (scale-invariant!) and self-median d6,
        # but MUST fail signed projection gain and baseline-median d6!
        rng = np.random.default_rng(123)
        y_noisy = (self.d_mono + 0.02 * rng.standard_normal(len(self.d_mono))).astype(np.float32)
        base = ea.compute_ear_metrics(y_noisy, self.d_mono, self.act, self.soft)
        att_y = (y_noisy * 0.5).astype(np.float32)  # -6.02 dB
        cand = ea.compute_ear_metrics(
            att_y, self.d_mono, self.act, self.soft, baseline_med=base["active_median_db"]
        )
        # SI-SDR is unchanged (scale-invariant), proving why projection + ref-med d6 are mandatory
        self.assertAlmostEqual(cand["si_sdr_db"], base["si_sdr_db"], places=3)
        self.assertAlmostEqual(cand["active_proj_db"] - base["active_proj_db"], -6.0206, places=2)
        self.assertGreater(abs(cand["active_proj_db"] - base["active_proj_db"]), 1.0)
        self.assertLess(cand["soft_proj_db"] - base["soft_proj_db"], -0.5)
        self.assertGreater(cand["d6_ref_med_pct"] - base["d6_pct"], 50.0)

    def test_antiphase_fails_nonpositive_projection(self) -> None:
        anti = (-self.d_mono).astype(np.float32)
        alpha, db, pos = ea.signed_projection_db(anti, self.d_mono)
        self.assertLess(alpha, 0.0)
        self.assertFalse(pos)
        self.assertTrue(math.isinf(db) and db < 0)

        # Anti-phase residual added so total projection flips negative
        m = ea.compute_ear_metrics(anti, self.d_mono, self.act, self.soft)
        self.assertFalse(m["active_proj_positive"])

    def test_channel_swapped_hard_pan_and_two_voice(self) -> None:
        # Hard-pan L: voice on L, silence on R
        y_ok = np.stack([self.d_mono, np.zeros_like(self.d_mono)], axis=1)
        y_swapped = np.stack([np.zeros_like(self.d_mono), self.d_mono], axis=1)
        act_samp = np.repeat(self.act, ea.FRAME_SAMPLES)

        sep_ok = ea.compute_hard_pan_separation_db(y_ok, self.d_mono, 0, act_samp)
        sep_swapped = ea.compute_hard_pan_separation_db(y_swapped, self.d_mono, 0, act_samp)
        self.assertGreaterEqual(sep_ok["separation_db"], 59.9)
        self.assertLess(sep_swapped["separation_db"], -100.0)

        # Two-voice channel swap
        v2 = make_synthetic_speech(ea.ALIGNED_LEN, seed=99)
        _, act2, _ = ea.compute_voiced_masks(v2)
        y_two_ok = np.stack([self.d_mono, v2], axis=1)
        y_two_swap = np.stack([v2, self.d_mono], axis=1)
        j_ok = ea.compute_two_voice_joint(y_two_ok, self.d_mono, v2, self.act, act2)
        j_swap = ea.compute_two_voice_joint(y_two_swap, self.d_mono, v2, self.act, act2)
        self.assertAlmostEqual(j_ok["L"]["intended_coef_db"], 0.0, places=3)
        self.assertAlmostEqual(j_ok["R"]["intended_coef_db"], 0.0, places=3)
        self.assertLess(abs(j_swap["L"]["intended_coef"]), 0.05)
        self.assertLess(abs(j_swap["R"]["intended_coef"]), 0.05)

    def test_empty_masks_and_zero_ref_rejected(self) -> None:
        empty_mask = np.zeros(len(self.act), dtype=bool)
        with self.assertRaises(ValueError):
            ea.compute_ear_metrics(self.d_mono, self.d_mono, empty_mask, empty_mask)
        with self.assertRaises(ValueError):
            ea.signed_projection_db(self.d_mono, np.zeros_like(self.d_mono))
        with self.assertRaises(ValueError):
            ea.compute_side_mid_ratio_db(self.d_stereo, np.zeros(100, dtype=bool))

    def test_wide_bed_generation_36pct_side_and_rms(self) -> None:
        rng = np.random.default_rng(42)
        m = rng.standard_normal((ea.FULL_LEN, 2)).astype(np.float32) * 0.1
        for tf in ("A", "B"):
            w = ea.build_wide_music_bed(m, tf)
            for h in (0, 1):
                s = h * ea.HALF_SAMPLES
                e = s + ea.HALF_SAMPLES
                seg = w[s:e].astype(np.float64)
                mid = 0.5 * (seg[:, 0] + seg[:, 1])
                side = 0.5 * (seg[:, 0] - seg[:, 1])
                share = np.sum(side ** 2) / (np.sum(mid ** 2) + np.sum(side ** 2))
                self.assertAlmostEqual(float(share), 0.36, places=5)
                self.assertAlmostEqual(ea.stereo_rms(w[s:e]), ea.stereo_rms(m[s:e]), places=5)

    def test_gap_attenuation_and_pumping_metrics(self) -> None:
        rng = np.random.default_rng(13)
        music = (rng.standard_normal((ea.FULL_LEN, 2)) * 0.15).astype(np.float32)
        d_full = np.zeros((ea.FULL_LEN, 2), dtype=np.float32)
        d_full[: ea.ALIGNED_LEN] = self.d_stereo
        env = ea.build_gap_envelope(ea.FULL_LEN, quiet_return=False)
        d_gap = (d_full * env[:, None]).astype(np.float32)
        mix = (d_gap + music).astype(np.float32)

        # Constant 0.25x attenuation (-12.04 dB) in output -> 12.04 dB pause atten, ~0 dB pumping
        y_const = (mix * 0.25).astype(np.float32)
        g = ea.compute_gap_and_pumping_metrics(
            y_const[:-ea.DELAY_SAMPLES],
            mix[:-ea.DELAY_SAMPLES],
            music[:-ea.DELAY_SAMPLES],
            d_gap[:-ea.DELAY_SAMPLES],
            ea.HALF_SAMPLES,
            ea.ALIGNED_LEN,
        )
        self.assertEqual(g["gap_count"], 3)
        self.assertAlmostEqual(g["aggregate_stereo_atten_db"], 12.0412, places=2)
        self.assertAlmostEqual(g["pumping_p95_db"], 0.0, places=3)

        # Alternating 1.0 / 0.25 every 10 ms -> ~12 dB pumping
        y_pump = mix.copy()
        for blk in range(0, len(y_pump), ea.BLOCK_10MS):
            if (blk // ea.BLOCK_10MS) % 2 == 1:
                y_pump[blk : blk + ea.BLOCK_10MS] *= 0.25
        gp = ea.compute_gap_and_pumping_metrics(
            y_pump[:-ea.DELAY_SAMPLES],
            mix[:-ea.DELAY_SAMPLES],
            music[:-ea.DELAY_SAMPLES],
            d_gap[:-ea.DELAY_SAMPLES],
            ea.HALF_SAMPLES,
            ea.ALIGNED_LEN,
        )
        self.assertGreater(gp["pumping_p95_db"], 10.0)

    def test_side_mid_ratio_db(self) -> None:
        # Pure mono -> very low side/mid
        act = np.ones(ea.FRAME_SAMPLES * 4, dtype=bool)
        mono = np.stack([self.d_mono[: len(act)], self.d_mono[: len(act)]], axis=1)
        self.assertLess(ea.compute_side_mid_ratio_db(mono, act), -80.0)
        # 36% side / 64% mid -> 10*log10(0.36/0.64) = -2.4988 dB
        u = self.d_mono[: len(act)].astype(np.float64)
        v = np.roll(u, 333)
        v = v - (np.dot(v, u) / np.dot(u, u)) * u
        v *= np.linalg.norm(u) / np.linalg.norm(v)
        wide = np.stack([0.8 * u + 0.6 * v, 0.8 * u - 0.6 * v], axis=1).astype(np.float32)
        self.assertAlmostEqual(ea.compute_side_mid_ratio_db(wide, act), 10.0 * math.log10(0.36 / 0.64), places=3)


if __name__ == "__main__":
    unittest.main()
