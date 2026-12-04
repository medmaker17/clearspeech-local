#!/usr/bin/env node
/**
 * Real-browser onnxruntime-web benchmark inside Brave 157 (Chromium MV3):
 * Measures actual browser WASM SIMD and WebGPU RTF, avg/p95 ms/hop,
 * WebGPU vs WASM numerical parity, JS heap MB, and renderer CPU %.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { resolveBravePath } from '../scripts/resolve-brave.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_NC = path.join(ROOT, 'dist-local-nc');
const OUT_PATH = path.join(ROOT, 'benchmarks/results/browser-perf.json');

function readProcCpuMs(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(' ');
    const utime = Number(stat[13]);
    const stime = Number(stat[14]);
    return ((utime + stime) / 100) * 1000; // USER_HZ=100 on Linux
  } catch {
    return 0;
  }
}

function getBrowserPids(marker) {
  const pids = [];
  try {
    for (const entry of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(entry)) continue;
      const pid = Number(entry);
      try {
        const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
        if (cmd.includes(marker)) pids.push(pid);
      } catch {}
    }
  } catch {}
  return pids;
}

function startStaticServer() {
  const server = http.createServer((req, res) => {
    const urlPath = (req.url || '/').split('?')[0];
    if (urlPath === '/bench.html') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<!DOCTYPE html><html><body><script type="module">
        window.probeGpu = async function() {
          const out = { webgl2: null, webgpu: null };
          try {
            const c = document.createElement('canvas');
            const gl = c.getContext('webgl2');
            if (gl) {
              const dbg = gl.getExtension('WEBGL_debug_renderer_info');
              out.webgl2 = {
                ok: true,
                renderer: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER),
              };
            } else {
              out.webgl2 = { ok: false };
            }
          } catch (e) {
            out.webgl2 = { ok: false, error: String(e) };
          }
          try {
            if (!navigator.gpu) {
              out.webgpu = { ok: false, reason: 'navigator.gpu unavailable' };
            } else {
              const a = await navigator.gpu.requestAdapter();
              if (!a) {
                out.webgpu = { ok: false, reason: 'requestAdapter returned null' };
              } else {
                const d = await a.requestDevice();
                const info = a.info
                  ? { vendor: a.info.vendor, architecture: a.info.architecture, isFallbackAdapter: a.info.isFallbackAdapter }
                  : {};
                d.destroy();
                out.webgpu = { ok: true, info };
              }
            }
          } catch (e) {
            out.webgpu = { ok: false, reason: String(e) };
          }
          return out;
        };

        window.decodeWavStereo = function(buf) {
          const dv = new DataView(buf);
          let off = 12;
          let channels = 2, sampleRate = 48000, bits = 16, fmt = 1;
          let dataStart = 44, dataLen = buf.byteLength - 44;
          while (off + 8 <= buf.byteLength) {
            const id = String.fromCharCode(dv.getUint8(off), dv.getUint8(off+1), dv.getUint8(off+2), dv.getUint8(off+3));
            const sz = dv.getUint32(off + 4, true);
            if (id === 'fmt ') {
              fmt = dv.getUint16(off + 8, true);
              channels = dv.getUint16(off + 10, true);
              sampleRate = dv.getUint32(off + 12, true);
              bits = dv.getUint16(off + 22, true);
            } else if (id === 'data') {
              dataStart = off + 8;
              dataLen = sz;
              break;
            }
            off += 8 + sz + (sz & 1);
          }
          const bytesPerSample = bits / 8;
          const frames = Math.floor(dataLen / (channels * bytesPerSample));
          const left = new Float32Array(frames);
          const right = new Float32Array(frames);
          let p = dataStart;
          for (let i = 0; i < frames; i++) {
            for (let c = 0; c < channels; c++) {
              const v = fmt === 3 ? dv.getFloat32(p, true) : dv.getInt16(p, true) / 32768.0;
              if (c === 0) left[i] = v;
              else if (c === 1) right[i] = v;
              p += bytesPerSample;
            }
            if (channels === 1) right[i] = left[i];
          }
          return { left, right, sampleRate, frames };
        };

        window.runModelBench = async function({ modelId, backend, modelUrl, metaUrl, wavUrl, ortBaseUrl, durationSec, workletHopSize, disableAutoFallback }) {
          const modelBytes = await (await fetch(modelUrl)).arrayBuffer();
          const meta = metaUrl ? await (await fetch(metaUrl)).json() : undefined;
          const wavData = wavUrl ? window.decodeWavStereo(await (await fetch(wavUrl)).arrayBuffer()) : null;
          const worker = new Worker('/worker/inference-worker.js', { type: 'module' });
          const ch = new MessageChannel();

          const telemetry = await new Promise((resolve, reject) => {
            const t = setTimeout(() => reject(new Error('INIT timeout')), 30000);
            worker.onerror = (e) => { clearTimeout(t); reject(new Error('Worker error: ' + (e.message || 'unknown'))); };
            worker.onmessageerror = () => { clearTimeout(t); reject(new Error('Worker messageerror')); };
            worker.onmessage = (ev) => {
              if (ev.data?.type === 'READY') { clearTimeout(t); resolve(ev.data.telemetry); }
              else if (ev.data?.type === 'ERROR') { clearTimeout(t); reject(new Error(ev.data.error)); }
            };
            worker.postMessage({ type: 'INIT', modelId, backend, modelBytes, meta, workletHopSize, disableAutoFallback, ortBaseUrl, audioPort: ch.port1 }, [modelBytes, ch.port1]);
          });

          const sr = telemetry.sampleRate;
          const hop = workletHopSize || telemetry.hopSize;
          const totalHops = Math.floor((durationSec * sr) / hop);
          const times = [];
          const outSamples = [];

          await new Promise((resolve, reject) => {
            let sent = 0;
            let received = 0;
            let hopStart = 0;

            const sendNext = () => {
              if (sent >= totalHops) return;
              const l = new Float32Array(hop);
              const r = new Float32Array(hop);
              const base = sent * hop;
              for (let i = 0; i < hop; i++) {
                if (wavData && base + i < wavData.frames) {
                  l[i] = wavData.left[base + i];
                  r[i] = wavData.right[base + i];
                } else {
                  const t = (base + i) / sr;
                  l[i] = 0.25 * Math.sin(2 * Math.PI * 220 * t);
                  r[i] = 0.25 * Math.sin(2 * Math.PI * 220 * t);
                }
              }
              hopStart = performance.now();
              ch.port2.postMessage({ type: 'HOP', left: l, right: r, seq: sent }, [l.buffer, r.buffer]);
              sent++;
            };

            ch.port2.onmessage = (ev) => {
              if (ev.data?.type !== 'HOP_OUT') return;
              times.push(performance.now() - hopStart);
              if (outSamples.length < 4096) {
                outSamples.push(...Array.from(ev.data.left));
              }
              received++;
              if (received >= totalHops) {
                resolve();
              } else {
                sendNext();
              }
            };
            worker.onmessage = (ev) => {
              if (ev.data?.type === 'ERROR') reject(new Error(ev.data.error));
            };
            ch.port2.start();
            const runTimer = setTimeout(() => reject(new Error('WebGPU/Inference run timeout (>25s)')), 25000);
            const origResolve = resolve;
            resolve = () => { clearTimeout(runTimer); origResolve(); };
            sendNext();
          });

          const heapMb = performance.memory ? +(performance.memory.usedJSHeapSize / (1024 * 1024)).toFixed(1) : null;
          worker.terminate();

          const warmupSkip = Math.min(5, Math.floor(times.length * 0.1));
          const steady = times.slice(warmupSkip).sort((a, b) => a - b);
          const avg = steady.reduce((a, b) => a + b, 0) / steady.length;
          const p95 = steady[Math.min(steady.length - 1, Math.floor(steady.length * 0.95))];
          const hopMs = (hop / sr) * 1000;
          return {
            modelId,
            requestedBackend: backend,
            activeBackend: telemetry.activeBackend,
            fallbackReason: telemetry.fallbackReason,
            sampleRate: sr,
            hopSize: hop,
            hopDurationMs: +hopMs.toFixed(2),
            totalHops,
            avgHopMs: +avg.toFixed(3),
            p95HopMs: +p95.toFixed(3),
            rtf: +(avg / hopMs).toFixed(4),
            heapMb,
            sampleProbe: outSamples,
          };
        };
      </script></body></html>`);
      return;
    }

    if (urlPath.startsWith('/test-audio/')) {
      const audioPath = path.resolve(ROOT, '.' + decodeURIComponent(urlPath));
      if (!audioPath.startsWith(path.join(ROOT, 'test-audio') + path.sep) || !fs.existsSync(audioPath)) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'audio/wav' });
      fs.createReadStream(audioPath).pipe(res);
      return;
    }

    const filePath = path.resolve(DIST_NC, '.' + decodeURIComponent(urlPath));
    if (!filePath.startsWith(DIST_NC + path.sep) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      res.writeHead(filePath.startsWith(DIST_NC + path.sep) ? 404 : 403);
      res.end(filePath.startsWith(DIST_NC + path.sep) ? 'Not found' : 'Forbidden');
      return;
    }
    const ext = path.extname(filePath);
    const mime =
      ext === '.js' || ext === '.mjs'
        ? 'application/javascript'
        : ext === '.wasm'
        ? 'application/wasm'
        : ext === '.json'
        ? 'application/json'
        : 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': mime });
    fs.createReadStream(filePath).pipe(res);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

async function main() {
  const server = await startStaticServer();
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const bravePath = resolveBravePath();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clearspeech-bench-'));
  const launchArgs = [];
  if (process.env.WAYLAND_DISPLAY) {
    launchArgs.push('--ozone-platform=wayland');
  }
  // Clean launch: ZERO unsafe GPU/sandbox flags!
  const context = await chromium.launchPersistentContext(profileDir, {
    executablePath: bravePath,
    headless: false,
    args: launchArgs,
  });

  const page = await context.newPage();
  page.on('console', (m) => {
    if (m.type() === 'error') console.log('[PAGE]', m.type(), m.text());
  });
  page.on('pageerror', (e) => console.error('[PAGEERROR]', e));
  await page.goto(`${baseUrl}/bench.html`);

  const gpuProbe = await page.evaluate(() => window.probeGpu());
  console.log('[GPU PROBE - NO UNSAFE FLAGS]', JSON.stringify(gpuProbe));

  const braveVersion = await context.browser().version();
  const models = [
    {
      modelId: 'stemgen_rt',
      modelUrl: `${baseUrl}/models/non-commercial/stemgen_rt_vocals.onnx`,
      wavUrl: `${baseUrl}/test-audio/real/mix_snr_0_44100.wav`,
    },
    {
      modelId: 'dpdfnet_hr',
      modelUrl: `${baseUrl}/models/permissive/dpdfnet2_48khz_hr.onnx`,
      metaUrl: `${baseUrl}/models/permissive/dpdfnet2_48khz_hr.meta.json`,
      wavUrl: `${baseUrl}/test-audio/real/mix_snr_0_48000.wav`,
    },
    {
      modelId: 'fastenhancer',
      modelUrl: `${baseUrl}/models/permissive/fastenhancer_s.onnx`,
      wavUrl: `${baseUrl}/test-audio/real/mix_snr_0_48000.wav`,
    },
    {
      modelId: 'fastenhancer_t',
      modelUrl: `${baseUrl}/models/permissive/fastenhancer_t.onnx`,
      wavUrl: `${baseUrl}/test-audio/real/mix_snr_0_48000.wav`,
    },
    {
      modelId: 'fastenhancer_m',
      modelUrl: `${baseUrl}/models/permissive/fastenhancer_m.onnx`,
      wavUrl: `${baseUrl}/test-audio/real/mix_snr_0_48000.wav`,
    },
    {
      modelId: 'gtcrn',
      modelUrl: `${baseUrl}/models/permissive/gtcrn_simple.onnx`,
      wavUrl: `${baseUrl}/test-audio/real/mix_snr_0_48000.wav`,
    },
    {
      modelId: 'dpdfnet8_hr',
      modelUrl: `${baseUrl}/models/permissive/dpdfnet8_48khz_hr.onnx`,
      metaUrl: `${baseUrl}/models/permissive/dpdfnet8_48khz_hr.meta.json`,
      wavUrl: `${baseUrl}/test-audio/real/mix_snr_0_48000.wav`,
    },
  ];

  const results = {
    environment: {
      os: `${os.type()} ${os.release()} (${os.arch()})`,
      cpu: os.cpus()[0]?.model,
      cpuThreads: os.cpus().length,
      ramGiB: +(os.totalmem() / 1024 ** 3).toFixed(1),
      nodeVersion: process.version,
      browserPath: bravePath,
      browser: `Brave (${braveVersion})`,
      unsafeGpuFlagsUsed: false,
    },
    gpuProbe,
    runs: [],
  };

  for (const backend of ['wasm', 'webgpu']) {
    for (const m of models) {
      const pidsBefore = getBrowserPids(profileDir);
      const cpuBeforeMap = new Map(pidsBefore.map((p) => [p, readProcCpuMs(p)]));
      const wallBefore = performance.now();

      let res;
      try {
        res = await page.evaluate(
          (arg) => window.runModelBench(arg),
          {
            ...m,
            backend,
            workletHopSize: m.modelId === 'stemgen_rt' && backend === 'webgpu' ? 512 : undefined,
            disableAutoFallback: true,
            ortBaseUrl: `${baseUrl}/ort/`,
            durationSec: backend === 'webgpu' ? 1.0 : 2.0,
          }
        );
      } catch (err) {
        res = {
          modelId: m.modelId,
          requestedBackend: backend,
          activeBackend: 'failed',
          error: err instanceof Error ? err.message : String(err),
        };
      }

      const wallMs = performance.now() - wallBefore;
      const pidsAfter = getBrowserPids(profileDir);
      let cpuDeltaMs = 0;
      for (const p of pidsAfter) {
        const afterVal = readProcCpuMs(p);
        const beforeVal = cpuBeforeMap.get(p) ?? 0;
        if (afterVal >= beforeVal) {
          cpuDeltaMs += afterVal - beforeVal;
        }
      }
      if (!res.error) {
        res.browserProcessCpuPct = wallMs > 0 ? +((cpuDeltaMs / wallMs) * 100).toFixed(1) : null;
      }

      results.runs.push(res);
      console.log(
        res.error
          ? `[BRAVE] ${res.modelId} (${backend}): FAILED -> ${res.error}`
          : `[BRAVE] ${res.modelId} (${res.requestedBackend}->${res.activeBackend}): avg=${res.avgHopMs}ms p95=${res.p95HopMs}ms RTF=${res.rtf} heap=${res.heapMb}MB cpu=${res.browserProcessCpuPct}%` +
              (res.fallbackReason ? ` | fallback=${res.fallbackReason}` : '')
      );
    }
  }

  // Compare WASM vs WebGPU sampleProbe parity where WebGPU succeeded
  for (const m of models) {
    const w = results.runs.find((r) => r.modelId === m.modelId && r.activeBackend === 'wasm' && !r.error);
    const g = results.runs.find((r) => r.modelId === m.modelId && r.activeBackend === 'webgpu' && !r.error);
    if (w && g && w.sampleProbe && g.sampleProbe) {
      const len = Math.min(w.sampleProbe.length, g.sampleProbe.length);
      let maxDiff = 0;
      let sumSq = 0;
      for (let i = 0; i < len; i++) {
        const d = Math.abs(w.sampleProbe[i] - g.sampleProbe[i]);
        maxDiff = Math.max(maxDiff, d);
        sumSq += d * d;
      }
      g.webgpuVsWasmMaxDiff = +maxDiff.toExponential(3);
      g.webgpuVsWasmRmsDiff = +Math.sqrt(sumSq / Math.max(1, len)).toExponential(3);
      console.log(`[PARITY] ${m.modelId} WebGPU vs WASM maxDiff=${g.webgpuVsWasmMaxDiff} rmsDiff=${g.webgpuVsWasmRmsDiff}`);
    }
  }

  // Verify automatic WebGPU -> WASM fallback on DPDFNet-2 HR & GPU retention on StemgenRT
  results.autoFallbackChecks = [];
  for (const m of models.filter((x) => x.modelId === 'dpdfnet_hr' || x.modelId === 'stemgen_rt')) {
    const chk = await page.evaluate(
      (arg) => window.runModelBench(arg),
      {
        ...m,
        backend: 'webgpu',
        workletHopSize: m.modelId === 'stemgen_rt' ? 512 : undefined,
        disableAutoFallback: false,
        ortBaseUrl: `${baseUrl}/ort/`,
        durationSec: 0.5,
      }
    );
    delete chk.sampleProbe;
    results.autoFallbackChecks.push(chk);
    console.log(`[AUTO-FALLBACK] ${chk.modelId}: webgpu->${chk.activeBackend} (RTF=${chk.rtf}) | reason=${chk.fallbackReason ?? 'none'}`);
  }

  for (const r of results.runs) delete r.sampleProbe;
  fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
  fs.writeFileSync(OUT_PATH, JSON.stringify(results, null, 2) + '\n');
  console.log(`\nSaved browser benchmark to ${OUT_PATH}`);

  await context.close();
  server.close();
  fs.rmSync(profileDir, { recursive: true, force: true });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
