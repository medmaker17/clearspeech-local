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

const targetArg = getArg('--target=');
const targets = targetArg ? [targetArg] : ['chromium', 'firefox'];
for (const t of targets) {
  if (t !== 'chromium' && t !== 'firefox') {
    throw new Error(`Invalid --target=${t}. Expected chromium or firefox.`);
  }
}

const modelsDir = path.resolve(ROOT, getArg('--models-dir=') ?? 'models');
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
  assertFileValid(path.join(permSrc, item.file), item.sha256, 'npm run setup (or npm run fetch-models)');
}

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

for (const target of targets) {
  const outDir = path.join(ROOT, `dist-mobile-${target}`);
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  const entryPoints = {
    background: path.join(ROOT, 'src/mobile/background-mobile.ts'),
    popup: path.join(ROOT, 'src/popup/popup.ts'),
    prepare: path.join(ROOT, 'src/prepare/prepare.ts'),
    'content/mobile-capture': path.join(ROOT, 'src/mobile/content-capture.ts'),
    'worklet/audio-bridge-processor': path.join(ROOT, 'src/worklet/audio-bridge-processor.ts'),
    'worker/inference-worker': path.join(ROOT, 'src/worker/inference-worker.ts'),
  };
  if (target === 'chromium') {
    entryPoints['mobile-frame'] = path.join(ROOT, 'src/mobile/mobile-frame.ts');
  }

  await esbuild.build({
    entryPoints,
    outdir: outDir,
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: target === 'chromium' ? ['chrome120'] : ['firefox121'],
    sourcemap: false,
    minify: false,
    define: {
      'process.env.NODE_ENV': '"production"',
      __MOBILE_TARGET__: JSON.stringify(target),
      __APP_PLATFORM__: '"mobile"',
      __DEFAULT_MODEL__: '"fastenhancer"',
    },
  });

  // Static manifest & HTML/CSS
  fs.copyFileSync(
    path.join(ROOT, `src/mobile/manifest.${target}.json`),
    path.join(outDir, 'manifest.json')
  );
  if (target === 'chromium') {
    fs.copyFileSync(path.join(ROOT, 'src/mobile/mobile-frame.html'), path.join(outDir, 'mobile-frame.html'));
  }
  fs.copyFileSync(path.join(ROOT, 'src/popup/popup.html'), path.join(outDir, 'popup.html'));
  fs.copyFileSync(path.join(ROOT, 'src/popup/popup.css'), path.join(outDir, 'popup.css'));
  fs.copyFileSync(path.join(ROOT, 'src/prepare/prepare.html'), path.join(outDir, 'prepare.html'));
  fs.copyFileSync(path.join(ROOT, 'src/prepare/prepare.css'), path.join(outDir, 'prepare.css'));
  copyDir(path.join(ROOT, 'public/icons'), path.join(outDir, 'icons'));

  // Local ORT WASM/MJS
  const ortSrc = path.join(ROOT, 'node_modules/onnxruntime-web/dist');
  const ortDst = path.join(outDir, 'ort');
  fs.mkdirSync(ortDst, { recursive: true });
  for (const f of ['ort-wasm-simd-threaded.jsep.mjs', 'ort-wasm-simd-threaded.jsep.wasm']) {
    const srcFile = path.join(ortSrc, f);
    if (!fs.existsSync(srcFile)) throw new Error(`Missing ORT runtime file: ${srcFile}`);
    fs.copyFileSync(srcFile, path.join(ortDst, f));
  }

  // Bundled permissive models only
  const permDst = path.join(outDir, 'models/permissive');
  fs.mkdirSync(permDst, { recursive: true });
  for (const item of requiredPermissive) {
    fs.copyFileSync(path.join(permSrc, item.file), path.join(permDst, item.file));
  }

  // License notices
  fs.copyFileSync(path.join(ROOT, 'LICENSE'), path.join(outDir, 'LICENSE'));
  fs.copyFileSync(path.join(ROOT, 'THIRD_PARTY_NOTICES.md'), path.join(outDir, 'THIRD_PARTY_NOTICES.md'));
  copyDir(path.join(ROOT, 'licenses'), path.join(outDir, 'licenses'));

  // Post-build security & license checks
  if (fs.existsSync(path.join(outDir, 'models/non-commercial'))) {
    throw new Error(`SECURITY/LICENSE VIOLATION: non-commercial dir leaked into ${outDir}`);
  }
  const walkCheck = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) walkCheck(p);
      else if (/^stemgen.*\.onnx$/i.test(entry.name)) {
        throw new Error(`SECURITY/LICENSE VIOLATION: non-commercial model ${p} leaked into ${outDir}`);
      }
    }
  };
  walkCheck(outDir);

  const builtManifest = JSON.parse(fs.readFileSync(path.join(outDir, 'manifest.json'), 'utf8'));
  const perms = builtManifest.permissions || [];
  if (perms.includes('tabCapture') || perms.includes('offscreen')) {
    throw new Error(`MOBILE MANIFEST VIOLATION: forbidden desktop permissions in ${outDir}/manifest.json`);
  }

  const runtimeFiles = ['background.js', 'popup.js', 'popup.html', 'content/mobile-capture.js', 'worklet/audio-bridge-processor.js'];
  for (const rf of runtimeFiles) {
    const content = fs.readFileSync(path.join(outDir, rf), 'utf8');
    if (/https?:\/\/cdn/i.test(content)) {
      throw new Error(`CDN reference found in ${outDir}/${rf}`);
    }
  }

  console.log(`[MOBILE BUILD OK] target=${target} -> ${outDir}`);
}
