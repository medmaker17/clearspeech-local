#!/usr/bin/env node
/**
 * Build system-wide native desktop apps:
 *   - release/ClearSpeech-Local-<version>-x86_64.AppImage (Rust Linux PipeWire/PulseAudio + ORT 1.22.0 + pinned runtime)
 *   - release/ClearSpeech-Local-<version>-windows-x64.exe (Rust Windows WASAPI Loopback + ORT 1.22.0 + single-file embedded permissive bundle)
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
  { src: path.join(ROOT, 'licenses/OFL-1.1-ReadexPro.txt'), name: 'OFL-1.1-ReadexPro.txt' },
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

// 1. Rust Windows x64 single-file .exe (WASAPI Loopback + ORT 1.22.0 + embedded permissive models)
if (buildWindows) {
  const rustWinRoot = path.join(cacheDir, 'rust-win-1.100.1');
  const rustcWin = path.join(rustWinRoot, 'bin/rustc');
  const rustWinLib = path.join(rustWinRoot, 'lib');
  if (!fs.existsSync(rustcWin)) {
    throw new Error(
      `Missing Rust Windows cross-toolchain at ${rustcWin}. Run: python3 scripts/fetch_native_deps.py --with-rust-windows`
    );
  }

  const winBundleDir = path.join(ROOT, 'rust/crates/clearspeech-native/win-bundle');
  const winModelsDir = path.join(winBundleDir, 'models');
  const winLicDir = path.join(winBundleDir, 'licenses');
  const exeName = `ClearSpeech-Local-${version}-windows-x64.exe`;
  const exeOut = path.join(releaseDir, exeName);

  try {
    fs.rmSync(winBundleDir, { recursive: true, force: true });
    fs.mkdirSync(winModelsDir, { recursive: true });
    fs.mkdirSync(winLicDir, { recursive: true });

    fs.copyFileSync(winDll, path.join(winBundleDir, 'onnxruntime.dll'));
    for (const m of [
      'dpdfnet2_48khz_hr.onnx',
      'dpdfnet2_48khz_hr.meta.json',
      'fastenhancer_s.onnx',
      'fastenhancer_t.onnx',
      'gtcrn_simple.onnx',
    ]) {
      fs.copyFileSync(path.join(modelsSrc, m), path.join(winModelsDir, m));
    }
    fs.copyFileSync(path.join(ROOT, 'LICENSE'), path.join(winBundleDir, 'LICENSE'));
    fs.copyFileSync(path.join(ROOT, 'THIRD_PARTY_NOTICES.md'), path.join(winBundleDir, 'THIRD_PARTY_NOTICES.md'));
    for (const lf of licenseFilesLinux.filter((f) => f.name !== 'MIT-AppImage-type2-runtime.txt')) {
      fs.copyFileSync(lf.src, path.join(winLicDir, lf.name));
    }

    assertNoForbiddenFiles(winBundleDir);

    const rustManifest = path.join(ROOT, 'rust/Cargo.toml');
    const prevLd = process.env.LD_LIBRARY_PATH ? `:${process.env.LD_LIBRARY_PATH}` : '';
    const extraFlags =
      '-C link-arg=-static-libgcc -C link-arg=-Wl,-Bstatic -C link-arg=-lwinpthread -C link-arg=-Wl,-Bdynamic';
    const prevWinFlags = process.env.CARGO_TARGET_X86_64_PC_WINDOWS_GNU_RUSTFLAGS;
    const winRustFlags = prevWinFlags ? `${prevWinFlags} ${extraFlags}` : extraFlags;

    execFileSync(
      'cargo',
      [
        'build',
        '--offline',
        '--release',
        '--manifest-path',
        rustManifest,
        '-p',
        'clearspeech-native',
        '--target',
        'x86_64-pc-windows-gnu',
        '--features',
        'embed-windows-bundle',
      ],
      {
        cwd: ROOT,
        stdio: 'inherit',
        env: {
          ...process.env,
          RUSTC: rustcWin,
          LD_LIBRARY_PATH: `${rustWinLib}${prevLd}`,
          ORT_INCLUDE_DIR: ortInc,
          CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER: 'x86_64-w64-mingw32-gcc',
          CARGO_TARGET_X86_64_PC_WINDOWS_GNU_RUSTFLAGS: winRustFlags,
          CC_x86_64_pc_windows_gnu: 'x86_64-w64-mingw32-gcc',
          AR_x86_64_pc_windows_gnu: 'x86_64-w64-mingw32-ar',
        },
      }
    );

    const builtExe = path.join(ROOT, 'rust/target/x86_64-pc-windows-gnu/release/clearspeech-native.exe');
    fs.rmSync(exeOut, { force: true });
    fs.copyFileSync(builtExe, exeOut);
    try {
      execFileSync('x86_64-w64-mingw32-strip', ['--strip-unneeded', exeOut], { stdio: 'inherit' });
    } catch {
      // strip is optional
    }

    const objdumpOut = execFileSync('x86_64-w64-mingw32-objdump', ['-p', exeOut], {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    });
    const dllImports = objdumpOut
      .split(/\r?\n/)
      .filter((line) => /DLL Name:/i.test(line))
      .map((line) => line.trim());
    for (const line of dllImports) {
      if (/libgcc|libwinpthread|libstdc\+\+/i.test(line)) {
        throw new Error(`Windows .exe has forbidden MinGW runtime DLL dependency: ${line}`);
      }
    }
    console.log(`[WINDOWS EXE OK] ${exeOut} (${(fs.statSync(exeOut).size / 1048576).toFixed(2)} MB)`);
    builtArtifacts.push(exeName);
  } finally {
    fs.rmSync(winBundleDir, { recursive: true, force: true });
  }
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
