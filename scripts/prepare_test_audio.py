#!/usr/bin/env python3
"""
Prepare two reproducible test-audio suites (keeping separated ground-truth stems
and controlled mixtures at +5 dB, 0 dB, and -5 dB SNR):
  1. test-audio/real/       — Licensed real human spoken dialogue + real instrumental music
  2. test-audio/synthetic/  — Offline deterministic synthetic speech (espeak-ng) + polyphonic music
  3. test-audio/test_video.webm & test_video_2.webm — Local HTML5 video files for MV3 E2E testing
"""
from __future__ import annotations

import hashlib
import subprocess
import urllib.request
from pathlib import Path

import numpy as np
from scipy.io import wavfile

ROOT = Path(__file__).resolve().parent.parent
DL_DIR = ROOT / "test-audio" / "downloaded"
REAL_DIR = ROOT / "test-audio" / "real"
SYNTH_DIR = ROOT / "test-audio" / "synthetic"
LIC_PATH = ROOT / "licenses" / "TEST-AUDIO-LICENSES.md"

SPEECH_URL = "https://raw.githubusercontent.com/voxserv/audio_quality_testing_samples/master/testaudio/48000/test01_20s.wav"
MUSIC_URL = "https://raw.githubusercontent.com/pdx-cs-sound/wavs/main/collectathon.wav"


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def download(url: str, dest: Path) -> None:
    if not url.startswith("https://"):
        raise ValueError(f"Refusing non-HTTPS URL: {url}")
    dest.parent.mkdir(parents=True, exist_ok=True)
    req = urllib.request.Request(url, headers={"User-Agent": "ClearSpeech-Local/0.1"})
    with urllib.request.urlopen(req, timeout=60) as r, open(dest, "wb") as f:
        f.write(r.read())


def ffmpeg_to_stereo_f32_wav(src: Path, dst: Path, sr: int, max_sec: float, loop_if_short: bool = False) -> np.ndarray:
    dst.parent.mkdir(parents=True, exist_ok=True)
    cmd = ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error"]
    if loop_if_short:
        cmd += ["-stream_loop", "-1"]
    cmd += ["-i", str(src), "-t", str(max_sec), "-ar", str(sr), "-ac", "2", "-c:a", "pcm_f32le", str(dst)]
    subprocess.run(cmd, check=True)
    rate, data = wavfile.read(dst)
    assert rate == sr
    return data.astype(np.float32)


def rms(x: np.ndarray) -> float:
    return float(np.sqrt(np.mean(x * x) + 1e-12))


def normalize_rms(x: np.ndarray, target_dbfs: float = -20.0) -> np.ndarray:
    target = 10.0 ** (target_dbfs / 20.0)
    cur = rms(x)
    return (x * (target / max(cur, 1e-9))).astype(np.float32)


def write_mixes(out_dir: Path, dialogue: np.ndarray, music: np.ndarray, sr: int, prefix: str = "") -> None:
    n = min(len(dialogue), len(music))
    d = normalize_rms(dialogue[:n], -20.0)
    m_base = normalize_rms(music[:n], -20.0)

    wavfile.write(out_dir / f"{prefix}dialogue_only_{sr}.wav", sr, d)
    wavfile.write(out_dir / f"{prefix}music_only_{sr}.wav", sr, m_base)

    for snr_db, tag in [(5.0, "plus5"), (0.0, "0"), (-5.0, "minus5")]:
        # SNR = 20*log10(rms(d)/rms(m_scaled)) => m_scaled = m_base * 10^(-snr_db/20)
        m_scaled = m_base * np.float32(10.0 ** (-snr_db / 20.0))
        mix = d + m_scaled
        peak = float(np.max(np.abs(mix)))
        if peak > 0.95:
            scale = np.float32(0.95 / peak)
            mix = mix * scale
        wavfile.write(out_dir / f"{prefix}mix_snr_{tag}_{sr}.wav", sr, mix.astype(np.float32))


def build_real_suite() -> tuple[str, str]:
    REAL_DIR.mkdir(parents=True, exist_ok=True)
    speech_raw = DL_DIR / "test01_20s.wav"
    music_raw = DL_DIR / "collectathon.wav"
    if not speech_raw.exists():
        print(f"Downloading licensed speech sample: {SPEECH_URL}")
        download(SPEECH_URL, speech_raw)
    if not music_raw.exists():
        print(f"Downloading licensed instrumental music sample: {MUSIC_URL}")
        download(MUSIC_URL, music_raw)

    s_sha = sha256_file(speech_raw)
    m_sha = sha256_file(music_raw)

    # Use 12 seconds for crisp, repeatable evaluation across all models
    for sr in (48000, 44100):
        d = ffmpeg_to_stereo_f32_wav(speech_raw, REAL_DIR / f"_tmp_d_{sr}.wav", sr, 12.0)
        m = ffmpeg_to_stereo_f32_wav(music_raw, REAL_DIR / f"_tmp_m_{sr}.wav", sr, 12.0, loop_if_short=True)
        (REAL_DIR / f"_tmp_d_{sr}.wav").unlink()
        (REAL_DIR / f"_tmp_m_{sr}.wav").unlink()
        write_mixes(REAL_DIR, d, m, sr)
    print(f"  [OK] Real dialogue+music suite built in {REAL_DIR}")
    return s_sha, m_sha


