#!/usr/bin/env node
/**
 * Build system-wide native desktop apps:
 *   - release/ClearSpeech-Local-<version>-x86_64.AppImage (Rust Linux PipeWire/PulseAudio + ORT 1.22.0 + pinned runtime)
 *   - release/ClearSpeech-Local-<version>-windows-x64.exe (Go Stage-1 Windows WASAPI Loopback fallback)
 *
 * Usage:
 *   node scripts/build-native-apps.mjs [--target=linux|windows|all]
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const version = pkg.version;

const targetArg = process.argv.find((a) => a.startsWith('--target='));
const target = targetArg ? targetArg.slice('--target='.length) : 'all';
if (!['linux', 'windows', 'all'].includes(target)) {
  throw new Error(`Invalid --target=${target} (expected linux, windows, or all)`);
}
const buildLinux = target === 'linux' || target === 'all';
const buildWindows = target === 'windows' || target === 'all';

const toolsManifest = JSON.parse(
  fs.readFileSync(path.join(ROOT, 'scripts/native-tools-manifest.json'), 'utf8')
);

function verifySha256(filePath, expectedSha256) {
  const got = crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
  if (got !== expectedSha256) {
    throw new Error(`SHA-256 mismatch for ${filePath}: got ${got}, expected ${expectedSha256}`);
  }
}

function assertNoForbiddenFiles(dirPath) {
  const forbiddenRe = /stemgen|non-commercial|cc-by-nc/i;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, entry.name);
    if (forbiddenRe.test(entry.name)) {
      throw new Error(`Forbidden non-commercial/stemgen file staged in AppDir: ${full}`);
    }
    if (entry.isDirectory()) {
      assertNoForbiddenFiles(full);
    }
  }
}

const cacheDir = path.join(ROOT, '.native-cache');
const ortVer = toolsManifest.onnxruntime_nuget.version;
const ortInc = path.join(cacheDir, `ort-${ortVer}/include`);
const linuxSo = path.join(cacheDir, `ort-${ortVer}/linux-x64/libonnxruntime.so`);
const winDll = path.join(cacheDir, `ort-${ortVer}/win-x64/onnxruntime.dll`);
const ortThirdParty = path.join(cacheDir, `ort-${ortVer}/notices/ThirdPartyNotices.txt`);
const appimagetool = path.join(cacheDir, toolsManifest.appimagetool.filename);
const runtimeFile = path.join(cacheDir, toolsManifest.appimage_type2_runtime.filename);

const required = [ortInc, ortThirdParty];
if (buildLinux) {
  required.push(linuxSo, appimagetool, runtimeFile);
}
if (buildWindows) {
  required.push(winDll);
}
for (const req of required) {
  if (!fs.existsSync(req)) {
    throw new Error(`Missing native dependency: ${req}. Run: python3 scripts/fetch_native_deps.py`);
  }
}

if (buildLinux) {
  verifySha256(appimagetool, toolsManifest.appimagetool.sha256);
  verifySha256(runtimeFile, toolsManifest.appimage_type2_runtime.sha256);
}

const nativeDir = path.join(ROOT, 'native-app');
const modelsSrc = path.join(ROOT, 'models/permissive');
const releaseDir = path.join(ROOT, 'release');
fs.mkdirSync(releaseDir, { recursive: true });

const licenseFilesCommon = [
  { src: path.join(ROOT, 'licenses/MIT-FastEnhancer.txt'), name: 'MIT-FastEnhancer.txt' },
  { src: path.join(ROOT, 'licenses/MIT-GTCRN.txt'), name: 'MIT-GTCRN.txt' },
  { src: path.join(ROOT, 'licenses/MIT-onnxruntime.txt'), name: 'MIT-onnxruntime.txt' },
  { src: path.join(ROOT, 'licenses/MIT-AppImage-type2-runtime.txt'), name: 'MIT-AppImage-type2-runtime.txt' },
  { src: ortThirdParty, name: 'ORT-ThirdPartyNotices.txt' },
];
const licenseFilesLinux = [
  { src: path.join(ROOT, 'licenses/Apache-2.0-DPDFNet.txt'), name: 'Apache-2.0-DPDFNet.txt' },
  ...licenseFilesCommon,
];

for (const lf of buildLinux ? licenseFilesLinux : licenseFilesCommon) {
  if (!fs.existsSync(lf.src)) {
    throw new Error(`Missing required license notice: ${lf.src}`);
  }
}

const builtArtifacts = [];

// 1. Optional Go Stage-1 Windows x64 .exe fallback
if (buildWindows) {
  const embedDir = path.join(nativeDir, 'embedded');
  const embedLicDir = path.join(embedDir, 'licenses');
  fs.rmSync(embedDir, { recursive: true, force: true });
  fs.mkdirSync(embedLicDir, { recursive: true });

  fs.copyFileSync(winDll, path.join(embedDir, 'onnxruntime.dll'));
  for (const m of ['fastenhancer_s.onnx', 'fastenhancer_t.onnx', 'gtcrn_simple.onnx']) {
    fs.copyFileSync(path.join(modelsSrc, m), path.join(embedDir, m));
  }
  fs.copyFileSync(path.join(ROOT, 'LICENSE'), path.join(embedDir, 'LICENSE'));
  fs.copyFileSync(path.join(ROOT, 'THIRD_PARTY_NOTICES.md'), path.join(embedDir, 'THIRD_PARTY_NOTICES.md'));
  for (const lf of licenseFilesCommon) {
    fs.copyFileSync(lf.src, path.join(embedLicDir, lf.name));
  }

  const exeName = `ClearSpeech-Local-${version}-windows-x64.exe`;
  const exeOut = path.join(releaseDir, exeName);
  execFileSync('go', ['build', '-ldflags=-s -w', '-o', exeOut, '.'], {
    cwd: nativeDir,
    stdio: 'inherit',
    env: { ...process.env, GOOS: 'windows', GOARCH: 'amd64', CGO_ENABLED: '0' },
  });
  console.log(`[WINDOWS EXE OK] ${exeOut} (${(fs.statSync(exeOut).size / 1048576).toFixed(2)} MB)`);
  fs.rmSync(embedDir, { recursive: true, force: true });
  builtArtifacts.push(exeName);
}

// 2. Rust Linux x86_64 AppDir -> AppImage using pinned type2-runtime
if (buildLinux) {
  const rustManifest = path.join(ROOT, 'rust/Cargo.toml');
  execFileSync(
    'cargo',
    ['build', '--offline', '--release', '--manifest-path', rustManifest, '-p', 'clearspeech-native'],
    {
      cwd: ROOT,
      stdio: 'inherit',
      env: {
        ...process.env,
        ORT_INCLUDE_DIR: ortInc,
      },
    }
  );

  const rustBin = path.join(ROOT, 'rust/target/release/clearspeech-native');
  const appDir = path.join(ROOT, 'rust/target/ClearSpeech.AppDir');
  fs.rmSync(appDir, { recursive: true, force: true });
  fs.mkdirSync(path.join(appDir, 'usr/bin'), { recursive: true });
  fs.mkdirSync(path.join(appDir, 'usr/lib'), { recursive: true });
  fs.mkdirSync(path.join(appDir, 'usr/share/clearspeech/models'), { recursive: true });
  fs.mkdirSync(path.join(appDir, 'usr/share/doc/clearspeech/licenses'), { recursive: true });

  const linuxBin = path.join(appDir, 'usr/bin/clearspeech-desktop');
  fs.copyFileSync(rustBin, linuxBin);
  fs.chmodSync(linuxBin, 0o755);

  fs.copyFileSync(linuxSo, path.join(appDir, 'usr/lib/libonnxruntime.so'));
  for (const m of [
    'dpdfnet2_48khz_hr.onnx',
    'dpdfnet2_48khz_hr.meta.json',
    'fastenhancer_s.onnx',
    'fastenhancer_t.onnx',
    'gtcrn_simple.onnx',
  ]) {
    fs.copyFileSync(path.join(modelsSrc, m), path.join(appDir, 'usr/share/clearspeech/models', m));
  }
  fs.copyFileSync(path.join(ROOT, 'LICENSE'), path.join(appDir, 'usr/share/doc/clearspeech/LICENSE'));
  fs.copyFileSync(
    path.join(ROOT, 'THIRD_PARTY_NOTICES.md'),
    path.join(appDir, 'usr/share/doc/clearspeech/THIRD_PARTY_NOTICES.md')
  );
  for (const lf of licenseFilesLinux) {
    fs.copyFileSync(lf.src, path.join(appDir, 'usr/share/doc/clearspeech/licenses', lf.name));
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

  // Hard-fail if any non-commercial / stemgen artifact leaked into AppDir
  assertNoForbiddenFiles(appDir);

  const appImageName = `ClearSpeech-Local-${version}-x86_64.AppImage`;
  const appImageOut = path.join(releaseDir, appImageName);
  fs.rmSync(appImageOut, { force: true });

  execFileSync(
    appimagetool,
    ['--appimage-extract-and-run', '--runtime-file', runtimeFile, appDir, appImageOut],
    {
      cwd: ROOT,
      stdio: 'inherit',
      env: { ...process.env, ARCH: 'x86_64' },
    }
  );
  console.log(`[LINUX APPIMAGE OK] ${appImageOut} (${(fs.statSync(appImageOut).size / 1048576).toFixed(2)} MB)`);
  builtArtifacts.push(appImageName);
}

for (const f of builtArtifacts) {
  const h = crypto.createHash('sha256').update(fs.readFileSync(path.join(releaseDir, f))).digest('hex');
  console.log(`  sha256(${f}) = ${h}`);
}
