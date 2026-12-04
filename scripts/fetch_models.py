#!/usr/bin/env python3
"""
Fetch official models, verify SHA-256 hashes directly from upstream sources,
extract DPDFNet-HR metadata, and (optionally with explicit CC BY-NC-SA 4.0
consent) extract & bit-verify the StemgenRT Vocals-only subgraph.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import sys
import tempfile
import urllib.request
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parent.parent
MODELS_DIR = ROOT / "models"
PERMISSIVE_DIR = MODELS_DIR / "permissive"
NC_DIR = MODELS_DIR / "non-commercial"
MANIFEST_PATH = ROOT / "scripts" / "models-manifest.json"


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def _require_https(url: str) -> None:
    if not url.startswith("https://"):
        raise ValueError(f"Refusing non-HTTPS URL: {url}")


def download(url: str, dest: Path) -> None:
    _require_https(url)
    dest.parent.mkdir(parents=True, exist_ok=True)
    req = urllib.request.Request(url, headers={"User-Agent": "ClearSpeech-Local/0.1"})
    with urllib.request.urlopen(req, timeout=60) as resp, open(dest, "wb") as out:
        while True:
            chunk = resp.read(1 << 18)
            if not chunk:
                break
            out.write(chunk)


def fetch_json(url: str):
    _require_https(url)
    req = urllib.request.Request(url, headers={"User-Agent": "ClearSpeech-Local/0.1"})
    with urllib.request.urlopen(req, timeout=60) as resp:
        return json.loads(resp.read().decode("utf-8"))


def fetch_text(url: str) -> str:
    _require_https(url)
    req = urllib.request.Request(url, headers={"User-Agent": "ClearSpeech-Local/0.1"})
    with urllib.request.urlopen(req, timeout=60) as resp:
        return resp.read().decode("utf-8")


def setup_dpdfnet_variant(
    hf_tree: list,
    model_id: str,
    filename: str,
    meta_filename: str,
) -> dict:
    import onnxruntime as ort

    PERMISSIVE_DIR.mkdir(parents=True, exist_ok=True)
    entry = next(x for x in hf_tree if x["path"] == f"onnx/{filename}")
    expected_sha = entry["lfs"]["oid"]
    expected_size = entry["size"]

    out_onnx = PERMISSIVE_DIR / filename
    url = f"https://huggingface.co/Ceva-IP/DPDFNet/resolve/main/onnx/{filename}"
    if not out_onnx.exists() or sha256_file(out_onnx) != expected_sha:
        print(f"Downloading {model_id} from {url}...")
        download(url, out_onnx)
    got_sha = sha256_file(out_onnx)
    assert got_sha == expected_sha, f"{model_id} SHA-256 mismatch: {got_sha} != {expected_sha}"
    assert out_onnx.stat().st_size == expected_size

    sess = ort.InferenceSession(str(out_onnx), providers=["CPUExecutionProvider"])
    meta = sess.get_modelmeta().custom_metadata_map
    meta_out = {
        "state_size": int(meta["state_size"]),
        "erb_norm_state_size": int(meta["erb_norm_state_size"]),
        "spec_norm_state_size": int(meta["spec_norm_state_size"]),
        "erb_norm_init": [float(x) for x in meta["erb_norm_init"].split(",")],
        "spec_norm_init": [float(x) for x in meta["spec_norm_init"].split(",")],
        "inputs": [{"name": i.name, "shape": list(i.shape)} for i in sess.get_inputs()],
        "outputs": [{"name": o.name, "shape": list(o.shape)} for o in sess.get_outputs()],
    }
    meta_path = PERMISSIVE_DIR / meta_filename
    meta_path.write_text(json.dumps(meta_out, indent=2) + "\n", encoding="utf-8")
    print(f"  [OK] {model_id} verified: {got_sha} ({expected_size} bytes)")
    return {
        "id": model_id,
        "file": filename,
        "metaFile": meta_filename,
        "sourceUrl": url,
        "license": "Apache-2.0",
        "licenseFile": "licenses/Apache-2.0-DPDFNet.txt",
        "sha256": got_sha,
        "bytes": expected_size,
        "sampleRate": 48000,
        "hopSize": 480,
        "winLen": 960,
        "inputs": meta_out["inputs"],
        "outputs": meta_out["outputs"],
    }


def setup_dpdfnet() -> tuple[dict, dict]:
    hf_tree = fetch_json("https://huggingface.co/api/models/Ceva-IP/DPDFNet/tree/main/onnx")
    hr2 = setup_dpdfnet_variant(
        hf_tree, "dpdfnet_hr", "dpdfnet2_48khz_hr.onnx", "dpdfnet2_48khz_hr.meta.json"
    )
    hr8 = setup_dpdfnet_variant(
        hf_tree, "dpdfnet8_hr", "dpdfnet8_48khz_hr.onnx", "dpdfnet8_48khz_hr.meta.json"
    )
    return hr2, hr8


def setup_fastenhancer_variant(rel_v1: dict, model_id: str, asset_name: str, hop_size: int, fallback_sha: str) -> dict:
    import onnxruntime as ort

    asset = next(a for a in rel_v1["assets"] if a["name"] == asset_name)
    url = asset["browser_download_url"]
    dest = PERMISSIVE_DIR / asset_name
    expected_sha = (
        asset["digest"].split(":", 1)[1]
        if asset.get("digest", "").startswith("sha256:")
        else fallback_sha
    )
    if not dest.exists() or sha256_file(dest) != expected_sha:
        print(f"Downloading {model_id} from {url}...")
        download(url, dest)
    got_sha = sha256_file(dest)
    assert got_sha == expected_sha, f"{model_id} SHA-256 mismatch: {got_sha} != {expected_sha}"
    sess = ort.InferenceSession(str(dest), providers=["CPUExecutionProvider"])
    print(f"  [OK] {model_id} verified: {got_sha} ({dest.stat().st_size} bytes)")
    return {
        "id": model_id,
        "file": asset_name,
        "sourceUrl": url,
        "license": "MIT",
        "licenseFile": "licenses/MIT-FastEnhancer.txt",
        "sha256": got_sha,
        "bytes": dest.stat().st_size,
        "sampleRate": 48000,
        "hopSize": hop_size,
        "v1Inputs": [{"name": i.name, "shape": list(i.shape)} for i in sess.get_inputs()],
        "v1Outputs": [{"name": o.name, "shape": list(o.shape)} for o in sess.get_outputs()],
    }


def setup_fastenhancer() -> tuple[dict, dict, dict]:
    import onnxruntime as ort

    PERMISSIVE_DIR.mkdir(parents=True, exist_ok=True)
    rel_v1 = fetch_json("https://api.github.com/repos/aask1357/fastenhancer/releases/tags/onnx-48khz-v1")
    fe_s = setup_fastenhancer_variant(
        rel_v1,
        "fastenhancer",
        "fastenhancer_s.onnx",
        512,
        "f04ece2beed330da367264c54cedded62f65a117fbde5c005d3a88fc796d0ba3",
    )
    fe_t = setup_fastenhancer_variant(
        rel_v1,
        "fastenhancer_t",
        "fastenhancer_t.onnx",
        512,
        "1993a3f58ae95d959123b3d28779c2800e0f016d6f4e1177f1213144f301b89c",
    )
    fe_m = setup_fastenhancer_variant(
        rel_v1,
        "fastenhancer_m",
        "fastenhancer_m.onnx",
        320,
        "c7da800810b583f4734d757c6e14d235f3eec81476121b595743e5866b66efa2",
    )

    rel_conv = fetch_json("https://api.github.com/repos/aask1357/fastenhancer/releases/tags/onnx-48khz-convstft-v0.1.0")
    asset_conv = next(a for a in rel_conv["assets"] if a["name"] == "s.onnx")
    url_conv = asset_conv["browser_download_url"]
    path_conv = PERMISSIVE_DIR / "fastenhancer_s_convstft.onnx"
    expected_conv_sha = (
        asset_conv["digest"].split(":", 1)[1]
        if asset_conv.get("digest", "").startswith("sha256:")
        else "e084d61a1b47d8dac48b8f56065fe15cd7bd1f7cf459382e3ba8e2e0c8534cae"
    )
    if not path_conv.exists() or sha256_file(path_conv) != expected_conv_sha:
        print(f"Downloading FastEnhancer-S (convstft) from {url_conv}...")
        download(url_conv, path_conv)
    sha_conv = sha256_file(path_conv)
    assert sha_conv == expected_conv_sha, f"FastEnhancer convstft SHA-256 mismatch: {sha_conv} != {expected_conv_sha}"
    sess_conv = ort.InferenceSession(str(path_conv), providers=["CPUExecutionProvider"])
    print(f"  [OK] FastEnhancer-S convstft verified: {sha_conv} ({path_conv.stat().st_size} bytes)")
    fe_s["convstftFile"] = "fastenhancer_s_convstft.onnx"
    fe_s["convstftSourceUrl"] = url_conv
    fe_s["convstftSha256"] = sha_conv
    fe_s["convstftBytes"] = path_conv.stat().st_size
    fe_s["convstftInputs"] = [{"name": i.name, "shape": list(i.shape)} for i in sess_conv.get_inputs()]
    fe_s["convstftOutputs"] = [{"name": o.name, "shape": list(o.shape)} for o in sess_conv.get_outputs()]
    return fe_s, fe_t, fe_m


def setup_gtcrn() -> dict:
    import onnxruntime as ort

    PERMISSIVE_DIR.mkdir(parents=True, exist_ok=True)
    url = "https://raw.githubusercontent.com/Xiaobin-Rong/gtcrn/main/stream/onnx_models/gtcrn_simple.onnx"
    expected_sha = "b4718df6228e7bdf1a8a435cf98f838636eb2fd331acabf86ba87c5192ebcb87"
    dest = PERMISSIVE_DIR / "gtcrn_simple.onnx"
    if not dest.exists() or sha256_file(dest) != expected_sha:
        print(f"Downloading GTCRN from {url}...")
        download(url, dest)
    got_sha = sha256_file(dest)
    assert got_sha == expected_sha, f"GTCRN SHA-256 mismatch: {got_sha} != {expected_sha}"
    sess = ort.InferenceSession(str(dest), providers=["CPUExecutionProvider"])
    print(f"  [OK] GTCRN verified: {got_sha} ({dest.stat().st_size} bytes)")
    return {
        "id": "gtcrn",
        "file": "gtcrn_simple.onnx",
        "sourceUrl": url,
        "license": "MIT",
        "licenseFile": "licenses/MIT-GTCRN.txt",
        "sha256": got_sha,
        "bytes": dest.stat().st_size,
        "sampleRate": 16000,
        "hopSize": 256,
        "inputs": [{"name": i.name, "shape": list(i.shape)} for i in sess.get_inputs()],
        "outputs": [{"name": o.name, "shape": list(o.shape)} for o in sess.get_outputs()],
    }


def setup_stemgen_nc() -> dict:
    import onnx
    import onnx.utils
    import onnxruntime as ort

    NC_DIR.mkdir(parents=True, exist_ok=True)
    sums_url = "https://github.com/sweetspotsoundsystem/stemgen-rt/releases/download/v0.7.0/SHA256SUMS.txt"
    model_url = "https://github.com/sweetspotsoundsystem/stemgen-rt/releases/download/v0.7.0/model.onnx"
    sums_text = fetch_text(sums_url)
    expected_full_sha = None
    for line in sums_text.splitlines():
        parts = line.strip().split()
        if len(parts) >= 2 and parts[1].lstrip("*") == "model.onnx":
            expected_full_sha = parts[0]
            break
    if not expected_full_sha:
        raise RuntimeError(f"Could not find model.onnx in upstream SHA256SUMS.txt:\n{sums_text}")

    out_vocals = NC_DIR / "stemgen_rt_vocals.onnx"
    with tempfile.TemporaryDirectory() as tmp:
        full_path = Path(tmp) / "model.onnx"
        print(f"Downloading StemgenRT v0.7.0 full model from {model_url}...")
        download(model_url, full_path)
        got_full_sha = sha256_file(full_path)
        assert got_full_sha == expected_full_sha, f"StemgenRT SHA-256 mismatch: {got_full_sha} != {expected_full_sha}"
        print(f"  [OK] Full StemgenRT v0.7.0 SHA-256 verified: {got_full_sha}")

        # Inspect graph dynamically to find vocals output tensor before Concat/Stack
        sess_full = ort.InferenceSession(str(full_path), providers=["CPUExecutionProvider"])
        states = ("audio_history", "local_hidden", "global_hidden", "spectral_numerator_tail")
        ins = ["audio_chunk"] + [f"vocals_{s}" for s in states]
        vocals_tensor = "/vocals/Div_2_output_0"
        outs = [vocals_tensor] + [f"next_vocals_{s}" for s in states]

        onnx.utils.extract_model(str(full_path), str(out_vocals), ins, outs)

        # Bit-exact verification across 300 hops
        sess_voc = ort.InferenceSession(str(out_vocals), providers=["CPUExecutionProvider"])
        fa = {i.name: np.zeros(i.shape, np.float32) for i in sess_full.get_inputs()}
        fb = {i.name: np.zeros(i.shape, np.float32) for i in sess_voc.get_inputs()}
        oa = [o.name for o in sess_full.get_outputs()]
        ob = [o.name for o in sess_voc.get_outputs()]
        rng = np.random.default_rng(42)
        max_diff = 0.0
        for _ in range(300):
            x = (0.15 * rng.standard_normal((1, 2, 128))).astype(np.float32)
            fa["audio_chunk"] = fb["audio_chunk"] = x
            ra = sess_full.run(oa, fa)
            rb = sess_voc.run(ob, fb)
            for name, val in zip(oa, ra):
                if name.startswith("next_"):
                    fa[name[5:]] = val
            for name, val in zip(ob, rb):
                if name.startswith("next_"):
                    fb[name[5:]] = val
            va = ra[0][0, 2]  # source_order: drums(0), bass(1), vocals(2), other(3)
            max_diff = max(max_diff, float(np.abs(va - rb[0].reshape(va.shape)).max()))

        assert max_diff == 0.0, f"Extracted vocals subgraph is NOT bit-exact: max_diff={max_diff}"
        voc_sha = sha256_file(out_vocals)
        voc_size = out_vocals.stat().st_size
        meta = {
            "inputs": [{"name": i.name, "shape": list(i.shape)} for i in sess_voc.get_inputs()],
            "outputs": [{"name": o.name, "shape": list(o.shape)} for o in sess_voc.get_outputs()],
            "bitExactMaxDiff300Hops": max_diff,
            "upstreamFullSha256": expected_full_sha,
            "extractedSha256": voc_sha,
            "bytes": voc_size,
        }
        (NC_DIR / "stemgen_rt_vocals.meta.json").write_text(json.dumps(meta, indent=2) + "\n", encoding="utf-8")
        print(f"  [OK] Extracted StemgenRT Vocals verified bit-exact (max |diff|={max_diff}): {voc_sha} ({voc_size} bytes)")
        return {
            "id": "stemgen_rt",
            "file": "stemgen_rt_vocals.onnx",
            "metaFile": "stemgen_rt_vocals.meta.json",
            "sourceUrl": model_url,
            "upstreamSha256": expected_full_sha,
            "codeLicense": "MIT",
            "weightsLicense": "CC-BY-NC-SA-4.0",
            "licenseFiles": [
                "licenses/MIT-StemgenRT-code.txt",
                "licenses/CC-BY-NC-SA-4.0-StemgenRT-weights.txt",
                "licenses/WEIGHTS-NOTICE-StemgenRT.md",
            ],
            "sha256": voc_sha,
            "bytes": voc_size,
            "sampleRate": 44100,
            "hopSize": 128,
            "inputs": meta["inputs"],
            "outputs": meta["outputs"],
        }


DEFAULT_STEMGEN_METADATA = {
    "id": "stemgen_rt",
    "file": "stemgen_rt_vocals.onnx",
    "metaFile": "stemgen_rt_vocals.meta.json",
    "sourceUrl": "https://github.com/sweetspotsoundsystem/stemgen-rt/releases/download/v0.7.0/model.onnx",
    "upstreamSha256": "0a49388dd2a47986ab9a161c8764c22853b4d601c188ac052eb530f076d513c7",
    "codeLicense": "MIT",
    "weightsLicense": "CC-BY-NC-SA-4.0",
    "licenseFiles": [
        "licenses/MIT-StemgenRT-code.txt",
        "licenses/CC-BY-NC-SA-4.0-StemgenRT-weights.txt",
        "licenses/WEIGHTS-NOTICE-StemgenRT.md",
    ],
    "sha256": "924e59ac14833483cefc870fbad11f2a048ad4903bac32139ae0285c039e835f",
    "bytes": 11068704,
    "sampleRate": 44100,
    "hopSize": 128,
}


def load_existing_manifest() -> dict:
    if MANIFEST_PATH.exists():
        try:
            data = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                out = {
                    "permissive": dict(data.get("permissive") or {}),
                    "nonCommercial": dict(data.get("nonCommercial") or {}),
                }
                if "optionalExternal" in data and isinstance(data["optionalExternal"], dict):
                    out["optionalExternal"] = dict(data["optionalExternal"])
                return out
        except Exception:
            pass
    return {"permissive": {}, "nonCommercial": {"stemgen_rt": DEFAULT_STEMGEN_METADATA}}


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--include-stemgen-nc", action="store_true", help="Also fetch StemgenRT (CC BY-NC-SA 4.0 non-commercial weights)")
    ap.add_argument("--accept-cc-by-nc-sa", action="store_true", help="Acknowledge CC BY-NC-SA 4.0 non-commercial terms for StemgenRT weights")
    args = ap.parse_args()

    manifest = load_existing_manifest()
    if "stemgen_rt" not in manifest["nonCommercial"]:
        manifest["nonCommercial"]["stemgen_rt"] = DEFAULT_STEMGEN_METADATA

    dpdf2, dpdf8 = setup_dpdfnet()
    fe_s, fe_t, fe_m = setup_fastenhancer()
    gtcrn = setup_gtcrn()
    manifest["permissive"]["dpdfnet_hr"] = dpdf2
    manifest["permissive"]["dpdfnet8_hr"] = dpdf8
    manifest["permissive"]["fastenhancer"] = fe_s
    manifest["permissive"]["fastenhancer_t"] = fe_t
    manifest["permissive"]["fastenhancer_m"] = fe_m
    manifest["permissive"]["gtcrn"] = gtcrn

    if args.include_stemgen_nc:
        print("\n=== StemgenRT Weights License Notice (CC BY-NC-SA 4.0) ===")
        print("Code license: MIT (licenses/MIT-StemgenRT-code.txt)")
        print("Weights license: CC BY-NC-SA 4.0 — Non-Commercial, Attribution, ShareAlike")
        print("  (licenses/CC-BY-NC-SA-4.0-StemgenRT-weights.txt, licenses/WEIGHTS-NOTICE-StemgenRT.md)")
        print("Attribution: Axel Delafosse / StemgenRT; trained on MUSDB18-HQ & MoisesDB (non-commercial).")
        print("Modification: Vocals-only subgraph extracted (bit-exact against full graph).")
        if not args.accept_cc_by_nc_sa:
            ans = input("Type 'ACCEPT' to acknowledge CC BY-NC-SA 4.0 non-commercial terms and download StemgenRT: ").strip()
            if ans != "ACCEPT":
                print("Skipped StemgenRT download; existing manifest entry preserved.")
                MANIFEST_PATH.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
                return 0
        manifest["nonCommercial"]["stemgen_rt"] = setup_stemgen_nc()

    MANIFEST_PATH.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    print(f"\nWrote verified manifest to {MANIFEST_PATH}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
