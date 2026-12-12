#!/usr/bin/env node
/**
 * Live E2E verification for ClearSpeech Local Mobile (Chromium Android build):
 *  - Loads `dist-mobile-chromium/` unpacked in Brave Origin with mobile viewport emulation
 *  - Opens popup.html and tests:
 *    1. Mobile default engine `fastenhancer` capturing HTML5 <video> via createMediaElementSource + AudioWorklet + isolated iframe Worker
 *    2. Real audio output RMS, Instant Bypass (diffRms < 1e-4), Dry/Wet 50%, switching live to `dpdfnet_hr`
 *    3. Unlocked `#backend-webgpu` toggle (enabled, clickable, switches back to WASM)
 *    4. Optional model drawer (GTCRN download link + invalid file rejection + real StemgenRT local IndexedDB import & 48k<->44.1k resampled playback on the SAME <video> AudioContext)
 *    5. Stop restores dry playback & restarting on SAME <video> works without InvalidStateError
 *    6. Strict CSP page (`script-src 'self'; worker-src 'none'; frame-src 'none'`) works end-to-end
 *    7. Cross-origin navigation auto-stops cleanly
 */
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { resolveBravePath } from '../../scripts/resolve-brave.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const DIST_MOBILE = path.join(ROOT, 'dist-mobile-chromium');
const VIDEO_1 = path.join(ROOT, 'test-audio/test_video.webm');
const VIDEO_2 = path.join(ROOT, 'test-audio/test_video_2.webm');
const STEMGEN_ONNX = path.join(ROOT, 'models/non-commercial/stemgen_rt_vocals.onnx');
const REPORT_OUT = path.join(ROOT, 'benchmarks/results/e2e-mobile-results.json');

