#!/usr/bin/env node
/**
 * Package the permissive `dist/` build (built extension + DPDFNet-HR & FastEnhancer-S,
 * ZERO StemgenRT non-commercial weights) into a ready-to-unzip GitHub Release archive:
 *   release/clearspeech-local-v<version>.zip
 *   release/SHA256SUMS.txt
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

// 1. Always rebuild permissive `dist/` cleanly first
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
  'models/permissive/fastenhancer_s.onnx',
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
  throw new Error('SECURITY/LICENSE VIOLATION: models/non-commercial must NEVER be in release ZIP!');
}

// 2. Stage under a single tidy folder `clearspeech-local/` so unzipping gives one clean folder
const releaseDir = path.join(ROOT, 'release');
fs.mkdirSync(releaseDir, { recursive: true });
const zipName = `clearspeech-local-v${version}.zip`;
const zipPath = path.join(releaseDir, zipName);
fs.rmSync(zipPath, { force: true });

const stageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'clearspeech-release-stage-'));
try {
  const stageFolder = path.join(stageRoot, 'clearspeech-local');
  fs.cpSync(distDir, stageFolder, { recursive: true });
  execFileSync('zip', ['-qr', zipPath, 'clearspeech-local'], { cwd: stageRoot, stdio: 'inherit' });
} finally {
  fs.rmSync(stageRoot, { recursive: true, force: true });
}

const hash = crypto.createHash('sha256').update(fs.readFileSync(zipPath)).digest('hex');
const sumsPath = path.join(releaseDir, 'SHA256SUMS.txt');
fs.writeFileSync(sumsPath, `${hash}  ${zipName}\n`, 'utf8');

const sizeMb = (fs.statSync(zipPath).size / (1024 * 1024)).toFixed(2);
console.log(`[RELEASE ZIP OK] ${zipPath} (${sizeMb} MB) | sha256=${hash}`);
