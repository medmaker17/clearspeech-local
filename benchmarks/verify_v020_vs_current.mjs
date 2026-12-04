#!/usr/bin/env node
/**
 * Comprehensive Brave Origin verification:
 *   Test A: StemgenRT multi-run real-time stability (5x 44.1 kHz + 5x 48 kHz)
 *   Test B: DPDFNet-2 HR A/V lip-sync latency measurement on /tmp/av_sync_test.webm
 *   Test C: Direct v0.2.0 vs Modified real-time AudioWorklet+Worker pipeline comparison
 *           on the exact same audio clips (saving WAVs to /tmp/clearspeech-compare/)
 */
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { resolveBravePath } from '../scripts/resolve-brave.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_CUR = path.join(ROOT, 'dist-local-nc');
const DIST_V020 = '/tmp/clearspeech-v020/dist-local-nc';
const CMP_DIR = '/tmp/clearspeech-compare';
const AV_WEBM = '/tmp/av_sync_test.webm';
const OUT_JSON = path.join(ROOT, 'benchmarks/results/v020-vs-current.json');

fs.mkdirSync(CMP_DIR, { recursive: true });

function computeUnpackedExtId(extDir) {
  const hash = crypto.createHash('sha256').update(path.resolve(extDir)).digest();
  let id = '';
  for (let i = 0; i < 16; i++) {
    id += String.fromCharCode(97 + ((hash[i] >> 4) & 0xf));
    id += String.fromCharCode(97 + (hash[i] & 0xf));
  }
  return id;
}

