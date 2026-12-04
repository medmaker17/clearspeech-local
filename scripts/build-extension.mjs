#!/usr/bin/env node
import * as esbuild from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const modeArg = process.argv.find((a) => a.startsWith('--mode='));
const mode = modeArg ? modeArg.split('=')[1] : 'permissive';
if (mode !== 'permissive' && mode !== 'local-nc') {
  throw new Error(`Invalid --mode=${mode}. Expected permissive or local-nc.`);
}

const outDir = path.join(ROOT, mode === 'permissive' ? 'dist' : 'dist-local-nc');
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
copyDir(path.join(ROOT, 'public/icons'), path.join(outDir, 'icons'));

// 3. Copy local onnxruntime-web WASM & MJS files (zero CDN!)
const ortSrc = path.join(ROOT, 'node_modules/onnxruntime-web/dist');
const ortDst = path.join(outDir, 'ort');
fs.mkdirSync(ortDst, { recursive: true });
for (const f of fs.readdirSync(ortSrc)) {
  if (/^ort-wasm-simd-threaded.*\.(wasm|mjs)$/.test(f)) {
    fs.copyFileSync(path.join(ortSrc, f), path.join(ortDst, f));
  }
}

// 4. Copy permissive models (DPDFNet-HR Apache-2.0 + FastEnhancer MIT)
const permSrc = path.join(ROOT, 'models/permissive');
const permDst = path.join(outDir, 'models/permissive');
fs.mkdirSync(permDst, { recursive: true });
for (const f of ['dpdfnet2_48khz_hr.onnx', 'dpdfnet2_48khz_hr.meta.json', 'fastenhancer_s.onnx']) {
  const srcFile = path.join(permSrc, f);
  if (fs.existsSync(srcFile)) {
    fs.copyFileSync(srcFile, path.join(permDst, f));
  }
}

// 5. Copy license notices
fs.copyFileSync(path.join(ROOT, 'LICENSE'), path.join(outDir, 'LICENSE'));
fs.copyFileSync(path.join(ROOT, 'THIRD_PARTY_NOTICES.md'), path.join(outDir, 'THIRD_PARTY_NOTICES.md'));
copyDir(path.join(ROOT, 'licenses'), path.join(outDir, 'licenses'));

// 6. Non-commercial StemgenRT weights: ONLY in local-nc mode!
if (mode === 'local-nc') {
  const ncSrc = path.join(ROOT, 'models/non-commercial/stemgen_rt_vocals.onnx');
  if (!fs.existsSync(ncSrc)) {
    throw new Error('models/non-commercial/stemgen_rt_vocals.onnx missing. Run npm run fetch-models -- --include-stemgen-nc --accept-cc-by-nc-sa');
  }
  const ncDst = path.join(outDir, 'models/non-commercial');
  fs.mkdirSync(ncDst, { recursive: true });
  fs.copyFileSync(ncSrc, path.join(ncDst, 'stemgen_rt_vocals.onnx'));
}

// 7. Post-build verification: no NC weights in permissive dist/, no CDN URLs in runtime JS/HTML
if (mode === 'permissive') {
  const ncExists = fs.existsSync(path.join(outDir, 'models/non-commercial'));
  if (ncExists) throw new Error('SECURITY/LICENSE VIOLATION: non-commercial models leaked into dist/');
}

const runtimeFiles = ['background.js', 'offscreen.js', 'popup.js', 'popup.html', 'offscreen.html', 'worklet/audio-bridge-processor.js'];
for (const rf of runtimeFiles) {
  const content = fs.readFileSync(path.join(outDir, rf), 'utf8');
  if (/https?:\/\/cdn/i.test(content)) {
    throw new Error(`CDN reference found in ${rf}`);
  }
}

console.log(`[BUILD OK] mode=${mode} -> ${outDir}`);
