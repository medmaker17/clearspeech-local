#!/usr/bin/env node
/**
 * Sign the Desktop Firefox MV3 build via Mozilla's official AMO signing API
 * using pinned `web-ext@8.3.0`, then strictly verify the resulting `.xpi`
 * signature with `verifyFirefoxXpi()`.
 *
 * Requires environment variables:
 *   WEB_EXT_API_KEY
 *   WEB_EXT_API_SECRET
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyFirefoxXpi } from './verify-firefox-xpi.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const version = pkg.version;

const apiKey = process.env.WEB_EXT_API_KEY?.trim();
const apiSecret = process.env.WEB_EXT_API_SECRET?.trim();
if (!apiKey || !apiSecret) {
  console.error(
    '[FIREFOX SIGN ERROR] Missing WEB_EXT_API_KEY / WEB_EXT_API_SECRET.\n' +
      'Generate AMO JWT credentials at https://addons.mozilla.org/developers/addon/api/key/ ' +
      'and re-run: WEB_EXT_API_KEY=... WEB_EXT_API_SECRET=... npm run sign:firefox'
  );
  process.exit(1);
}

execFileSync('node', [path.join(ROOT, 'scripts/build-firefox-desktop.mjs')], { stdio: 'inherit' });

const artifactsDir = path.join(ROOT, 'release/firefox-signed-tmp');
fs.rmSync(artifactsDir, { recursive: true, force: true });
fs.mkdirSync(artifactsDir, { recursive: true });

try {
  execFileSync(
    'npx',
    [
      '--yes',
      'web-ext@8.3.0',
      'sign',
      '--source-dir',
      path.join(ROOT, 'dist-firefox'),
      '--artifacts-dir',
      artifactsDir,
      '--channel=unlisted',
      `--api-key=${apiKey}`,
      `--api-secret=${apiSecret}`,
    ],
    { stdio: 'inherit' }
  );

  const signedFiles = fs.readdirSync(artifactsDir).filter((f) => f.endsWith('.xpi'));
  if (signedFiles.length === 0) {
    throw new Error('web-ext sign completed without producing a .xpi artifact');
  }

  const outXpi = path.join(ROOT, 'release', `clearspeech-local-firefox-desktop-v${version}-signed.xpi`);
  fs.rmSync(outXpi, { force: true });
  fs.renameSync(path.join(artifactsDir, signedFiles[0]), outXpi);

  const res = verifyFirefoxXpi(outXpi);
  console.log(`[FIREFOX SIGNED XPI OK] ${outXpi} (${res.verifiedEntries} verified entries)`);
} finally {
  fs.rmSync(artifactsDir, { recursive: true, force: true });
}