function encodeWavStereo(left, right, sampleRate) {
  const n = Math.min(left.length, right.length);
  const buf = Buffer.alloc(44 + n * 4);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + n * 4, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(2, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 4, 28);
  buf.writeUInt16LE(4, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(n * 4, 40);
  let off = 44;
  for (let i = 0; i < n; i++) {
    const l = Math.max(-1, Math.min(1, left[i]));
    const r = Math.max(-1, Math.min(1, right[i]));
    buf.writeInt16LE(Math.round(l * 32767), off);
    buf.writeInt16LE(Math.round(r * 32767), off + 2);
    off += 4;
  }
  return buf;
}

function startHarnessServer() {
  const server = http.createServer((req, res) => {
    const u = (req.url || '/').split('?')[0];
    if (u === '/harness.html') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<!DOCTYPE html><html><body><script type="module">
        window.decodeWavStereo = function(buf) {
          const dv = new DataView(buf);
          let off = 12, channels = 2, sampleRate = 48000, bits = 16, fmt = 1, dataStart = 44, dataLen = buf.byteLength - 44;
          while (off + 8 <= buf.byteLength) {
            const id = String.fromCharCode(dv.getUint8(off), dv.getUint8(off+1), dv.getUint8(off+2), dv.getUint8(off+3));
            const sz = dv.getUint32(off + 4, true);
            if (id === 'fmt ') {
              fmt = dv.getUint16(off + 8, true);
              channels = dv.getUint16(off + 10, true);
              sampleRate = dv.getUint32(off + 12, true);
              bits = dv.getUint16(off + 22, true);
            } else if (id === 'data') { dataStart = off + 8; dataLen = sz; break; }
            off += 8 + sz + (sz & 1);
          }
          const bps = bits / 8;
          const frames = Math.floor(dataLen / (channels * bps));
          const left = new Float32Array(frames);
          const right = new Float32Array(frames);
          let p = dataStart;
          for (let i = 0; i < frames; i++) {
            for (let c = 0; c < channels; c++) {
              const v = fmt === 3 ? dv.getFloat32(p, true) : dv.getInt16(p, true) / 32768.0;
              if (c === 0) left[i] = v; else if (c === 1) right[i] = v;
              p += bps;
            }
            if (channels === 1) right[i] = left[i];
          }
          return { left, right, sampleRate, frames };
        };

        window.runRealtimePipeline = async function({ basePrefix, modelId, backend, modelPath, metaPath, wavUrl, ctxSampleRate, workletHopSize, algorithmicDelaySamples, wetMix, durationSec }) {
          const modelBytes = await (await fetch(basePrefix + '/' + modelPath)).arrayBuffer();
          const meta = metaPath ? await (await fetch(basePrefix + '/' + metaPath)).json() : undefined;
          const wav = window.decodeWavStereo(await (await fetch(wavUrl)).arrayBuffer());

          const audioCtx = new AudioContext({ sampleRate: ctxSampleRate, latencyHint: 'interactive' });
          await audioCtx.audioWorklet.addModule(basePrefix + '/worklet/audio-bridge-processor.js');
          const tapCode = \`
            class TapRecorder extends AudioWorkletProcessor {
              constructor() { super(); this.chunksL = []; this.chunksR = []; this.port.onmessage = (e) => { if (e.data === 'FLUSH') this.port.postMessage({ l: this.chunksL, r: this.chunksR }); }; }
              process(inputs) {
                const inp = inputs[0];
                if (inp && inp[0]) {
                  this.chunksL.push(new Float32Array(inp[0]));
                  this.chunksR.push(new Float32Array(inp[1] || inp[0]));
                }
                return true;
              }
            }
            registerProcessor('tap-recorder', TapRecorder);
          \`;
          const tapUrl = URL.createObjectURL(new Blob([tapCode], { type: 'application/javascript' }));
          await audioCtx.audioWorklet.addModule(tapUrl);
          URL.revokeObjectURL(tapUrl);

          const worker = new Worker(basePrefix + '/worker/inference-worker.js', { type: 'module' });
          const ch = new MessageChannel();

          const readyTel = await new Promise((resolve, reject) => {
            const t = setTimeout(() => reject(new Error('INIT timeout')), 25000);
            worker.onerror = (e) => { clearTimeout(t); reject(new Error(e.message || 'Worker error')); };
            worker.onmessage = (ev) => {
              if (ev.data?.type === 'READY') { clearTimeout(t); resolve(ev.data.telemetry); }
              else if (ev.data?.type === 'ERROR') { clearTimeout(t); reject(new Error(ev.data.error)); }
            };
            worker.postMessage({
              type: 'INIT',
              modelId,
              backend,
              modelBytes,
              meta,
              contextSampleRate: audioCtx.sampleRate,
              workletHopSize,
              ortBaseUrl: location.origin + basePrefix + '/ort/',
              audioPort: ch.port1,
            }, [modelBytes, ch.port1]);
          });

          const effectiveDelay = readyTel?.effectiveAlgorithmicDelaySamples ?? algorithmicDelaySamples;
          const workletNode = new AudioWorkletNode(audioCtx, 'audio-bridge-processor', {
            numberOfInputs: 1,
            numberOfOutputs: 1,
            outputChannelCount: [2],
            channelCount: 2,
            channelCountMode: 'explicit',
            processorOptions: {
              hopSize: workletHopSize,
              algorithmicDelaySamples: effectiveDelay,
              bypass: false,
              wetMix,
            },
          });

          let latestStats = null;
          let latestTel = readyTel;
          workletNode.port.onmessage = (ev) => {
            if (ev.data?.type === 'WORKLET_STATS') latestStats = ev.data;
          };
          worker.onmessage = (ev) => {
            if (ev.data?.type === 'TELEMETRY') latestTel = ev.data.telemetry;
          };

          const tapNode = new AudioWorkletNode(audioCtx, 'tap-recorder', {
            numberOfInputs: 1,
            numberOfOutputs: 1,
            outputChannelCount: [2],
            channelCount: 2,
          });
          const silentGain = audioCtx.createGain();
          silentGain.gain.value = 0;

          const playFrames = Math.min(wav.frames, Math.floor(durationSec * wav.sampleRate));
          const buf = audioCtx.createBuffer(2, playFrames, wav.sampleRate);
          buf.copyToChannel(wav.left.subarray(0, playFrames), 0);
          buf.copyToChannel(wav.right.subarray(0, playFrames), 1);
          const src = audioCtx.createBufferSource();
          src.buffer = buf;

          workletNode.port.postMessage({ type: 'ATTACH_WORKER_PORT', port: ch.port2 }, [ch.port2]);
          src.connect(workletNode);
          workletNode.connect(tapNode);
          tapNode.connect(silentGain);
          silentGain.connect(audioCtx.destination);

          if (audioCtx.state === 'suspended') await audioCtx.resume();
          src.start();
          await new Promise((r) => setTimeout(r, durationSec * 1000 + 250));

          const flushed = await new Promise((r) => {
            tapNode.port.onmessage = (ev) => r(ev.data);
            tapNode.port.postMessage('FLUSH');
          });

          const totalSamples = flushed.l.reduce((a, c) => a + c.length, 0);
          const outL = new Float32Array(totalSamples);
          const outR = new Float32Array(totalSamples);
          let pos = 0;
          for (let i = 0; i < flushed.l.length; i++) {
            outL.set(flushed.l[i], pos);
            outR.set(flushed.r[i], pos);
            pos += flushed.l[i].length;
          }

          try { src.stop(); } catch {}
          workletNode.disconnect();
          tapNode.disconnect();
          worker.terminate();
          await audioCtx.close();

          return {
            sampleRate: audioCtx.sampleRate,
            activeBackend: latestTel?.activeBackend ?? backend,
            fallbackReason: latestTel?.fallbackReason ?? null,
            rtf: latestTel?.rtf ?? 0,
            underruns: latestStats?.underruns ?? 0,
            measuredLatencyMs: latestStats?.measuredLatencyMs ?? 0,
            outputRms: latestStats?.audioMetrics?.outputRms ?? 0,
            left: Array.from(outL),
            right: Array.from(outR),
          };
        };
      </script></body></html>`);
      return;
    }

    if (u === '/av-sync.html') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<!DOCTYPE html><html><body><video id="vid" src="/av_sync_test.webm" controls autoplay loop playsinline width="320"></video></body></html>');
      return;
    }
    if (u === '/av_sync_test.webm') {
      res.writeHead(200, { 'Content-Type': 'video/webm', 'Content-Length': fs.statSync(AV_WEBM).size });
      fs.createReadStream(AV_WEBM).pipe(res);
      return;
    }
    if (u.startsWith('/test-audio/')) {
      const fp = path.resolve(ROOT, '.' + decodeURIComponent(u));
      res.writeHead(200, { 'Content-Type': 'audio/wav' });
      fs.createReadStream(fp).pipe(res);
      return;
    }
    if (u.startsWith('/cur/') || u.startsWith('/v020/')) {
      const isCur = u.startsWith('/cur/');
      const rootDir = isCur ? DIST_CUR : DIST_V020;
      const rel = u.slice(isCur ? 5 : 6);
      const fp = path.resolve(rootDir, rel);
      if (!fp.startsWith(rootDir + path.sep) || !fs.existsSync(fp)) {
        res.writeHead(404); res.end('Not found'); return;
      }
      const ext = path.extname(fp);
      const mime = ext === '.js' || ext === '.mjs' ? 'application/javascript' : ext === '.wasm' ? 'application/wasm' : ext === '.json' ? 'application/json' : 'application/octet-stream';
      res.writeHead(200, { 'Content-Type': mime });
      fs.createReadStream(fp).pipe(res);
      return;
    }
    res.writeHead(404); res.end('Not found');
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

async function run() {
  const server = await startHarnessServer();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const bravePath = resolveBravePath();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clearspeech-cmp-'));
  const args = [];
  if (process.env.WAYLAND_DISPLAY) args.push('--ozone-platform=wayland');

  const context = await chromium.launchPersistentContext(profileDir, {
    executablePath: bravePath,
    headless: false,
    args,
  });
  const page = await context.newPage();
  await page.goto(`${baseUrl}/harness.html`);

  const report = { testA_stemgenStability: { sr44100: [], sr48000: [] }, testB_avSync: null, testC_wavJobs: [] };

  // Test A: 5x 44.1 kHz + 5x 48 kHz StemgenRT real-time stability
  for (const sr of [44100, 48000]) {
    const hop = sr === 44100 ? 256 : 512;
    for (let runIdx = 1; runIdx <= 5; runIdx++) {
      const r = await page.evaluate(
        (arg) => window.runRealtimePipeline(arg),
        {
          basePrefix: '/cur',
          modelId: 'stemgen_rt',
          backend: 'wasm',
          modelPath: 'models/non-commercial/stemgen_rt_vocals.onnx',
          wavUrl: `${baseUrl}/test-audio/real/mix_snr_0_${sr}.wav`,
          ctxSampleRate: sr,
          workletHopSize: hop,
          algorithmicDelaySamples: 128,
          wetMix: 1.0,
          durationSec: 3.0,
        }
      );
      const summary = {
        run: runIdx,
        sampleRate: sr,
        underruns: r.underruns,
        rtf: +r.rtf.toFixed(4),
        measuredLatencyMs: +r.measuredLatencyMs.toFixed(1),
        outputRms: +r.outputRms.toFixed(4),
      };
      if (sr === 44100) report.testA_stemgenStability.sr44100.push(summary);
      else report.testA_stemgenStability.sr48000.push(summary);
      console.log(`[TEST A] StemgenRT ${sr}Hz #${runIdx}:`, summary);
      assert.equal(r.underruns, 0, `Expected 0 underruns at ${sr}Hz run #${runIdx}, got ${r.underruns}`);
    }
  }

  // Test C: Real-time browser pipeline WAV renders for v0.2.0 vs Modified
  const jobs = [
    // DPDFNet-2 HR WASM wet=1.0 (mix0 + dialogue + music)
    { id: 'v020_dpdfnet_mix0', basePrefix: '/v020', modelId: 'dpdfnet_hr', backend: 'wasm', modelPath: 'models/permissive/dpdfnet2_48khz_hr.onnx', metaPath: 'models/permissive/dpdfnet2_48khz_hr.meta.json', wav: 'mix_snr_0_48000.wav', sr: 48000, hop: 480, delay: 2400, wet: 1.0 },
    { id: 'mod_dpdfnet_mix0', basePrefix: '/cur', modelId: 'dpdfnet_hr', backend: 'wasm', modelPath: 'models/permissive/dpdfnet2_48khz_hr.onnx', metaPath: 'models/permissive/dpdfnet2_48khz_hr.meta.json', wav: 'mix_snr_0_48000.wav', sr: 48000, hop: 480, delay: 2400, wet: 1.0 },
    { id: 'v020_dpdfnet_dlg', basePrefix: '/v020', modelId: 'dpdfnet_hr', backend: 'wasm', modelPath: 'models/permissive/dpdfnet2_48khz_hr.onnx', metaPath: 'models/permissive/dpdfnet2_48khz_hr.meta.json', wav: 'dialogue_only_48000.wav', sr: 48000, hop: 480, delay: 2400, wet: 1.0 },
    { id: 'mod_dpdfnet_dlg', basePrefix: '/cur', modelId: 'dpdfnet_hr', backend: 'wasm', modelPath: 'models/permissive/dpdfnet2_48khz_hr.onnx', metaPath: 'models/permissive/dpdfnet2_48khz_hr.meta.json', wav: 'dialogue_only_48000.wav', sr: 48000, hop: 480, delay: 2400, wet: 1.0 },
    { id: 'v020_dpdfnet_mus', basePrefix: '/v020', modelId: 'dpdfnet_hr', backend: 'wasm', modelPath: 'models/permissive/dpdfnet2_48khz_hr.onnx', metaPath: 'models/permissive/dpdfnet2_48khz_hr.meta.json', wav: 'music_only_48000.wav', sr: 48000, hop: 480, delay: 2400, wet: 1.0 },
    { id: 'mod_dpdfnet_mus', basePrefix: '/cur', modelId: 'dpdfnet_hr', backend: 'wasm', modelPath: 'models/permissive/dpdfnet2_48khz_hr.onnx', metaPath: 'models/permissive/dpdfnet2_48khz_hr.meta.json', wav: 'music_only_48000.wav', sr: 48000, hop: 480, delay: 2400, wet: 1.0 },
    // DPDFNet-2 HR 50% Dry/Wet (phase alignment / comb-filter check)
    { id: 'v020_dpdfnet_wet50', basePrefix: '/v020', modelId: 'dpdfnet_hr', backend: 'wasm', modelPath: 'models/permissive/dpdfnet2_48khz_hr.onnx', metaPath: 'models/permissive/dpdfnet2_48khz_hr.meta.json', wav: 'mix_snr_0_48000.wav', sr: 48000, hop: 480, delay: 2400, wet: 0.5 },
    { id: 'mod_dpdfnet_wet50', basePrefix: '/cur', modelId: 'dpdfnet_hr', backend: 'wasm', modelPath: 'models/permissive/dpdfnet2_48khz_hr.onnx', metaPath: 'models/permissive/dpdfnet2_48khz_hr.meta.json', wav: 'mix_snr_0_48000.wav', sr: 48000, hop: 480, delay: 2400, wet: 0.5 },
    // DPDFNet-2 HR WebGPU requested
    { id: 'v020_dpdfnet_webgpu', basePrefix: '/v020', modelId: 'dpdfnet_hr', backend: 'webgpu', modelPath: 'models/permissive/dpdfnet2_48khz_hr.onnx', metaPath: 'models/permissive/dpdfnet2_48khz_hr.meta.json', wav: 'mix_snr_0_48000.wav', sr: 48000, hop: 480, delay: 2400, wet: 1.0 },
    { id: 'mod_dpdfnet_webgpu', basePrefix: '/cur', modelId: 'dpdfnet_hr', backend: 'webgpu', modelPath: 'models/permissive/dpdfnet2_48khz_hr.onnx', metaPath: 'models/permissive/dpdfnet2_48khz_hr.meta.json', wav: 'mix_snr_0_48000.wav', sr: 48000, hop: 480, delay: 2400, wet: 1.0 },
    // StemgenRT WASM 44.1kHz + WebGPU requested
    { id: 'v020_stemgen_mix0', basePrefix: '/v020', modelId: 'stemgen_rt', backend: 'wasm', modelPath: 'models/non-commercial/stemgen_rt_vocals.onnx', wav: 'mix_snr_0_44100.wav', sr: 44100, hop: 128, delay: 128, wet: 1.0 },
    { id: 'mod_stemgen_mix0', basePrefix: '/cur', modelId: 'stemgen_rt', backend: 'wasm', modelPath: 'models/non-commercial/stemgen_rt_vocals.onnx', wav: 'mix_snr_0_44100.wav', sr: 44100, hop: 256, delay: 128, wet: 1.0 },
    { id: 'mod_stemgen_webgpu', basePrefix: '/cur', modelId: 'stemgen_rt', backend: 'webgpu', modelPath: 'models/non-commercial/stemgen_rt_vocals.onnx', wav: 'mix_snr_0_44100.wav', sr: 44100, hop: 512, delay: 128, wet: 1.0 },
  ];

  for (const j of jobs) {
    const r = await page.evaluate(
      (arg) => window.runRealtimePipeline(arg),
      {
        basePrefix: j.basePrefix,
        modelId: j.modelId,
        backend: j.backend,
        modelPath: j.modelPath,
        metaPath: j.metaPath,
        wavUrl: `${baseUrl}/test-audio/real/${j.wav}`,
        ctxSampleRate: j.sr,
        workletHopSize: j.hop,
        algorithmicDelaySamples: j.delay,
        wetMix: j.wet,
        durationSec: 6.0,
      }
    );
    const outPath = path.join(CMP_DIR, `${j.id}.wav`);
    fs.writeFileSync(outPath, encodeWavStereo(r.left, r.right, r.sampleRate));
    const jobRes = {
      id: j.id,
      wav: j.wav,
      wetMix: j.wet,
      requestedBackend: j.backend,
      activeBackend: r.activeBackend,
      fallbackReason: r.fallbackReason,
      underruns: r.underruns,
      rtf: +r.rtf.toFixed(4),
      measuredLatencyMs: +r.measuredLatencyMs.toFixed(1),
      outputRms: +r.outputRms.toFixed(4),
    };
    report.testC_wavJobs.push(jobRes);
    console.log(`[TEST C] ${j.id}: backend=${r.activeBackend} underruns=${r.underruns} rtf=${jobRes.rtf} lat=${jobRes.measuredLatencyMs}ms`);
  }

  await context.close();
  fs.rmSync(profileDir, { recursive: true, force: true });

  // Test B: DPDFNet-2 HR A/V Lip-Sync Latency on /tmp/av_sync_test.webm in live extension
  const avProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'clearspeech-av-'));
  const extId = computeUnpackedExtId(DIST_CUR);
  const avArgs = [
    `--disable-extensions-except=${DIST_CUR}`,
    `--load-extension=${DIST_CUR}`,
    `--allowlisted-extension-id=${extId}`,
    '--autoplay-policy=no-user-gesture-required',
  ];
  if (process.env.WAYLAND_DISPLAY) avArgs.push('--ozone-platform=wayland');
  const avCtx = await chromium.launchPersistentContext(avProfile, { executablePath: bravePath, headless: false, args: avArgs });
  try {
    let [sw] = avCtx.serviceWorkers();
    if (!sw) sw = await avCtx.waitForEvent('serviceworker', { timeout: 10000 });
    const tab = await avCtx.newPage();
    await tab.goto(`${baseUrl}/av-sync.html`);
    await tab.waitForSelector('#vid');
    await tab.evaluate(() => document.getElementById('vid').play());
    await tab.bringToFront();

    const pProm = avCtx.waitForEvent('page', { timeout: 10000 });
    await sw.evaluate((u) => chrome.windows.create({ url: u, type: 'popup', width: 420, height: 700 }), `chrome-extension://${extId}/popup.html`);
    const popup = await pProm;
    await popup.waitForSelector('#primary-btn');
    await popup.click('#primary-btn');

    let st = null;
    for (let i = 0; i < 40; i++) {
      st = await popup.evaluate(async () => (await chrome.runtime.sendMessage({ type: 'GET_STATE' })).state);
      if (st.active && st.statsSeq >= 3 && st.measuredLatencyMs > 0) break;
      await popup.waitForTimeout(200);
    }
    const baseMs = st.audioCtxBaseLatencyMs ?? 0;
    const outMs = st.audioCtxOutputLatencyMs ?? 0;
    const totalAvLagMs = +(st.measuredLatencyMs + baseMs + outMs).toFixed(1);
    report.testB_avSync = {
      modelId: st.modelId,
      workletMeasuredLatencyMs: +st.measuredLatencyMs.toFixed(1),
      audioCtxBaseLatencyMs: baseMs,
      audioCtxOutputLatencyMs: outMs,
      totalAddedAvLagMs: totalAvLagMs,
      underruns: st.underruns,
      rtf: +st.telemetry.rtf.toFixed(4),
      ituDetectableThresholdMs: 45,
      ituAcceptableMaxAudioLagMs: 125,
      withinItuAcceptableWindow: totalAvLagMs <= 125,
    };
    console.log('[TEST B] DPDFNet-2 HR A/V Sync:', report.testB_avSync);
  } finally {
    await avCtx.close();
    fs.rmSync(avProfile, { recursive: true, force: true });
    server.close();
  }

  fs.writeFileSync(OUT_JSON, JSON.stringify(report, null, 2) + '\n');
  console.log('Saved browser verification to', OUT_JSON);
}

run().catch((err) => {
  console.error('[VERIFY FAILED]', err);
  process.exit(1);
});
