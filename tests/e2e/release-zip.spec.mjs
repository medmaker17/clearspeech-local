#!/usr/bin/env node
/**
 * End-to-end verification of the ready-to-install GitHub Release ZIP:
 *  1. Verifies SHA-256 against SHA256SUMS.txt (when present)
 *  2. Unzips to a clean temporary directory
 *  3. Confirms ZERO StemgenRT non-commercial weights are inside the ZIP
 *  4. Loads the extracted `clearspeech-local/` folder into Brave Origin (zero unsafe flags)
 *  5. Plays a real HTML5 <video>, clicks Start -> tests DPDFNet-HR & FastEnhancer live audio,
 *     Instant Bypass, StemgenRT optional NC gate, and Stop!
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { resolveBravePath } from '../../scripts/resolve-brave.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const zipPath = path.resolve(process.env.ZIP_PATH ?? path.join(ROOT, `release/clearspeech-local-v${pkg.version}.zip`));
const VIDEO_1 = path.join(ROOT, 'test-audio/test_video.webm');

function computeUnpackedExtId(extDir) {
  const hash = crypto.createHash('sha256').update(path.resolve(extDir)).digest();
  let id = '';
  for (let i = 0; i < 16; i++) {
    id += String.fromCharCode(97 + ((hash[i] >> 4) & 0xf));
    id += String.fromCharCode(97 + (hash[i] & 0xf));
  }
  return id;
}

function serveVideo() {
  const server = http.createServer((req, res) => {
    const u = (req.url || '/').split('?')[0];
    if (u === '/video.html') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(
        '<!DOCTYPE html><html><head><title>Release ZIP Test Video</title></head><body>' +
          '<video id="vid" src="/test_video.webm" controls autoplay loop playsinline width="480"></video>' +
          '</body></html>'
      );
      return;
    }
    if (u === '/test_video.webm') {
      const stat = fs.statSync(VIDEO_1);
      res.writeHead(200, { 'Content-Type': 'video/webm', 'Content-Length': stat.size });
      fs.createReadStream(VIDEO_1).pipe(res);
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

async function waitForStats(popup, predicate, label, timeoutMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const state = await popup.evaluate(async () => (await chrome.runtime.sendMessage({ type: 'GET_STATE' })).state);
    if (predicate(state)) return state;
    await popup.waitForTimeout(200);
  }
  const last = await popup.evaluate(async () => (await chrome.runtime.sendMessage({ type: 'GET_STATE' })).state);
  throw new Error(`Timed out waiting for ${label}. Last state: ${JSON.stringify(last)}`);
}

async function run() {
  assert.ok(fs.existsSync(zipPath), `ZIP not found: ${zipPath}`);
  const sumsPath = path.join(path.dirname(zipPath), 'SHA256SUMS.txt');
  if (fs.existsSync(sumsPath)) {
    const expectedLine = fs.readFileSync(sumsPath, 'utf8').trim().split(/\s+/)[0];
    const actualHash = crypto.createHash('sha256').update(fs.readFileSync(zipPath)).digest('hex');
    assert.equal(actualHash, expectedLine, 'ZIP SHA-256 mismatch against SHA256SUMS.txt');
    console.log(`[ZIP CHECK] SHA-256 verified: ${actualHash}`);
  }

  const unzipRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'clearspeech-unzip-'));
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clearspeech-zip-brave-'));
  const server = await serveVideo();

  try {
    execFileSync('unzip', ['-q', zipPath, '-d', unzipRoot], { stdio: 'inherit' });
    const extDir = path.join(unzipRoot, 'clearspeech-local');
    assert.ok(fs.existsSync(path.join(extDir, 'manifest.json')), 'Expected clearspeech-local/manifest.json inside ZIP');
    assert.equal(fs.existsSync(path.join(extDir, 'models/non-commercial')), false, 'ZIP must NOT contain non-commercial weights');

    const bravePath = resolveBravePath();
    const extId = computeUnpackedExtId(extDir);
    const args = [
      `--disable-extensions-except=${extDir}`,
      `--load-extension=${extDir}`,
      `--allowlisted-extension-id=${extId}`,
      '--autoplay-policy=no-user-gesture-required',
    ];
    if (process.env.WAYLAND_DISPLAY) args.push('--ozone-platform=wayland');

    const context = await chromium.launchPersistentContext(userDataDir, {
      executablePath: bravePath,
      headless: false,
      args,
    });

    try {
      let [sw] = context.serviceWorkers();
      if (!sw) sw = await context.waitForEvent('serviceworker', { timeout: 10000 });
      const swErrors = [];
      sw.on('pageerror', (e) => swErrors.push(e.message));

      const port = server.address().port;
      const tab = await context.newPage();
      await tab.goto(`http://127.0.0.1:${port}/video.html`);
      await tab.waitForSelector('#vid');
      await tab.evaluate(() => document.getElementById('vid').play());
      await tab.bringToFront();

      const pagePromise = context.waitForEvent('page', { timeout: 10000 });
      await sw.evaluate(async (popupUrl) => {
        await chrome.windows.create({ url: popupUrl, type: 'popup', width: 430, height: 760 });
      }, `chrome-extension://${extId}/popup.html`);
      const popup = await pagePromise;
      await popup.waitForSelector('#primary-btn');
      await popup.waitForFunction(() => document.querySelectorAll('#engine-list button').length === 7);

      // 1. Start -> DPDFNet-HR live audio
      await popup.click('#primary-btn');
      const stDpdf = await waitForStats(
        popup,
        (s) =>
          s.active &&
          s.activeGraphId >= 1 &&
          s.statsSeq >= 2 &&
          s.modelId === 'dpdfnet_hr' &&
          s.telemetry?.modelId === 'dpdfnet_hr' &&
          s.telemetry?.totalHops > 20 &&
          s.measuredLatencyMs > 50 &&
          s.underruns === 0 &&
          s.audioMetrics?.outputRms > 0.002 &&
          s.audioMetrics?.diffRms > 0.002,
        'ZIP DPDFNet-HR live audio'
      );
      console.log('[ZIP E2E] DPDFNet-HR OK:', {
        hops: stDpdf.telemetry.totalHops,
        outputRms: +stDpdf.audioMetrics.outputRms.toFixed(4),
        diffRms: +stDpdf.audioMetrics.diffRms.toFixed(4),
        latencyMs: +stDpdf.measuredLatencyMs.toFixed(1),
      });

      // 2. Switch -> experimental FastEnhancer live audio
      await popup.evaluate(() => {
        const adv = document.getElementById('advanced-details');
        if (adv && !adv.hasAttribute('open')) adv.querySelector('summary')?.click();
      });
      await popup.click('#experimental-engines > summary');
      await popup.click('[data-model-id="fastenhancer"]');
      const stFast = await waitForStats(
        popup,
        (s) =>
          s.active &&
          s.activeGraphId > stDpdf.activeGraphId &&
          s.statsSeq >= 2 &&
          s.modelId === 'fastenhancer' &&
          s.telemetry?.modelId === 'fastenhancer' &&
          s.telemetry?.totalHops > 20 &&
          s.measuredLatencyMs > 0 &&
          s.measuredLatencyMs < 70 &&
          s.underruns === 0 &&
          s.audioMetrics?.outputRms > 0.002 &&
          s.audioMetrics?.diffRms > 0.002,
        'ZIP FastEnhancer live audio'
      );
      console.log('[ZIP E2E] FastEnhancer OK:', {
        hops: stFast.telemetry.totalHops,
        outputRms: +stFast.audioMetrics.outputRms.toFixed(4),
        diffRms: +stFast.audioMetrics.diffRms.toFixed(4),
        latencyMs: +stFast.measuredLatencyMs.toFixed(1),
      });

      // 3. Instant Bypass -> diffRms == 0 & outputRms > 0.005
      const seqBeforeBypass = stFast.statsSeq;
      await popup.click('#bypass-btn');
      const stBypass = await waitForStats(
        popup,
        (s) =>
          s.bypass === true &&
          s.statsSeq >= seqBeforeBypass + 2 &&
          s.audioMetrics &&
          s.audioMetrics.diffRms < 1e-4 &&
          s.audioMetrics.outputRms > 0.005,
        'ZIP Instant Bypass'
      );
      console.log('[ZIP E2E] Bypass OK:', {
        outputRms: +stBypass.audioMetrics.outputRms.toFixed(4),
        diffRms: +stBypass.audioMetrics.diffRms.toFixed(6),
      });
      await popup.click('#bypass-btn');

      // 4. Optional StemgenRT shows CC BY-NC-SA 4.0 gate & local import notice while keeping FastEnhancer playing
      await popup.click('[data-model-id="stemgen_rt"]');
      await popup.waitForSelector('#nc-gate:not(.hidden)');
      const stKept = await popup.evaluate(async () => (await chrome.runtime.sendMessage({ type: 'GET_STATE' })).state);
      assert.equal(stKept.active, true);
      assert.equal(stKept.modelId, 'fastenhancer');
      console.log('[ZIP E2E] Optional StemgenRT gate & missing-weights protection verified');

      // 5. Stop
      await popup.click('#primary-btn');
      const stStop = await waitForStats(popup, (s) => !s.active && s.stopReason === 'user_stopped', 'ZIP Stop');
      assert.equal(stStop.active, false);
      assert.equal(swErrors.length, 0);
      console.log('[ZIP E2E PASSED] Ready-to-install Release ZIP verified end-to-end in', bravePath);
    } finally {
      await context.close();
    }
  } finally {
    server.close();
    fs.rmSync(unzipRoot, { recursive: true, force: true });
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error('[ZIP E2E FAILED]', err);
  process.exit(1);
});
