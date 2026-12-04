# Security Policy — ClearSpeech Local

## Threat Model & Privacy Guarantees
- **100% Local Processing:** All audio capture, DSP, and neural inference (`onnxruntime-web`) run locally on the user's device. There is no backend server, no cloud API, no runtime CDN, and no telemetry.
- **Strict Content Security Policy (MV3):**
  `"extension_pages": "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'"` — inline scripts and remote code execution are prohibited.
- **Minimal Permissions:**
  - `tabCapture` & `offscreen`: capture active tab audio on explicit user gesture and route processed audio back to speakers.
  - `activeTab` & `tabs`: read origin and title of the **currently captured tab** in RAM only, to keep same-origin navigation active and auto-stop upon cross-origin navigation. Browsing history is never stored or transmitted.
  - `storage`: persist UI language, selected engine, mix level, and non-commercial weight consent locally.
- **Message & Weight Integrity:**
  - Internal `chrome.runtime.onMessage` handlers verify `sender.id === chrome.runtime.id` and validate all payload parameters.
  - Locally imported `stemgen_rt_vocals.onnx` files are size-bounded (`<= 32 MiB`) and verified against the pinned `SHA-256` digest before being saved to IndexedDB.
  - `npm run fetch-models` enforces `HTTPS` downloads with pinned `SHA-256` verification.

## Reporting a Vulnerability
If you discover a security issue in ClearSpeech Local, please open a private security advisory on GitHub (`medmaker17/clearspeech-local`) or report it with reproduction steps without including sensitive personal data.