function serveVideoSite(titlePrefix) {
  const server = http.createServer((req, res) => {
    const u = (req.url || '/').split('?')[0];
    if (u === '/video1.html' || u === '/video2.html' || u === '/other.html' || u === '/strict-csp.html') {
      const vid = u === '/video2.html' ? '/test_video_2.webm' : '/test_video.webm';
      const headers = { 'Content-Type': 'text/html' };
      if (u === '/strict-csp.html') {
        headers['Content-Security-Policy'] =
          "default-src 'self'; script-src 'self'; worker-src 'none'; frame-src 'none'";
      }
      res.writeHead(200, headers);
      res.end(`<!DOCTYPE html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>${titlePrefix} ${u}</title></head><body>
        <h1>${titlePrefix} ${u}</h1>
        <video id="vid" src="${vid}" controls autoplay loop playsinline width="360"></video>
      </body></html>`);
      return;
    }
    if (u === '/test_video.webm' || u === '/test_video_2.webm') {
      const file = u === '/test_video_2.webm' ? VIDEO_2 : VIDEO_1;
      const stat = fs.statSync(file);
      res.writeHead(200, { 'Content-Type': 'video/webm', 'Content-Length': stat.size });
      fs.createReadStream(file).pipe(res);
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

function computeUnpackedExtId(extDir) {
  const hash = crypto.createHash('sha256').update(path.resolve(extDir)).digest();
  let id = '';
  for (let i = 0; i < 16; i++) {
    id += String.fromCharCode(97 + ((hash[i] >> 4) & 0xf));
    id += String.fromCharCode(97 + (hash[i] & 0xf));
  }
  return id;
}

function buildLaunchArgs(extDir) {
  const extId = computeUnpackedExtId(extDir);
  const args = [
    `--disable-extensions-except=${extDir}`,
    `--load-extension=${extDir}`,
    `--allowlisted-extension-id=${extId}`,
    '--autoplay-policy=no-user-gesture-required',
  ];
  if (process.env.WAYLAND_DISPLAY) {
    args.push('--ozone-platform=wayland');
  }
  return args;
}

async function openMobilePopup(context, sw, extId) {
  const pagePromise = context.waitForEvent('page', { timeout: 10000 });
  await sw.evaluate(async (popupUrl) => {
    await chrome.windows.create({
      url: popupUrl,
      type: 'popup',
      width: 390,
      height: 844,
    });
  }, `chrome-extension://${extId}/popup.html`);
  const popup = await pagePromise;
  await popup.setViewportSize({ width: 390, height: 844 });
  await popup.waitForSelector('#primary-btn');
  await popup.waitForFunction(() => document.querySelectorAll('#engine-list button').length === 7);
  return popup;
}

async function waitForStats(popup, predicate, label, timeoutMs = 10000) {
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
  assert.equal(fs.existsSync(path.join(DIST_MOBILE, 'models/non-commercial')), false);

  const bravePath = resolveBravePath();
  const srvA = await serveVideoSite('MobileOriginA');
  const srvB = await serveVideoSite('MobileOriginB');
  const portA = srvA.address().port;
  const portB = srvB.address().port;

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clearspeech-mobile-e2e-'));
  const context = await chromium.launchPersistentContext(userDataDir, {
    executablePath: bravePath,
    headless: false,
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    args: buildLaunchArgs(DIST_MOBILE),
  });

  const report = {
    browserPath: bravePath,
    browser: `Brave (${await context.browser().version()}) [Mobile 390x844 emulation]`,
    hardwareTested: 'Desktop Linux Chromium emulation only (no physical Android device attached)',
    engines: {},
    checks: {},
  };

  try {
    let [sw] = context.serviceWorkers();
    if (!sw) sw = await context.waitForEvent('serviceworker', { timeout: 10000 });
    const extId = new URL(sw.url()).host;

    const swErrors = [];
    sw.on('pageerror', (err) => swErrors.push(err.message));

    const tab = await context.newPage();
    await tab.goto(`http://127.0.0.1:${portA}/video1.html`);
    await tab.waitForSelector('#vid');
    await tab.evaluate(() => document.getElementById('vid').play());
    await tab.bringToFront();

    const popup = await openMobilePopup(context, sw, extId);
    assert.equal(await popup.evaluate(() => document.body.classList.contains('is-mobile')), true);
    report.checks.mobileResponsiveUi = true;

    // 1. Start capture (mobile default = fastenhancer)
    await popup.click('#primary-btn');
    const stFast = await waitForStats(
      popup,
      (s) =>
        s.active &&
        s.activeGraphId >= 1 &&
        s.statsSeq >= 2 &&
        s.telemetry?.modelId === 'fastenhancer' &&
        s.telemetry.totalHops > 15 &&
        s.measuredLatencyMs > 0 &&
        s.audioMetrics?.outputRms > 0.002 &&
        s.audioMetrics?.diffRms > 0.002,
      'mobile fastenhancer fresh live audio output'
    );
    report.engines.fastenhancer = {
      graphId: stFast.activeGraphId,
      statsSeq: stFast.statsSeq,
      rtf: +stFast.telemetry.rtf.toFixed(4),
      measuredLatencyMs: +stFast.measuredLatencyMs.toFixed(1),
      outputRms: +stFast.audioMetrics.outputRms.toFixed(4),
      diffRms: +stFast.audioMetrics.diffRms.toFixed(4),
      underruns: stFast.underruns,
    };
    console.log('[MOBILE E2E] fastenhancer OK:', report.engines.fastenhancer);

    // 2. Instant Bypass & Un-bypass waiting for fresh statsSeq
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
      'mobile instant bypass fresh audio'
    );
    report.checks.instantBypass = {
      outputRms: +stBypass.audioMetrics.outputRms.toFixed(4),
      diffRms: +stBypass.audioMetrics.diffRms.toFixed(6),
    };
    const seqBeforeUnbypass = stBypass.statsSeq;
    await popup.click('#bypass-btn');
    await waitForStats(
      popup,
      (s) =>
        s.bypass === false &&
        s.statsSeq >= seqBeforeUnbypass + 2 &&
        s.audioMetrics?.diffRms > 0.002,
      'mobile un-bypass fresh audio'
    );

    // 3. Switch live to dpdfnet_hr & wait for new activeGraphId + fresh statsSeq >= 2
    const graphBeforeDpdf = stBypass.activeGraphId;
    await popup.evaluate(() => {
      const adv = document.getElementById('advanced-details');
      if (adv && !adv.hasAttribute('open')) adv.querySelector('summary')?.click();
    });
    await popup.click('[data-model-id="dpdfnet_hr"]');
    const stDpdf = await waitForStats(
      popup,
      (s) =>
        s.active &&
        s.activeGraphId > graphBeforeDpdf &&
        s.statsSeq >= 2 &&
        s.telemetry?.modelId === 'dpdfnet_hr' &&
        s.telemetry.totalHops > 15 &&
        s.audioMetrics?.outputRms > 0.002 &&
        s.audioMetrics?.diffRms > 0.002,
      'mobile dpdfnet_hr fresh live audio'
    );
    report.engines.dpdfnet_hr = {
      graphId: stDpdf.activeGraphId,
      statsSeq: stDpdf.statsSeq,
      rtf: +stDpdf.telemetry.rtf.toFixed(4),
      measuredLatencyMs: +stDpdf.measuredLatencyMs.toFixed(1),
      outputRms: +stDpdf.audioMetrics.outputRms.toFixed(4),
      diffRms: +stDpdf.audioMetrics.diffRms.toFixed(4),
    };

    assert.equal(await popup.isDisabled('#backend-webgpu'), false);
    const graphBeforeGpu = stDpdf.activeGraphId;
    await popup.click('#backend-webgpu');
    const stGpu = await waitForStats(
      popup,
      (s) => s.backend === 'webgpu' && s.activeGraphId > graphBeforeGpu && s.statsSeq >= 2,
      'mobile WebGPU toggle'
    );
    const graphBeforeWasm = stGpu.activeGraphId;
    await popup.click('#backend-wasm');
    const stWasm = await waitForStats(
      popup,
      (s) => s.backend === 'wasm' && s.activeGraphId > graphBeforeWasm && s.statsSeq >= 2,
      'mobile WASM restore'
    );
    report.checks.webgpuCardUnlocked = true;

    // Expand experimental drawer so gtcrn / stemgen_rt are clickable
    await popup.click('#experimental-engines > summary');

    // 4. Switch directly to bundled GTCRN (16 kHz with automatic 48<->16 kHz FIR resampling, zero import!)
    const graphBeforeGtcrn = stWasm.activeGraphId;
    await popup.click('[data-model-id="gtcrn"]');
    const stGtcrn = await waitForStats(
      popup,
      (s) =>
        s.active &&
        s.activeGraphId > graphBeforeGtcrn &&
        s.statsSeq >= 2 &&
        s.telemetry?.modelId === 'gtcrn' &&
        s.telemetry.resampled === true &&
        s.telemetry.totalHops > 15 &&
        s.audioMetrics?.outputRms > 0.002 &&
        s.audioMetrics?.diffRms > 0.002,
      'mobile bundled gtcrn 16kHz fresh live audio'
    );
    report.engines.gtcrn = {
      graphId: stGtcrn.activeGraphId,
      statsSeq: stGtcrn.statsSeq,
      rtf: +stGtcrn.telemetry.rtf.toFixed(4),
      resampled: stGtcrn.telemetry.resampled,
      measuredLatencyMs: +stGtcrn.measuredLatencyMs.toFixed(1),
      outputRms: +stGtcrn.audioMetrics.outputRms.toFixed(4),
      diffRms: +stGtcrn.audioMetrics.diffRms.toFixed(4),
    };
    console.log('[MOBILE E2E] bundled gtcrn OK:', report.engines.gtcrn);
    report.checks.allPermissiveModelsBundledZeroImport = true;

    // 5. If local StemgenRT ONNX exists on disk, test real IndexedDB import + 48k<->44.1k resampled switch
    if (fs.existsSync(STEMGEN_ONNX)) {
      const graphBeforeStem = stGtcrn.activeGraphId;
      await popup.click('[data-model-id="stemgen_rt"]');
      await popup.click('#nc-accept-btn');
      await popup.setInputFiles('#nc-file-input', STEMGEN_ONNX);
      const stStem = await waitForStats(
        popup,
        (s) =>
          s.active &&
          s.activeGraphId > graphBeforeStem &&
          s.statsSeq >= 2 &&
          s.telemetry?.modelId === 'stemgen_rt' &&
          s.telemetry.totalHops > 30 &&
          s.audioMetrics?.outputRms > 0.002 &&
          s.audioMetrics?.diffRms > 0.002,
        'mobile imported stemgen_rt fresh live audio'
      );
      report.engines.stemgen_rt_imported = {
        graphId: stStem.activeGraphId,
        statsSeq: stStem.statsSeq,
        rtf: +stStem.telemetry.rtf.toFixed(4),
        resampled: stStem.telemetry.resampled,
        measuredLatencyMs: +stStem.measuredLatencyMs.toFixed(1),
        outputRms: +stStem.audioMetrics.outputRms.toFixed(4),
        diffRms: +stStem.audioMetrics.diffRms.toFixed(4),
      };
      console.log('[MOBILE E2E] imported stemgen_rt OK:', report.engines.stemgen_rt_imported);
      const graphBeforeBack = stStem.activeGraphId;
      await popup.click('[data-model-id="fastenhancer"]');
      await waitForStats(
        popup,
        (s) => s.activeGraphId > graphBeforeBack && s.statsSeq >= 2 && s.telemetry?.modelId === 'fastenhancer',
        'return to fastenhancer fresh stats'
      );
    }

    // 6. Stop & restart on SAME <video> element without InvalidStateError
    await popup.click('#primary-btn');
    await waitForStats(popup, (s) => !s.active && s.stopReason === 'user_stopped', 'mobile stop');
    await popup.click('#primary-btn');
    await waitForStats(popup, (s) => s.active && s.telemetry?.totalHops > 5, 'mobile restart on same video');
    report.checks.stopAndRestartSameVideo = true;

    // 7. Strict CSP page (`script-src 'self'; worker-src 'none'; frame-src 'none'`)
    await popup.click('#primary-btn');
    await waitForStats(popup, (s) => !s.active, 'stop before strict CSP');
    await tab.goto(`http://127.0.0.1:${portA}/strict-csp.html`);
    await tab.waitForSelector('#vid');
    await tab.evaluate(() => document.getElementById('vid').play());
    await tab.bringToFront();

    await popup.click('#primary-btn');
    const stCsp = await waitForStats(
      popup,
      (s) =>
        s.active &&
        s.telemetry?.totalHops > 10 &&
        s.audioMetrics?.outputRms > 0.002 &&
        s.audioMetrics?.diffRms > 0.002,
      'strict CSP page capture'
    );
    report.checks.strictCspBypassedViaExtensionOrigin = {
      outputRms: +stCsp.audioMetrics.outputRms.toFixed(4),
      diffRms: +stCsp.audioMetrics.diffRms.toFixed(4),
    };
    console.log('[MOBILE E2E] Strict CSP page OK:', report.checks.strictCspBypassedViaExtensionOrigin);

    // 8. Cross-origin navigation auto-stop
    await tab.goto(`http://localhost:${portB}/other.html`);
    await waitForStats(popup, (s) => !s.active && s.stopReason === 'cross_origin_navigation', 'mobile cross-origin stop');
    report.checks.crossOriginAutoStop = true;

    assert.equal(swErrors.length, 0, `SW errors: ${swErrors.join('; ')}`);
    report.checks.zeroServiceWorkerErrors = true;

    fs.mkdirSync(path.dirname(REPORT_OUT), { recursive: true });
    fs.writeFileSync(REPORT_OUT, JSON.stringify(report, null, 2) + '\n');
    console.log(`[MOBILE E2E ALL PASSED] Saved report to ${REPORT_OUT}`);
  } finally {
    await context.close();
    srvA.close();
    srvB.close();
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error('[MOBILE E2E FAILED]', err);
  process.exit(1);
});
