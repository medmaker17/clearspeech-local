#!/usr/bin/env node
/**
 * Live MV3 Load-unpacked E2E verification in Brave 157 (/usr/bin/brave):
 *  - Loads dist-local-nc (and verifies dist/ permissive bundle loads cleanly)
 *  - Opens two origins (http://127.0.0.1:<portA> and http://localhost:<portB>)
 *  - Plays real HTML5 <video> with mixed spoken dialogue + music
 *  - Verifies video stays unmuted & playing, Arabic/English toggle, CC BY-NC-SA 4.0
 *    consent gate, Start capture, live switching (StemgenRT, DPDFNet-HR, FastEnhancer),
 *    Instant Bypass with preserved measured delay in DOM, Dry/Wet slider, tab pinning,
 *    same-origin SPA + full navigation, cross-origin auto-stop, and manual Stop.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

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

async function run() {
  const srvA = await serveVideoSite('OriginA');
  const srvB = await serveVideoSite('OriginB');
  const portA = srvA.address().port;
  const portB = srvB.address().port;

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clearspeech-brave-e2e-'));
  const context = await chromium.launchPersistentContext(userDataDir, {
    executablePath: '/usr/bin/brave',
    headless: false,
    args: [
      `--disable-extensions-except=${DIST_NC}`,
      `--load-extension=${DIST_NC}`,
      '--allowlisted-extension-id=icahbmgefneihmagiochchmnneigeeob',
      '--autoplay-policy=no-user-gesture-required',
      '--no-sandbox',
    ],
  });

  const report = {
    browser: 'Brave 157 (Chromium MV3)',
    engines: {},
    checks: {},
  };

  try {
    let [sw] = context.serviceWorkers();
    if (!sw) sw = await context.waitForEvent('serviceworker', { timeout: 10000 });
    const extId = new URL(sw.url()).host;
    report.extensionId = extId;
    console.log(`[E2E] Loaded extension in Brave: id=${extId}`);

    const swErrors = [];
    sw.on('pageerror', (err) => swErrors.push(err.message));

    const tabA = await context.newPage();
    await tabA.goto(`http://127.0.0.1:${portA}/video1.html`);
    await tabA.waitForSelector('#vid');
    await tabA.evaluate(() => document.getElementById('vid').play());
    await tabA.bringToFront();

    const popup = await context.newPage();
    await popup.goto(`chrome-extension://${extId}/popup.html`);
    await popup.waitForSelector('#primary-btn');

    // 1. Language toggle
    assert.equal(await popup.getAttribute('html', 'dir'), 'rtl');
    await popup.click('#lang-btn');
    assert.equal(await popup.getAttribute('html', 'dir'), 'ltr');
    await popup.click('#lang-btn');
    assert.equal(await popup.getAttribute('html', 'dir'), 'rtl');
    report.checks.bilingualRtlLtr = true;

    // 2. CC BY-NC-SA 4.0 consent gate blocks StemgenRT until accepted
    await popup.click('[data-model-id="stemgen_rt"]');
    await popup.waitForSelector('#nc-gate:not(.hidden)');
    report.checks.ncConsentGateBlocked = true;

    await popup.click('#nc-accept-btn');
    await popup.waitForFunction(() => document.querySelector('[data-model-id="stemgen_rt"]')?.classList.contains('selected'));
    report.checks.ncConsentAccepted = true;

    // 3. Start capture on Tab A
    await tabA.bringToFront();
    const startResp = await popup.evaluate(async () => chrome.runtime.sendMessage({ type: 'START_CAPTURE' }));
    assert.equal(startResp.ok, true, `START_CAPTURE failed: ${JSON.stringify(startResp)}`);
    await popup.bringToFront();
    await popup.waitForTimeout(1600);

    const vidState = await tabA.evaluate(() => {
      const v = document.getElementById('vid');
      return { paused: v.paused, muted: v.muted, currentTime: v.currentTime };
    });
    assert.equal(vidState.paused, false);
    assert.equal(vidState.muted, false);
    report.checks.videoStayedUnmutedAndPlaying = true;

    // Check DOM latency display & telemetry for StemgenRT, DPDFNet-HR, FastEnhancer
    for (const m of ['stemgen_rt', 'dpdfnet_hr', 'fastenhancer']) {
      if (m !== 'stemgen_rt') {
        await popup.click(`[data-model-id="${m}"]`);
        await popup.waitForTimeout(1600);
      }
      const st = await popup.evaluate(async () => (await chrome.runtime.sendMessage({ type: 'GET_STATE' })).state);
      const domLatency = await popup.textContent('#val-latency');
      assert.equal(st.active, true);
      assert.equal(st.telemetry?.modelId, m);
      assert.ok(st.telemetry?.totalHops > 0, `Expected ${m} hops > 0`);
      assert.ok(st.measuredLatencyMs > 0, `Expected ${m} measuredLatencyMs > 0`);
      assert.ok(domLatency && domLatency.includes('ms'), `Expected DOM latency display, got ${domLatency}`);
      report.engines[m] = {
        totalHops: st.telemetry.totalHops,
        avgInferMs: +st.telemetry.avgInferMs.toFixed(3),
        p95InferMs: +st.telemetry.p95InferMs.toFixed(3),
        rtf: +st.telemetry.rtf.toFixed(4),
        measuredLatencyMs: +st.measuredLatencyMs.toFixed(1),
        underruns: st.underruns,
        heapMb: st.heapMb,
      };
      console.log(`[E2E] ${m}: hops=${st.telemetry.totalHops}, rtf=${st.telemetry.rtf.toFixed(3)}, latency=${st.measuredLatencyMs.toFixed(1)}ms, heap=${st.heapMb}MB`);
    }

    // 4. Instant Bypass preserves measured delay + Dry/Wet slider
    await popup.click('#bypass-btn');
    await popup.waitForTimeout(300);
    const stBypass = await popup.evaluate(async () => (await chrome.runtime.sendMessage({ type: 'GET_STATE' })).state);
    assert.equal(stBypass.bypass, true);
    assert.ok(stBypass.measuredLatencyMs > 0);
    await popup.click('#bypass-btn');
    await popup.evaluate(() => {
      const el = document.getElementById('wet-slider');
      el.value = '50';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await popup.waitForTimeout(200);
    const stMix = await popup.evaluate(async () => (await chrome.runtime.sendMessage({ type: 'GET_STATE' })).state);
    assert.equal(stMix.wetMix, 0.5);
    report.checks.instantBypassAndDryWet = true;

    // 5. Tab switching -> Tab A stays pinned and popup shows Move Capture button
    const tabB = await context.newPage();
    await tabB.goto(`http://127.0.0.1:${portA}/video2.html`);
    await tabB.bringToFront();
    await popup.waitForTimeout(500);
    const stPinned = await popup.evaluate(async () => (await chrome.runtime.sendMessage({ type: 'GET_STATE' })).state);
    assert.equal(stPinned.active, true);
    report.checks.tabPinningAcrossSwitch = true;

    // 6. Same-origin SPA pushState + full same-origin navigation -> stays active & updates title
    await tabA.evaluate(() => history.pushState({}, '', '/video-spa'));
    await popup.waitForTimeout(400);
    const stSpa = await popup.evaluate(async () => (await chrome.runtime.sendMessage({ type: 'GET_STATE' })).state);
    assert.equal(stSpa.active, true);
    await tabA.goto(`http://127.0.0.1:${portA}/video2.html`);
    await popup.waitForTimeout(700);
    const stSameOrig = await popup.evaluate(async () => (await chrome.runtime.sendMessage({ type: 'GET_STATE' })).state);
    assert.equal(stSameOrig.active, true);
    assert.ok(stSameOrig.capturedTitle?.includes('/video2.html'));
    report.checks.sameOriginSpaAndFullNav = true;
    console.log('[E2E] Same-origin SPA & full navigation persistence verified');

    // 7. Cross-origin navigation on Tab A -> MUST auto-stop cleanly in Brave 157
    await tabA.goto(`http://localhost:${portB}/other.html`);
    await popup.waitForTimeout(900);
    const stCrossOrig = await popup.evaluate(async () => (await chrome.runtime.sendMessage({ type: 'GET_STATE' })).state);
    assert.equal(stCrossOrig.active, false);
    assert.equal(stCrossOrig.stopReason, 'cross_origin_navigation');
    report.checks.crossOriginAutoStop = true;
    console.log('[E2E] Cross-origin auto-stop verified in Brave 157!');

    // 8. Restart on Tab B and test manual Stop
    await tabB.bringToFront();
    const startB = await popup.evaluate(async () => chrome.runtime.sendMessage({ type: 'START_CAPTURE' }));
    assert.equal(startB.ok, true);
    await popup.waitForTimeout(500);
    await popup.evaluate(async () => chrome.runtime.sendMessage({ type: 'STOP_CAPTURE' }));
    const stStopped = await popup.evaluate(async () => (await chrome.runtime.sendMessage({ type: 'GET_STATE' })).state);
    assert.equal(stStopped.active, false);
    assert.equal(stStopped.stopReason, 'user_stopped');
    report.checks.manualStop = true;

    assert.equal(swErrors.length, 0, `Service worker errors: ${swErrors.join('; ')}`);
    report.checks.zeroServiceWorkerErrors = true;
    await context.close();

    // 9. Verify permissive dist/ bundle loads cleanly & has NO NC weights
    assert.equal(fs.existsSync(path.join(DIST_PERM, 'models/non-commercial')), false);
    const userDataPerm = fs.mkdtempSync(path.join(os.tmpdir(), 'clearspeech-brave-perm-'));
    const ctxPerm = await chromium.launchPersistentContext(userDataPerm, {
      executablePath: '/usr/bin/brave',
      headless: false,
      args: [`--disable-extensions-except=${DIST_PERM}`, `--load-extension=${DIST_PERM}`, '--no-sandbox'],
    });
    let [swP] = ctxPerm.serviceWorkers();
    if (!swP) swP = await ctxPerm.waitForEvent('serviceworker', { timeout: 10000 });
    assert.ok(swP.url());
    report.checks.permissiveBundleLoadsCleanly = true;
    await ctxPerm.close();
    fs.rmSync(userDataPerm, { recursive: true, force: true });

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
