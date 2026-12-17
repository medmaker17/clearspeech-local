# Third-Party Notices & License Separation

ClearSpeech Local separates its **MIT-licensed source code** from third-party runtime libraries and neural model weights. Each component is governed by its own license:

| Component | Role | Source | Code License | Weights / Binary License | Included in `dist/` (Permissive)? |
|---|---|---|---|---|---|
| **ClearSpeech Local** | Browser extension, native desktop apps, & Android APK | This repository | `MIT` (`LICENSE`) | N/A | Yes |
| **ONNX Runtime Web** | Local WASM / WebGPU inference runtime | `microsoft/onnxruntime` (`onnxruntime-web`) | `MIT` (`licenses/MIT-onnxruntime-web.txt`) | `MIT` | Yes |
| **ONNX Runtime (`1.22.0` Native / Android)** | Local inference runtime bundled in `.AppImage`, `.exe`, and `.apk` | [microsoft/onnxruntime](https://github.com/microsoft/onnxruntime) | `MIT` (`licenses/MIT-onnxruntime.txt`) | `MIT` + `ORT-ThirdPartyNotices.txt` | Yes (bundled in native binaries & APK) |
| **AppImage `type2-runtime` (`20251108`)** | Embedded Linux AppImage runtime | [AppImage/type2-runtime](https://github.com/AppImage/type2-runtime) | `MIT` (`licenses/MIT-AppImage-type2-runtime.txt`) | `MIT` | Yes (embedded in `.AppImage`) |
| **DPDFNet-2 HR (`dpdfnet2_48khz_hr.onnx`)** | Primary speech enhancement engine (48 kHz, browser & native Linux) | [Ceva-IP/DPDFNet](https://huggingface.co/Ceva-IP/DPDFNet) | `Apache-2.0` (`licenses/Apache-2.0-DPDFNet.txt`) | `Apache-2.0` | Yes (bundled ready) |
| **DPDFNet-8 HR (`dpdfnet8_48khz_hr.onnx`)** | High-capacity speech enhancement (48 kHz) | [Ceva-IP/DPDFNet](https://huggingface.co/Ceva-IP/DPDFNet) | `Apache-2.0` (`licenses/Apache-2.0-DPDFNet.txt`) | `Apache-2.0` | Yes (bundled ready) |
| **Rust Native Crates (`serde_json`, `getrandom`, `hex`, `libc`, `signal-hook-registry`, `cc`, `iced`, `image`, `rfd`, `sha2`)** | Rust native desktop GUI (`tiny-skia`), file dialogs, SHA-256, & ORT FFI bindings | [crates.io](https://crates.io) | `MIT` / `Apache-2.0` | N/A (statically compiled) | Yes (compiled into Linux & Windows native binaries) |
| **Readex Pro Font (`ReadexPro-Regular.ttf`, `ReadexPro-SemiBold.ttf`)** | Embedded Arabic & Latin UI font in native desktop app | [Google Fonts / Readex Pro](https://github.com/ThomasJockin/readexpro) | `OFL-1.1` (`licenses/OFL-1.1-ReadexPro.txt`) | `OFL-1.1` | Yes (embedded in native binaries) |
| **FastEnhancer-S (`fastenhancer_s.onnx` / `convstft`)** | Lite speech enhancement (48 kHz) | [aask1357/fastenhancer](https://github.com/aask1357/fastenhancer) | `MIT` (`licenses/MIT-FastEnhancer.txt`) | `MIT` | Yes (bundled ready) |
| **FastEnhancer-T / M (`fastenhancer_t.onnx`, `fastenhancer_m.onnx`)** | Ultra-lite / medium speech enhancement (48 kHz) | [aask1357/fastenhancer](https://github.com/aask1357/fastenhancer/releases/tag/onnx-48khz-v1) | `MIT` (`licenses/MIT-FastEnhancer.txt`) | `MIT` | Yes (bundled ready) |
| **GTCRN (`gtcrn_simple.onnx`)** | Causal streaming STFT speech enhancement (16 kHz) | [Xiaobin-Rong/gtcrn](https://github.com/Xiaobin-Rong/gtcrn) | `MIT` (`licenses/MIT-GTCRN.txt`) | `MIT` | Yes (bundled ready) |
| **StemgenRT (`stemgen_rt_vocals.onnx`)** | Optional stereo vocal/music separator (44.1 kHz) | [sweetspotsoundsystem/stemgen-rt](https://github.com/sweetspotsoundsystem/stemgen-rt) | `MIT` (`licenses/MIT-StemgenRT-code.txt`) | **`CC BY-NC-SA 4.0` Non-Commercial** (`licenses/CC-BY-NC-SA-4.0-StemgenRT-weights.txt`) | **NO** (User must import locally into IndexedDB or use `build:local-nc` / `clearspeech-local-all-models-nc` after accepting NC terms) |

For test audio licenses and attributions, see `licenses/TEST-AUDIO-LICENSES.md`.
