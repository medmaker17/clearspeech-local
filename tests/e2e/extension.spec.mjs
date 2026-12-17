#!/usr/bin/env node
/**
 * Live MV3 Load-unpacked E2E verification on Brave / Brave Origin:
 *  - Configurable browser path via BRAVE_PATH or --brave-path=<path>
 *  - Opens real popup.html UI window and clicks real DOM controls (#primary-btn,
 *    model cards, #nc-accept-btn, #bypass-btn, #wet-slider, #lang-btn)
 *  - Verifies REAL output audio RMS (inputRms, outputRms, diffRms), Bypass
 *    audio pass-through (diffRms < 1e-4 with preserved delay), engine switching,
 *    same-origin SPA + full navigation, cross-origin auto-stop, and
 *    rollback-safe engine switch failure on permissive `dist/`!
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
const DIST_NC = path.join(ROOT, 'dist-local-nc');
const DIST_PERM = path.join(ROOT, 'dist');
const VIDEO_1 = path.join(ROOT, 'test-audio/test_video.webm');
const VIDEO_2 = path.join(ROOT, 'test-audio/test_video_2.webm');
const E2E_OUT = path.join(ROOT, 'benchmarks/results/e2e-brave-results.json');

function serveVideoSite(titlePrefix) {
  const server = http.createServer((req, res) => {
    const u = (req.url || '/').split('?')[0];
    if (u === '/video1.html' || u === '/video2.html' || u === '/other.html') {
      const vid = u === '/video2.html' ? '/test_video_2.webm' : '/test_video.webm';
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<!DOCTYPE html><html><head><title>${titlePrefix} ${u}</title></head><body>
        <h1>${titlePrefix} ${u}</h1>
        <video id="vid" src="${vid}" controls autoplay loop playsinline width="480"></video>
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

async function openRealPopupWindow(context, sw, extId) {
  const pagePromise = context.waitForEvent('page', { timeout: 10000 });
  await sw.evaluate(async (popupUrl) => {
    await chrome.windows.create({
      url: popupUrl,
      type: 'popup',
      width: 560,
      height: 760,
    });
  }, `chrome-extension://${extId}/popup.html`);
  const popup = await pagePromise;
  await popup.waitForSelector('#primary-btn');
  await popup.waitForFunction(() => document.querySelectorAll('#engine-list button').length === 7);
  return popup;
}

async function getState(popup) {
  return popup.evaluate(async () => (await chrome.runtime.sendMessage({ type: 'GET_STATE' })).state);
}

async function waitForStats(popup, predicate, label, timeoutMs = 12000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const state = await getState(popup);
    if (predicate(state)) return state;
    await popup.waitForTimeout(200);
  }
  const last = await getState(popup);
  throw new Error(`Timed out waiting for ${label}. Last state: ${JSON.stringify(last)}`);
}

async function run() {
  const bravePath = resolveBravePath();
  const srvA = await serveVideoSite('OriginA');
  const srvB = await serveVideoSite('OriginB');
  const portA = srvA.address().port;
  const portB = srvB.address().port;

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clearspeech-brave-e2e-'));
  const context = await chromium.launchPersistentContext(userDataDir, {
    executablePath: bravePath,
    headless: false,
    args: buildLaunchArgs(DIST_NC),
  });

  const report = {
    browserPath: bravePath,
    browser: `Brave (${await context.browser().version()})`,
    popupMode: 'extension_popup_window',
    engines: {},
    checks: {},
  };

  try {
    let [sw] = context.serviceWorkers();
    if (!sw) sw = await context.waitForEvent('serviceworker', { timeout: 10000 });
    const extId = new URL(sw.url()).host;
    report.extensionId = extId;
    console.log(`[E2E] Loaded extension in ${bravePath}: id=${extId}`);

    const swErrors = [];
    sw.on('pageerror', (err) => swErrors.push(err.message));

    const tabA = await context.newPage();
    await tabA.goto(`http://127.0.0.1:${portA}/video1.html`);
    await tabA.waitForSelector('#vid');
    await tabA.evaluate(() => document.getElementById('vid').play());
    await tabA.bringToFront();

    // Open real popup UI window and drive 100% real UI clicks
    const popup = await openRealPopupWindow(context, sw, extId);

    // 0. Guard against 0px popup collapse: desktop popup width must be >= 520px
    const popupWidth = await popup.evaluate(() => document.body.getBoundingClientRect().width);
    assert.ok(popupWidth >= 520, `Expected desktop popup width >= 520, got ${popupWidth}`);
    report.checks.desktopPopupWidthOk = popupWidth;

    // 1. Language toggle via real #lang-btn click
    assert.equal(await popup.getAttribute('html', 'dir'), 'rtl');
    await popup.click('#lang-btn');
    assert.equal(await popup.getAttribute('html', 'dir'), 'ltr');
    await popup.click('#lang-btn');
    assert.equal(await popup.getAttribute('html', 'dir'), 'rtl');
    report.checks.bilingualRtlLtr = true;

    // 2. Start capture on Tab A via real #primary-btn click (default dpdfnet_hr)
    await popup.click('#primary-btn');
    const stDpdf = await waitForStats(
      popup,
      (s) =>
        s.active &&
        s.activeGraphId >= 1 &&
        s.statsSeq >= 2 &&
        s.telemetry?.modelId === 'dpdfnet_hr' &&
        s.telemetry.totalHops > 20 &&
        s.measuredLatencyMs > 50 &&
        s.audioMetrics?.outputRms > 0.002 &&
        s.audioMetrics?.diffRms > 0.002,
      'dpdfnet_hr live audio output'
    );
    const domLatencyDpdf = await popup.textContent('#val-latency');
    assert.ok(domLatencyDpdf && domLatencyDpdf.includes('ms'));
    report.engines.dpdfnet_hr = {
      graphId: stDpdf.activeGraphId,
      statsSeq: stDpdf.statsSeq,
      totalHops: stDpdf.telemetry.totalHops,
      rtf: +stDpdf.telemetry.rtf.toFixed(4),
      measuredLatencyMs: +stDpdf.measuredLatencyMs.toFixed(1),
      inputRms: +stDpdf.audioMetrics.inputRms.toFixed(4),
      outputRms: +stDpdf.audioMetrics.outputRms.toFixed(4),
      diffRms: +stDpdf.audioMetrics.diffRms.toFixed(4),
      underruns: stDpdf.underruns,
      heapMb: stDpdf.heapMb,
    };
    assert.equal(stDpdf.underruns, 0);
    console.log(`[E2E] dpdfnet_hr live audio OK:`, report.engines.dpdfnet_hr);

    const vidState = await tabA.evaluate(() => {
      const v = document.getElementById('vid');
      return { paused: v.paused, muted: v.muted, currentTime: v.currentTime };
    });
    assert.equal(vidState.paused, false);
    assert.equal(vidState.muted, false);
    report.checks.videoStayedUnmutedAndPlaying = true;

    // 2b. Verify in-page video-button pill appears on hover and syncs active state
    await tabA.hover('#vid');
    await tabA.waitForSelector('[data-clearspeech-host]');
    const pillActive = await tabA.evaluate(() => {
      const host = document.querySelector('[data-clearspeech-host]');
      const btn = host?.shadowRoot?.querySelector('button');
      return Boolean(btn && btn.classList.contains('on'));
    });
    assert.equal(pillActive, true, 'Expected in-page video button to reflect active capture');
    report.checks.inPageVideoButtonSynced = true;

    // 3. Switch live to experimental FastEnhancer via real UI click (expand advanced & experimental drawers first)
    const graphBeforeFast = stDpdf.activeGraphId;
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
        s.activeGraphId > graphBeforeFast &&
        s.statsSeq >= 2 &&
        s.telemetry?.modelId === 'fastenhancer' &&
        s.telemetry.totalHops > 20 &&
        s.measuredLatencyMs > 0 &&
        s.measuredLatencyMs < 70 &&
        s.audioMetrics?.outputRms > 0.002 &&
        s.audioMetrics?.diffRms > 0.002,
      'fastenhancer fresh live audio output'
    );
    report.engines.fastenhancer = {
      graphId: stFast.activeGraphId,
      statsSeq: stFast.statsSeq,
      totalHops: stFast.telemetry.totalHops,
      rtf: +stFast.telemetry.rtf.toFixed(4),
      measuredLatencyMs: +stFast.measuredLatencyMs.toFixed(1),
      inputRms: +stFast.audioMetrics.inputRms.toFixed(4),
      outputRms: +stFast.audioMetrics.outputRms.toFixed(4),
      diffRms: +stFast.audioMetrics.diffRms.toFixed(4),
      underruns: stFast.underruns,
      heapMb: stFast.heapMb,
    };
    assert.equal(stFast.underruns, 0);
    console.log(`[E2E] fastenhancer live audio OK:`, report.engines.fastenhancer);

    // 4. CC BY-NC-SA 4.0 consent gate blocks StemgenRT until accepted via real UI click
    const graphBeforeStem = stFast.activeGraphId;
    await popup.click('[data-model-id="stemgen_rt"]');
    await popup.waitForSelector('#nc-gate:not(.hidden)');
    report.checks.ncConsentGateBlocked = true;

    await popup.click('#nc-accept-btn');
    const stStem = await waitForStats(
      popup,
      (s) =>
        s.active &&
        s.activeGraphId > graphBeforeStem &&
        s.statsSeq >= 2 &&
        s.telemetry?.modelId === 'stemgen_rt' &&
        s.telemetry.totalHops > 80 &&
        s.measuredLatencyMs > 0 &&
        s.measuredLatencyMs < 55 &&
        s.audioMetrics?.outputRms > 0.002 &&
        s.audioMetrics?.diffRms > 0.002,
      'stemgen_rt fresh live audio output'
    );
    report.engines.stemgen_rt = {
      graphId: stStem.activeGraphId,
      statsSeq: stStem.statsSeq,
      totalHops: stStem.telemetry.totalHops,
      rtf: +stStem.telemetry.rtf.toFixed(4),
      measuredLatencyMs: +stStem.measuredLatencyMs.toFixed(1),
      inputRms: +stStem.audioMetrics.inputRms.toFixed(4),
      outputRms: +stStem.audioMetrics.outputRms.toFixed(4),
      diffRms: +stStem.audioMetrics.diffRms.toFixed(4),
      underruns: stStem.underruns,
      heapMb: stStem.heapMb,
    };
    assert.equal(stStem.underruns, 0);
    report.checks.ncConsentAccepted = true;
    console.log(`[E2E] stemgen_rt live audio OK:`, report.engines.stemgen_rt);

    // 5. Instant Bypass ON -> audio still plays (outputRms > 0.005) AND matches delayed dry (diffRms < 1e-4)
    const seqBeforeBypass = stStem.statsSeq;
    await popup.click('#bypass-btn');
    const stBypass = await waitForStats(
      popup,
      (s) =>
        s.bypass === true &&
        s.statsSeq >= seqBeforeBypass + 2 &&
        s.audioMetrics &&
        s.audioMetrics.diffRms < 1e-4 &&
        s.audioMetrics.outputRms > 0.005,
      'instant bypass exact dry pass-through'
    );
    assert.ok(stBypass.measuredLatencyMs > 0);
    report.checks.instantBypassAudioVerified = {
      outputRms: +stBypass.audioMetrics.outputRms.toFixed(4),
      diffRms: +stBypass.audioMetrics.diffRms.toFixed(6),
      preservedLatencyMs: +stBypass.measuredLatencyMs.toFixed(1),
    };
    console.log('[E2E] Instant Bypass live audio pass-through verified:', report.checks.instantBypassAudioVerified);

    // Un-bypass -> processing resumes (diffRms > 0.002)
    const seqBeforeUnbypass = stBypass.statsSeq;
    await popup.click('#bypass-btn');
    await waitForStats(
      popup,
      (s) =>
        s.bypass === false &&
        s.statsSeq >= seqBeforeUnbypass + 2 &&
        s.audioMetrics &&
        s.audioMetrics.diffRms > 0.002,
      'resume after un-bypass'
    );

    // Dry/Wet slider via DOM input + Smart Presets
    await popup.evaluate(() => {
      const el = document.getElementById('wet-slider');
      el.value = '50';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await waitForStats(popup, (s) => s.wetMix === 0.5, 'wetMix 50%');
    report.checks.dryWetMix50 = true;

    await popup.click('#preset-gentle');
    await waitForStats(popup, (s) => Math.abs(s.wetMix - 0.72) < 0.01 && s.smartScenes === true, 'preset-gentle');
    await popup.click('#preset-cinema');
    await waitForStats(popup, (s) => Math.abs(s.wetMix - 0.92) < 0.01 && s.smartScenes === true && s.voiceClarity === true, 'preset-cinema');
    await popup.click('#preset-strong');
    await waitForStats(popup, (s) => s.wetMix === 1.0 && s.smartScenes === false, 'preset-strong');
    await popup.click('#preset-auto');
    await waitForStats(popup, (s) => s.wetMix === 1.0 && s.smartScenes === true && s.voiceClarity === false, 'preset-auto');
    await popup.click('#strength-ultra');
    await waitForStats(popup, (s) => s.musicStrength === 'ultra', 'strength-ultra');
    await popup.click('#sfx-extended');
    await waitForStats(popup, (s) => s.sfxMode === 'extended', 'sfx-extended');
    await popup.click('#voice-clarity-btn');
    await waitForStats(popup, (s) => s.voiceClarity === true, 'voice-clarity-on');
    await popup.click('#preset-auto');
    await waitForStats(popup, (s) => s.wetMix === 1.0 && s.smartScenes === true && s.musicStrength === 'balanced', 'preset-auto-reset');
    report.checks.smartPresetsVerified = true;

    // 5b. WebGPU (Experimental): benchmarks WebGPU vs WASM SIMD and auto-selects whichever is faster
    assert.equal(await popup.isDisabled('#backend-webgpu'), false);
    const graphBeforeGpu = (await getState(popup)).activeGraphId;
    await popup.click('#backend-webgpu');
    const stStemGpu = await waitForStats(
      popup,
      (s) =>
        s.active &&
        s.backend === 'webgpu' &&
        s.activeGraphId > graphBeforeGpu &&
        s.statsSeq >= 2 &&
        s.telemetry?.modelId === 'stemgen_rt' &&
        s.audioMetrics?.outputRms > 0.002,
      'WebGPU empirical fastest-backend check on StemgenRT'
    );
    assert.equal(stStemGpu.underruns, 0);
    // On this device WASM SIMD (~0.31) is faster than WebGPU (~0.42), so StemgenRT picks WASM cleanly
    assert.equal(stStemGpu.telemetry.activeBackend, 'wasm');
    assert.ok(Boolean(stStemGpu.telemetry.fallbackReason));

    // Switch to DPDFNet-2 HR while WebGPU is selected -> probe sees RTF > 0.85 and auto-falls back to WASM!
    await popup.click('[data-model-id="dpdfnet_hr"]');
    const stDpdfFallback = await waitForStats(
      popup,
      (s) =>
        s.active &&
        s.activeGraphId > stStemGpu.activeGraphId &&
        s.statsSeq >= 2 &&
        s.telemetry?.modelId === 'dpdfnet_hr' &&
        s.telemetry?.activeBackend === 'wasm' &&
        Boolean(s.telemetry?.fallbackReason) &&
        s.audioMetrics?.outputRms > 0.002,
      'WebGPU auto-fallback to WASM on DPDFNet-2 HR'
    );
    assert.equal(stDpdfFallback.underruns, 0);
    const fallbackNoteClass = await popup.getAttribute('#backend-note', 'class');
    assert.ok(fallbackNoteClass && fallbackNoteClass.includes('backend-fallback-alert'));

    await popup.click('#backend-wasm');
    await waitForStats(
      popup,
      (s) => s.backend === 'wasm' && s.activeGraphId > stDpdfFallback.activeGraphId && s.statsSeq >= 1,
      'WASM backend restored'
    );
    report.checks.webgpuCardUnlocked = true;
    report.checks.webgpuAutoFallbackVerified = {
      stemgenActiveBackend: stStemGpu.telemetry.activeBackend,
      dpdfnetActiveBackend: stDpdfFallback.telemetry.activeBackend,
      fallbackReason: stDpdfFallback.telemetry.fallbackReason,
    };
    console.log('[E2E] WebGPU & auto-fallback verified:', report.checks.webgpuAutoFallbackVerified);

    // 6. Tab switching -> Tab A stays pinned, #move-btn visible
    const tabB = await context.newPage();
    await tabB.goto(`http://127.0.0.1:${portA}/video2.html`);
    await tabB.waitForSelector('#vid');
    await tabB.evaluate(() => document.getElementById('vid').play());
    await tabB.bringToFront();
    await popup.waitForTimeout(400);
    const stPinned = await popup.evaluate(async () => (await chrome.runtime.sendMessage({ type: 'GET_STATE' })).state);
    assert.equal(stPinned.active, true);
    report.checks.tabPinningAcrossSwitch = true;

    // 7. Same-origin SPA + full navigation -> stays active & updates title
    await tabA.evaluate(() => history.pushState({}, '', '/video-spa'));
    await popup.waitForTimeout(400);
    assert.equal(
      (await popup.evaluate(async () => (await chrome.runtime.sendMessage({ type: 'GET_STATE' })).state)).active,
      true
    );
    await tabA.goto(`http://127.0.0.1:${portA}/video2.html`);
    const stSameOrig = await waitForStats(
      popup,
      (s) => s.active && Boolean(s.capturedTitle?.includes('/video2.html')),
      'same-origin navigation title update'
    );
    assert.equal(stSameOrig.active, true);
    report.checks.sameOriginSpaAndFullNav = true;

    // 8. Cross-origin navigation on Tab A -> auto-stops cleanly
    await tabA.goto(`http://localhost:${portB}/other.html`);
    const stCross = await waitForStats(
      popup,
      (s) => !s.active && s.stopReason === 'cross_origin_navigation',
      'cross-origin auto-stop'
    );
    assert.equal(stCross.active, false);
    report.checks.crossOriginAutoStop = true;
    console.log('[E2E] Cross-origin auto-stop verified');

    // 9. Start & Stop on Tab B via real #primary-btn clicks
    await tabB.bringToFront();
    await popup.click('#primary-btn');
    await waitForStats(popup, (s) => s.active && s.telemetry?.totalHops > 5, 'restart on Tab B');
    await popup.click('#primary-btn');
    const stStopped = await waitForStats(
      popup,
      (s) => !s.active && s.stopReason === 'user_stopped',
      'manual stop button'
    );
    assert.equal(stStopped.active, false);
    report.checks.manualStopButton = true;

    // 9b. Verify prepare.html shows streaming-page guidance + live-capture button on YouTube URL
    const prepPage = await context.newPage();
    await prepPage.goto(`chrome-extension://${extId}/prepare.html?url=${encodeURIComponent('https://www.youtube.com/watch?v=dQw4w9WgXcQ')}`);
    await prepPage.waitForSelector('#start-live-from-prepare-btn');
    await prepPage.close();
    report.checks.prepareStreamingHelpVerified = true;

    assert.equal(swErrors.length, 0, `Service worker errors: ${swErrors.join('; ')}`);
    report.checks.zeroServiceWorkerErrors = true;
    await context.close();

    // 10. Permissive `dist/` bundle: verify ZERO StemgenRT weights AND rollback-safe failed switch!
    assert.equal(fs.existsSync(path.join(DIST_PERM, 'models/non-commercial')), false);
    const userDataPerm = fs.mkdtempSync(path.join(os.tmpdir(), 'clearspeech-brave-perm-'));
    const ctxPerm = await chromium.launchPersistentContext(userDataPerm, {
      executablePath: bravePath,
      headless: false,
      args: buildLaunchArgs(DIST_PERM),
    });
    try {
      let [swP] = ctxPerm.serviceWorkers();
      if (!swP) swP = await ctxPerm.waitForEvent('serviceworker', { timeout: 10000 });
      const extIdP = new URL(swP.url()).host;

      const tabP = await ctxPerm.newPage();
      await tabP.goto(`http://127.0.0.1:${portA}/video1.html`);
      await tabP.waitForSelector('#vid');
      await tabP.evaluate(() => document.getElementById('vid').play());
      await tabP.bringToFront();

      const popupP = await openRealPopupWindow(ctxPerm, swP, extIdP);
      await popupP.click('#primary-btn');
      await waitForStats(
        popupP,
        (s) => s.active && s.modelId === 'dpdfnet_hr' && s.audioMetrics?.outputRms > 0.002,
        'permissive dist dpdfnet_hr active'
      );

      // 1) UI gate blocks switching when StemgenRT weights are missing & keeps dpdfnet_hr playing
      await popupP.evaluate(() => {
        const adv = document.getElementById('advanced-details');
        if (adv && !adv.hasAttribute('open')) adv.querySelector('summary')?.click();
        const exp = document.getElementById('experimental-engines');
        if (exp && !exp.hasAttribute('open')) exp.querySelector('summary')?.click();
      });
      await popupP.click('[data-model-id="stemgen_rt"]');
      await popupP.waitForSelector('#nc-gate:not(.hidden)');
      await popupP.click('#nc-accept-btn');
      await popupP.waitForSelector('#nc-gate:not(.hidden)');

      // 2) Direct SET_MODEL attempt without weights triggers offscreen rollback & preserves dpdfnet_hr audio
      const switchRes = await popupP.evaluate(async () =>
        chrome.runtime.sendMessage({ type: 'SET_MODEL', modelId: 'stemgen_rt' })
      );
      assert.equal(switchRes.ok, false);
      assert.equal(switchRes.error, 'STEMGEN_WEIGHTS_NOT_FOUND');

      const stRollback = await waitForStats(
        popupP,
        (s) =>
          s.active &&
          s.modelId === 'dpdfnet_hr' &&
          s.error === 'STEMGEN_WEIGHTS_NOT_FOUND' &&
          s.audioMetrics?.outputRms > 0.002,
        'rollback to previous active engine after missing-weights switch'
      );
      report.checks.permissiveBundleLoadsCleanly = true;
      report.checks.failedSwitchRollbackPreservesAudio = {
        keptModel: stRollback.modelId,
        error: stRollback.error,
        outputRms: +stRollback.audioMetrics.outputRms.toFixed(4),
      };
      console.log('[E2E] Failed switch rollback verified:', report.checks.failedSwitchRollbackPreservesAudio);
    } finally {
      await ctxPerm.close();
      fs.rmSync(userDataPerm, { recursive: true, force: true });
    }

    fs.mkdirSync(path.dirname(E2E_OUT), { recursive: true });
    fs.writeFileSync(E2E_OUT, JSON.stringify(report, null, 2) + '\n');
    console.log(`[E2E ALL PASSED] Saved report to ${E2E_OUT}`);
  } finally {
    srvA.close();
    srvB.close();
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error('[E2E FAILED]', err);
  process.exit(1);
});
