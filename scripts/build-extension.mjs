#!/usr/bin/env node
import * as esbuild from 'esbuild';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function getArg(prefix) {
  const found = process.argv.find((a) => a.startsWith(prefix));
  return found ? found.slice(prefix.length) : null;
}

const mode = getArg('--mode=') ?? 'permissive';
if (mode !== 'permissive' && mode !== 'local-nc') {
  throw new Error(`Invalid --mode=${mode}. Expected permissive or local-nc.`);
}

const modelsDir = path.resolve(ROOT, getArg('--models-dir=') ?? 'models');
const outDir = path.resolve(ROOT, getArg('--out-dir=') ?? (mode === 'permissive' ? 'dist' : 'dist-local-nc'));
const manifestPath = path.join(ROOT, 'scripts/models-manifest.json');
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function assertFileValid(filePath, expectedSha256, setupHint) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Missing required model file: ${filePath}\nRun: ${setupHint}`);
  }
  const stat = fs.statSync(filePath);
  if (stat.size === 0) {
    throw new Error(`Empty model file: ${filePath}\nRe-run: ${setupHint}`);
  }
  if (expectedSha256) {
    const got = sha256File(filePath);
    if (got !== expectedSha256) {
      throw new Error(
        `SHA-256 mismatch for ${path.basename(filePath)}: expected ${expectedSha256}, got ${got}\nRe-run: ${setupHint}`
      );
    }
  }
}

// Validate required models BEFORE creating/overwriting output directory
const permSrc = path.join(modelsDir, 'permissive');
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
  assertFileValid(
    path.join(permSrc, item.file),
    item.sha256,
    'npm run setup (or npm run fetch-models)'
  );
}

const ncSrc = path.join(modelsDir, 'non-commercial/stemgen_rt_vocals.onnx');
if (mode === 'local-nc') {
  assertFileValid(
    ncSrc,
    manifest.nonCommercial?.stemgen_rt?.sha256,
    'npm run fetch-stemgen-nc (after reviewing and accepting CC BY-NC-SA 4.0 terms)'
  );
}

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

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

// 1. Bundle JS/TS entrypoints cleanly (self-contained for MV3 worker/worklet!)
await esbuild.build({
  entryPoints: {
    background: path.join(ROOT, 'src/background/service-worker.ts'),
    offscreen: path.join(ROOT, 'src/offscreen/offscreen.ts'),
    popup: path.join(ROOT, 'src/popup/popup.ts'),
    prepare: path.join(ROOT, 'src/prepare/prepare.ts'),
    'content/video-button': path.join(ROOT, 'src/content/video-button.ts'),
    'worklet/audio-bridge-processor': path.join(ROOT, 'src/worklet/audio-bridge-processor.ts'),
    'worker/inference-worker': path.join(ROOT, 'src/worker/inference-worker.ts'),
  },
  outdir: outDir,
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: ['chrome120'],
  sourcemap: false,
  minify: false,
  define: {
    'process.env.NODE_ENV': '"production"',
  },
});

// 2. Copy static MV3 files
fs.copyFileSync(path.join(ROOT, 'src/manifest.json'), path.join(outDir, 'manifest.json'));
fs.copyFileSync(path.join(ROOT, 'src/offscreen/offscreen.html'), path.join(outDir, 'offscreen.html'));
fs.copyFileSync(path.join(ROOT, 'src/popup/popup.html'), path.join(outDir, 'popup.html'));
fs.copyFileSync(path.join(ROOT, 'src/popup/popup.css'), path.join(outDir, 'popup.css'));
fs.copyFileSync(path.join(ROOT, 'src/prepare/prepare.html'), path.join(outDir, 'prepare.html'));
fs.copyFileSync(path.join(ROOT, 'src/prepare/prepare.css'), path.join(outDir, 'prepare.css'));
copyDir(path.join(ROOT, 'public/icons'), path.join(outDir, 'icons'));

// 3. Copy local onnxruntime-web WASM & MJS files actually required at runtime (zero CDN!)
const ortSrc = path.join(ROOT, 'node_modules/onnxruntime-web/dist');
const ortDst = path.join(outDir, 'ort');
fs.mkdirSync(ortDst, { recursive: true });
for (const f of ['ort-wasm-simd-threaded.jsep.mjs', 'ort-wasm-simd-threaded.jsep.wasm']) {
  const srcFile = path.join(ortSrc, f);
  if (!fs.existsSync(srcFile)) {
    throw new Error(`Missing required ORT runtime file: ${srcFile}`);
  }
  fs.copyFileSync(srcFile, path.join(ortDst, f));
}

// 4. Copy verified permissive models (DPDFNet-HR Apache-2.0 + FastEnhancer MIT)
const permDst = path.join(outDir, 'models/permissive');
fs.mkdirSync(permDst, { recursive: true });
for (const item of requiredPermissive) {
  fs.copyFileSync(path.join(permSrc, item.file), path.join(permDst, item.file));
}

// 5. Copy license notices
fs.copyFileSync(path.join(ROOT, 'LICENSE'), path.join(outDir, 'LICENSE'));
fs.copyFileSync(path.join(ROOT, 'THIRD_PARTY_NOTICES.md'), path.join(outDir, 'THIRD_PARTY_NOTICES.md'));
copyDir(path.join(ROOT, 'licenses'), path.join(outDir, 'licenses'));

// 6. Non-commercial StemgenRT weights: ONLY in local-nc mode!
if (mode === 'local-nc') {
  const ncDst = path.join(outDir, 'models/non-commercial');
  fs.mkdirSync(ncDst, { recursive: true });
  fs.copyFileSync(ncSrc, path.join(ncDst, 'stemgen_rt_vocals.onnx'));
}

// 7. Post-build verification: no NC weights in permissive dist/, no CDN URLs in runtime JS/HTML
if (mode === 'permissive') {
  const ncExists = fs.existsSync(path.join(outDir, 'models/non-commercial'));
  if (ncExists) throw new Error('SECURITY/LICENSE VIOLATION: non-commercial models leaked into dist/');
  const walkCheck = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) walkCheck(p);
      else if (/^stemgen.*\.onnx$/i.test(entry.name)) {
        throw new Error(`SECURITY/LICENSE VIOLATION: non-commercial model ${p} leaked into permissive dist/`);
      }
    }
  };
  walkCheck(outDir);
}

const runtimeFiles = ['background.js', 'offscreen.js', 'popup.js', 'popup.html', 'offscreen.html', 'worklet/audio-bridge-processor.js'];
for (const rf of runtimeFiles) {
  const content = fs.readFileSync(path.join(outDir, rf), 'utf8');
  if (/https?:\/\/cdn/i.test(content)) {
    throw new Error(`CDN reference found in ${rf}`);
  }
}

console.log(`[BUILD OK] mode=${mode} -> ${outDir}`);
