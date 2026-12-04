#!/usr/bin/env node
/**
 * Package desktop builds into ready-to-unzip GitHub Release archives:
 *   1. release/clearspeech-local-v<version>.zip (permissive MIT + Apache-2.0, all 6 permissive engines bundled)
 *   2. release/clearspeech-local-all-models-nc-v<version>.zip (when StemgenRT NC weights are present locally:
 *      all 7 engines bundled ready, explicitly governed by CC BY-NC-SA 4.0 non-commercial terms)
 *   3. release/SHA256SUMS.txt
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const version = pkg.version;

function zipStaging(srcDir, folderName, outZipPath) {
  fs.rmSync(outZipPath, { force: true });
  const stageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'clearspeech-release-stage-'));
  try {
    const stageFolder = path.join(stageRoot, folderName);
    fs.cpSync(srcDir, stageFolder, { recursive: true });
    execFileSync('zip', ['-qr', outZipPath, folderName], { cwd: stageRoot, stdio: 'inherit' });
  } finally {
    fs.rmSync(stageRoot, { recursive: true, force: true });
  }
}

// 1. Rebuild permissive `dist/` cleanly
execFileSync('node', [path.join(ROOT, 'scripts/build-extension.mjs'), '--mode=permissive'], {
  stdio: 'inherit',
});

const distDir = path.join(ROOT, 'dist');
const requiredFiles = [
  'manifest.json',
  'background.js',
  'offscreen.html',
  'offscreen.js',
  'popup.html',
  'popup.css',
  'popup.js',
  'worklet/audio-bridge-processor.js',
  'worker/inference-worker.js',
  'ort/ort-wasm-simd-threaded.jsep.mjs',
  'ort/ort-wasm-simd-threaded.jsep.wasm',
  'models/permissive/dpdfnet2_48khz_hr.onnx',
  'models/permissive/dpdfnet2_48khz_hr.meta.json',
  'models/permissive/dpdfnet8_48khz_hr.onnx',
  'models/permissive/dpdfnet8_48khz_hr.meta.json',
  'models/permissive/fastenhancer_s.onnx',
  'models/permissive/fastenhancer_t.onnx',
  'models/permissive/fastenhancer_m.onnx',
  'models/permissive/gtcrn_simple.onnx',
  'LICENSE',
  'THIRD_PARTY_NOTICES.md',
];

for (const rel of requiredFiles) {
  const p = path.join(distDir, rel);
  if (!fs.existsSync(p) || fs.statSync(p).size === 0) {
    throw new Error(`Release packaging aborted: missing or empty ${p}`);
  }
}

if (fs.existsSync(path.join(distDir, 'models/non-commercial'))) {
  throw new Error('SECURITY/LICENSE VIOLATION: models/non-commercial must NEVER be in permissive release ZIP!');
}

const releaseDir = path.join(ROOT, 'release');
fs.mkdirSync(releaseDir, { recursive: true });

const zipName = `clearspeech-local-v${version}.zip`;
const zipPath = path.join(releaseDir, zipName);
zipStaging(distDir, 'clearspeech-local', zipPath);

const entries = [
  {
    name: zipName,
    hash: crypto.createHash('sha256').update(fs.readFileSync(zipPath)).digest('hex'),
    sizeMb: (fs.statSync(zipPath).size / (1024 * 1024)).toFixed(2),
  },
];

// 2. Also build & package all-7-models Non-Commercial bundle if StemgenRT weights are fetched locally
const ncWeights = path.join(ROOT, 'models/non-commercial/stemgen_rt_vocals.onnx');
if (fs.existsSync(ncWeights)) {
  execFileSync('node', [path.join(ROOT, 'scripts/build-extension.mjs'), '--mode=local-nc'], {
    stdio: 'inherit',
  });
  const ncZipName = `clearspeech-local-all-models-nc-v${version}.zip`;
  const ncZipPath = path.join(releaseDir, ncZipName);
  zipStaging(path.join(ROOT, 'dist-local-nc'), 'clearspeech-local-all-models-nc', ncZipPath);
  entries.push({
    name: ncZipName,
    hash: crypto.createHash('sha256').update(fs.readFileSync(ncZipPath)).digest('hex'),
    sizeMb: (fs.statSync(ncZipPath).size / (1024 * 1024)).toFixed(2),
  });
}

const sumsPath = path.join(releaseDir, 'SHA256SUMS.txt');
fs.writeFileSync(sumsPath, entries.map((e) => `${e.hash}  ${e.name}`).join('\n') + '\n', 'utf8');

for (const e of entries) {
  console.log(`[RELEASE ZIP OK] ${e.name} (${e.sizeMb} MB) | sha256=${e.hash}`);
}
