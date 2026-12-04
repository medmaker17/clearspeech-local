#!/usr/bin/env node
/**
 * Build experimental system-wide native desktop apps:
 *   - release/ClearSpeech-Local-<version>-x86_64.AppImage (Linux PipeWire/PulseAudio + ORT 1.22.0)
 *   - release/ClearSpeech-Local-<version>-windows-x64.exe (Windows WASAPI Loopback + embedded ORT 1.22.0)
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const version = '0.2.1';

const cacheDir = path.join(ROOT, '.native-cache');
const ortInc = path.join(cacheDir, 'ort-1.22.0/include');
const linuxSo = path.join(cacheDir, 'ort-1.22.0/linux-x64/libonnxruntime.so');
const winDll = path.join(cacheDir, 'ort-1.22.0/win-x64/onnxruntime.dll');
const appimagetool = path.join(cacheDir, 'appimagetool-x86_64.AppImage');

for (const req of [ortInc, linuxSo, winDll, appimagetool]) {
  if (!fs.existsSync(req)) {
    throw new Error(`Missing native dependency: ${req}. Run: python3 scripts/fetch_native_deps.py`);
  }
}

const nativeDir = path.join(ROOT, 'native-app');
const modelsSrc = path.join(ROOT, 'models/permissive');
const releaseDir = path.join(ROOT, 'release');
fs.mkdirSync(releaseDir, { recursive: true });

// 1. Stage embedded files for Windows single-file .exe
const embedDir = path.join(nativeDir, 'embedded');
fs.mkdirSync(embedDir, { recursive: true });
fs.copyFileSync(winDll, path.join(embedDir, 'onnxruntime.dll'));
for (const m of ['fastenhancer_s.onnx', 'fastenhancer_t.onnx', 'gtcrn_simple.onnx']) {
  fs.copyFileSync(path.join(modelsSrc, m), path.join(embedDir, m));
}

// 2. Build Windows x64 .exe (pure Go CGO_ENABLED=0)
const exeName = `ClearSpeech-Local-${version}-windows-x64.exe`;
const exeOut = path.join(releaseDir, exeName);
execFileSync('go', ['build', '-ldflags=-s -w', '-o', exeOut, '.'], {
  cwd: nativeDir,
  stdio: 'inherit',
  env: { ...process.env, GOOS: 'windows', GOARCH: 'amd64', CGO_ENABLED: '0' },
});
console.log(`[WINDOWS EXE OK] ${exeOut} (${(fs.statSync(exeOut).size / 1048576).toFixed(2)} MB)`);

// Clean up temporary embedded dir? Keep ignored in .gitignore or clean? Keep it clean!
fs.rmSync(embedDir, { recursive: true, force: true });

// 3. Build Linux x86_64 AppDir -> AppImage
const appDir = path.join(nativeDir, 'bin/ClearSpeech.AppDir');
fs.rmSync(appDir, { recursive: true, force: true });
fs.mkdirSync(path.join(appDir, 'usr/bin'), { recursive: true });
fs.mkdirSync(path.join(appDir, 'usr/lib'), { recursive: true });
fs.mkdirSync(path.join(appDir, 'usr/share/clearspeech/models'), { recursive: true });

const linuxBin = path.join(appDir, 'usr/bin/clearspeech-desktop');
execFileSync('go', ['build', '-ldflags=-s -w', '-o', linuxBin, '.'], {
  cwd: nativeDir,
  stdio: 'inherit',
  env: {
    ...process.env,
    GOOS: 'linux',
    GOARCH: 'amd64',
    CGO_ENABLED: '1',
    CGO_CFLAGS: `-I${ortInc}`,
  },
});

fs.copyFileSync(linuxSo, path.join(appDir, 'usr/lib/libonnxruntime.so'));
for (const m of ['fastenhancer_s.onnx', 'fastenhancer_t.onnx', 'gtcrn_simple.onnx']) {
  fs.copyFileSync(path.join(modelsSrc, m), path.join(appDir, 'usr/share/clearspeech/models', m));
}
fs.copyFileSync(path.join(ROOT, 'public/icons/icon128.png'), path.join(appDir, 'clearspeech.png'));

fs.writeFileSync(
  path.join(appDir, 'clearspeech.desktop'),
  `[Desktop Entry]
Type=Application
Name=ClearSpeech Local
Comment=Local background music remover for system audio
Exec=clearspeech-desktop
Icon=clearspeech
Categories=AudioVideo;Audio;
Terminal=false
`,
  'utf8'
);

const appRun = path.join(appDir, 'AppRun');
fs.writeFileSync(
  appRun,
  `#!/bin/sh
HERE="$(dirname "$(readlink -f "$0")")"
export LD_LIBRARY_PATH="$HERE/usr/lib:\${LD_LIBRARY_PATH:-}"
exec "$HERE/usr/bin/clearspeech-desktop" "$@"
`,
  { mode: 0o755 }
);

const appImageName = `ClearSpeech-Local-${version}-x86_64.AppImage`;
const appImageOut = path.join(releaseDir, appImageName);
fs.rmSync(appImageOut, { force: true });

execFileSync(appimagetool, ['--appimage-extract-and-run', appDir, appImageOut], {
  cwd: ROOT,
  stdio: 'inherit',
  env: { ...process.env, ARCH: 'x86_64' },
});
console.log(`[LINUX APPIMAGE OK] ${appImageOut} (${(fs.statSync(appImageOut).size / 1048576).toFixed(2)} MB)`);

for (const f of [appImageName, exeName]) {
  const h = crypto.createHash('sha256').update(fs.readFileSync(path.join(releaseDir, f))).digest('hex');
  console.log(`  sha256(${f}) = ${h}`);
}
