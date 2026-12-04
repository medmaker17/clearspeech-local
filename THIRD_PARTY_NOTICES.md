# Third-Party Notices & License Separation

ClearSpeech Local separates its **MIT-licensed extension source code** from third-party runtime libraries and neural model weights. Each component is governed by its own license:

| Component | Role | Source | Code License | Weights / Binary License | Included in `dist/` (Permissive)? |
|---|---|---|---|---|---|
| **ClearSpeech Local** | Browser extension & DSP pipeline | This repository | `MIT` (`LICENSE`) | N/A | Yes |
| **ONNX Runtime Web** | Local WASM / WebGPU inference runtime | `microsoft/onnxruntime` (`onnxruntime-web`) | `MIT` (`licenses/MIT-onnxruntime-web.txt`) | `MIT` | Yes |
| **DPDFNet-HR (`dpdfnet2_48khz_hr.onnx`)** | Speech enhancement comparison track (48 kHz) | [Ceva-IP/DPDFNet](https://huggingface.co/Ceva-IP/DPDFNet) | `Apache-2.0` (`licenses/Apache-2.0-DPDFNet.txt`) | `Apache-2.0` | Yes (when fetched) |
| **FastEnhancer (`fastenhancer_s.onnx` / `convstft`)** | Lite speech enhancement comparison track (48 kHz) | [aask1357/fastenhancer](https://github.com/aask1357/fastenhancer) | `MIT` (`licenses/MIT-FastEnhancer.txt`) | `MIT` | Yes (when fetched) |
| **StemgenRT (`stemgen_rt_vocals.onnx`)** | Primary stereo vocal/music separator (44.1 kHz) | [sweetspotsoundsystem/stemgen-rt](https://github.com/sweetspotsoundsystem/stemgen-rt) | `MIT` (`licenses/MIT-StemgenRT-code.txt`) | **`CC BY-NC-SA 4.0` Non-Commercial** (`licenses/CC-BY-NC-SA-4.0-StemgenRT-weights.txt`) | **NO** (User must import locally into IndexedDB or use `build:local-nc` after accepting NC terms) |

For test audio licenses and attributions, see `licenses/TEST-AUDIO-LICENSES.md`.