def build_synthetic_suite() -> None:
    SYNTH_DIR.mkdir(parents=True, exist_ok=True)
    raw_tts = DL_DIR / "synth_espeak.wav"
    DL_DIR.mkdir(parents=True, exist_ok=True)
    text = (
        "Welcome to this local video audio test. "
        "We are evaluating whether background music can be reduced while keeping spoken dialogue clear and intelligible. "
        "Numbers one, two, three, four, five, six, seven, eight."
    )
    subprocess.run(["espeak-ng", "-s", "145", "-w", str(raw_tts), text], check=True)

    for sr in (48000, 44100):
        d = ffmpeg_to_stereo_f32_wav(raw_tts, SYNTH_DIR / f"_tmp_d_{sr}.wav", sr, 10.0)
        (SYNTH_DIR / f"_tmp_d_{sr}.wav").unlink()
        n = len(d)
        t = np.arange(n, dtype=np.float32) / sr
        # Stereo polyphonic instrumental background (chord pad + bassline + percussive hi-hat/snare)
        chords_l = (
            0.25 * np.sin(2 * np.pi * 261.63 * t)
            + 0.22 * np.sin(2 * np.pi * 329.63 * t)
            + 0.20 * np.sin(2 * np.pi * 392.00 * t)
            + 0.15 * np.sin(2 * np.pi * 130.81 * t)
        )
        chords_r = (
            0.22 * np.sin(2 * np.pi * 261.63 * t + 0.4)
            + 0.25 * np.sin(2 * np.pi * 329.63 * t + 0.8)
            + 0.20 * np.sin(2 * np.pi * 493.88 * t + 0.2)
            + 0.15 * np.sin(2 * np.pi * 130.81 * t)
        )
        # Rhythmic 120 BPM pulse envelope
        beat = (0.5 + 0.5 * np.sin(2 * np.pi * 2.0 * t)).astype(np.float32)
        rng = np.random.default_rng(123)
        perc_env = np.exp(-((t % 0.5) * 28.0)).astype(np.float32)
        perc = 0.12 * perc_env * rng.standard_normal(n).astype(np.float32)
        m_l = (chords_l * (0.6 + 0.4 * beat) + perc).astype(np.float32)
        m_r = (chords_r * (0.6 + 0.4 * beat) - perc * 0.7).astype(np.float32)
        m = np.stack([m_l, m_r], axis=1)
        write_mixes(SYNTH_DIR, d, m, sr)
    print(f"  [OK] Synthetic dialogue+music suite built in {SYNTH_DIR}")


def build_test_videos() -> None:
    for idx, wav_name in [(1, "mix_snr_0_48000.wav"), (2, "mix_snr_plus5_48000.wav")]:
        suffix = "" if idx == 1 else f"_{idx}"
        out_webm = ROOT / "test-audio" / f"test_video{suffix}.webm"
        wav_in = REAL_DIR / wav_name
        subprocess.run(
            [
                "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
                "-f", "lavfi", "-i", "testsrc=size=640x360:rate=24:duration=12",
                "-i", str(wav_in),
                "-c:v", "libvpx", "-b:v", "400k",
                "-c:a", "libopus", "-b:a", "128k",
                "-shortest", str(out_webm),
            ],
            check=True,
        )
    print("  [OK] Local HTML5 test videos built: test-audio/test_video.webm, test-audio/test_video_2.webm")


def main() -> int:
    s_sha, m_sha = build_real_suite()
    build_synthetic_suite()
    build_test_videos()

    LIC_PATH.write_text(
        f"""# Test Audio Licenses & Provenance

## Real Licensed Spoken Dialogue + Instrumental Music (`test-audio/real/`)
1. **Spoken Human Dialogue:** `test01_20s.wav`
   - **Source:** [voxserv/audio_quality_testing_samples](https://github.com/voxserv/audio_quality_testing_samples/blob/master/testaudio/48000/test01_20s.wav)
   - **SHA-256:** `{s_sha}`
   - **License & Attribution:** Creative Commons recordings from Freesound.org compiled by Sevana (`acclivity`, `blaukreuz`, `Speedenza`, `kennysvoice`, `Scott Simpson`, `Corsica_S` — see upstream `README.md`).
2. **Instrumental Background Music:** `collectathon.wav` (*Collectathon — Opening Theme*)
   - **Source:** [pdx-cs-sound/wavs](https://github.com/pdx-cs-sound/wavs/blob/main/collectathon.wav)
   - **SHA-256:** `{m_sha}`
   - **Artist:** Tovatronica (<https://steviasphere.bandcamp.com/album/collectathon>)
   - **License:** Creative Commons Attribution (**CC BY**) as documented in `pdx-cs-sound/wavs/README.md`.

## Deterministic Synthetic Suite (`test-audio/synthetic/`)
- Generated 100% locally using `espeak-ng` (GPL-3.0 tool output) and Python numpy harmonic/percussive synthesis. Released to public domain / CC0 for automated regression testing.
""",
        encoding="utf-8",
    )
    print(f"Wrote {LIC_PATH}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
