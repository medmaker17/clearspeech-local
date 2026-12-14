#!/usr/bin/env node
/**
 * Build & optionally package the Desktop Firefox MV3 edition (`dist-firefox/`).
 * Uses Gecko MV3 background event-page Worker + DOM AudioWorklet capture with
 * all 6 permissive models bundled ready.
 */
import * as esbuild from 'esbuild';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const doPackage = process.argv.includes('--package');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const version = pkg.version;

const manifestPath = path.join(ROOT, 'scripts/models-manifest.json');
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
const permSrc = path.join(ROOT, 'models/permissive');

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

const requiredPermissive = [
  { file: 'dpdfnet2_48khz_hr.onnx', sha256: manifest.permissive?.dpdfnet_hr?.sha256 },
  { file: 'dpdfnet2_48khz_hr.meta.json', sha256: null },
  { file: 'dpdfnet8_48khz_hr.onnx', sha256: manifest.permissive?.dpdfnet8_hr?.sha256 },
  { file: 'dpdfnet8_48khz_hr.meta.json', sha256: null },
  { file: 'fastenhancer_s.onnx', sha256: manifest.permissive?.fastenhancer?.sha256 },
  { file: 'fastenhancer_t.onnx', sha256: manifest.permissive?.fastenhancer_t?.sha256 },
  { file: 'fastenhancer_m.onnx', sha256: manifest.permissive?.fastenhancer_m?.sha256 },
  { file: 'gtcrn_simple.onnx', sha256: manifest.permissive?.gtcrn?.sha256 },
];

for (const item of requiredPermissive) {
  const fp = path.join(permSrc, item.file);
  if (!fs.existsSync(fp) || fs.statSync(fp).size === 0) {
    throw new Error(`Missing required permissive model: ${fp}\nRun: npm run fetch-models`);
  }
  if (item.sha256 && sha256File(fp) !== item.sha256) {
    throw new Error(`SHA-256 mismatch for ${item.file}`);
  }
}

const outDir = path.join(ROOT, 'dist-firefox');
fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

await esbuild.build({
  entryPoints: {
    background: path.join(ROOT, 'src/mobile/background-mobile.ts'),
    popup: path.join(ROOT, 'src/popup/popup.ts'),
    prepare: path.join(ROOT, 'src/prepare/prepare.ts'),
    'content/mobile-capture': path.join(ROOT, 'src/mobile/content-capture.ts'),
    'worklet/audio-bridge-processor': path.join(ROOT, 'src/worklet/audio-bridge-processor.ts'),
    'worker/inference-worker': path.join(ROOT, 'src/worker/inference-worker.ts'),
  },
  outdir: outDir,
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: ['firefox121'],
  sourcemap: false,
  minify: false,
  define: {
    'process.env.NODE_ENV': '"production"',
    __MOBILE_TARGET__: '"firefox"',
    __APP_PLATFORM__: '"desktop"',
    __DEFAULT_MODEL__: '"dpdfnet_hr"',
  },
});

fs.copyFileSync(path.join(ROOT, 'src/firefox-desktop/manifest.json'), path.join(outDir, 'manifest.json'));
fs.copyFileSync(path.join(ROOT, 'src/popup/popup.html'), path.join(outDir, 'popup.html'));
fs.copyFileSync(path.join(ROOT, 'src/popup/popup.css'), path.join(outDir, 'popup.css'));
fs.copyFileSync(path.join(ROOT, 'src/prepare/prepare.html'), path.join(outDir, 'prepare.html'));
fs.copyFileSync(path.join(ROOT, 'src/prepare/prepare.css'), path.join(outDir, 'prepare.css'));

function copyDir(src, dst) {
  if (!fs.existsSync(src)) return;
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) copyDir(s, d);
    else fs.copyFileSync(s, d);
  }
}
copyDir(path.join(ROOT, 'public/icons'), path.join(outDir, 'icons'));

const ortSrc = path.join(ROOT, 'node_modules/onnxruntime-web/dist');
const ortDst = path.join(outDir, 'ort');
fs.mkdirSync(ortDst, { recursive: true });
for (const f of ['ort-wasm-simd-threaded.jsep.mjs', 'ort-wasm-simd-threaded.jsep.wasm']) {
  fs.copyFileSync(path.join(ortSrc, f), path.join(ortDst, f));
}

const permDst = path.join(outDir, 'models/permissive');
fs.mkdirSync(permDst, { recursive: true });
for (const item of requiredPermissive) {
  fs.copyFileSync(path.join(permSrc, item.file), path.join(permDst, item.file));
}

fs.copyFileSync(path.join(ROOT, 'LICENSE'), path.join(outDir, 'LICENSE'));
fs.copyFileSync(path.join(ROOT, 'THIRD_PARTY_NOTICES.md'), path.join(outDir, 'THIRD_PARTY_NOTICES.md'));
copyDir(path.join(ROOT, 'licenses'), path.join(outDir, 'licenses'));

console.log(`[FIREFOX DESKTOP BUILD OK] -> ${outDir}`);

if (doPackage) {
  const releaseDir = path.join(ROOT, 'release');
  fs.mkdirSync(releaseDir, { recursive: true });
  // Remove any legacy unsigned .xpi so only genuinely AMO-signed .xpi files can ever exist as .xpi
  fs.rmSync(path.join(releaseDir, `clearspeech-local-firefox-desktop-v${version}.xpi`), { force: true });
  fs.rmSync(path.join(releaseDir, `clearspeech-local-firefox-desktop-v${version}.zip`), { force: true });
  const devZipName = `clearspeech-local-firefox-desktop-v${version}-unsigned-dev.zip`;
  const devZipPath = path.join(releaseDir, devZipName);
  fs.rmSync(devZipPath, { force: true });
  execFileSync('zip', ['-qr', devZipPath, '.'], { cwd: outDir, stdio: 'inherit' });
  const hash = sha256File(devZipPath);
  fs.writeFileSync(path.join(releaseDir, 'SHA256SUMS-firefox.txt'), `${hash}  ${devZipName}\n`, 'utf8');
  console.log(
    `[FIREFOX UNSIGNED DEV ZIP OK] ${devZipName} (${(fs.statSync(devZipPath).size / 1048576).toFixed(2)} MB) | sha256=${hash}`
  );
  console.log('  NOTE: Unsigned dev archive is for temporary about:debugging loading only. Run `npm run sign:firefox` for an official Mozilla-signed .xpi.');
}
