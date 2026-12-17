import { StemgenEngine } from './engines/stemgen-engine';
import { DpdfNetEngine } from './engines/dpdfnet-engine';
import { FastEnhancerEngine } from './engines/fastenhancer-engine';
import { GtcrnEngine } from './engines/gtcrn-engine';
import { StreamingStereoResampler } from '../dsp/resampler';
import type { MusicStrength } from '../dsp/audio-options';
import { computeWorkletHopSize, MODEL_CATALOG } from './model-catalog';
import type { ExecutionBackend, ModelId, StreamingAudioEngine, WorkerTelemetry } from './engines/types';

let engine: StreamingAudioEngine | null = null;
let resampler: StreamingStereoResampler | null = null;
let audioPort: MessagePort | null = null;
let inferTimes: number[] = [];
let totalHops = 0;
let lastTelemetryAt = 0;
let dualMonoActive = false;
let requestedBackend: ExecutionBackend = 'wasm';
let currentModelId: ModelId = 'dpdfnet_hr';
let currentMeta: unknown;
let currentOrtBaseUrl = '';
let retainedModelBytes: ArrayBuffer | null = null;
let disableAutoFallback = false;
let wasmProbeRtf: number | null = null;
let webgpuProbeRtf: number | null = null;
let pendingHops = 0;
let fallingBackToWasm = false;
let pendingWasmFallbackReason: string | null = null;
let overloadResetNeeded = false;
let contextSampleRate = 48000;
let workletHopSize = 480;
let currentMusicStrength: MusicStrength = 'balanced';
let processingQueue: Promise<void> = Promise.resolve();

const MAX_PENDING_HOPS = 12;
const WEBGPU_MAX_RTF = 0.85;
const WEBGPU_LIVE_MAX_RTF = 0.90;

function createEngine(modelId: ModelId): StreamingAudioEngine {
  switch (modelId) {
    case 'stemgen_rt':
      return new StemgenEngine();
    case 'dpdfnet_hr':
      return new DpdfNetEngine('dpdfnet_hr');
    case 'dpdfnet8_hr':
      return new DpdfNetEngine('dpdfnet8_hr');
    case 'fastenhancer':
      return new FastEnhancerEngine('fastenhancer');
    case 'fastenhancer_t':
      return new FastEnhancerEngine('fastenhancer_t');
    case 'fastenhancer_m':
      return new FastEnhancerEngine('fastenhancer_m');
    case 'gtcrn':
      return new GtcrnEngine();
  }
}

function getEffectiveDelaySamples(): number {
  if (!engine) return 0;
  const scaledModelDelay = Math.round(
    (engine.algorithmicDelaySamples * contextSampleRate) / engine.sampleRate
  );
  const resamplerDelay = resampler ? resampler.getAdditionalDelaySamplesAtContextRate() : 0;
  return scaledModelDelay + resamplerDelay;
}

function computeTelemetry(): WorkerTelemetry | null {
  if (!engine) return null;
  const sorted = [...inferTimes].sort((a, b) => a - b);
  const sum = inferTimes.reduce((a, b) => a + b, 0);
  const avg = inferTimes.length ? sum / inferTimes.length : 0;
  const p95 = sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] : 0;
  const hopDurationMs = (workletHopSize / contextSampleRate) * 1000;
  return {
    modelId: engine.id,
    requestedBackend,
    activeBackend: engine.activeBackend,
    fallbackReason: engine.fallbackReason,
    sampleRate: engine.sampleRate,
    hopSize: engine.hopSize,
    algorithmicDelaySamples: engine.algorithmicDelaySamples,
    effectiveAlgorithmicDelaySamples: getEffectiveDelaySamples(),
    resampled: resampler !== null,
    avgInferMs: avg,
    p95InferMs: p95,
    rtf: hopDurationMs > 0 ? avg / hopDurationMs : 0,
    dualMonoActive,
    totalHops,
    wasmProbeRtf,
    webgpuProbeRtf,
  };
}

function hasInvalidSamples(arr: Float32Array): boolean {
  for (let i = 0; i < arr.length; i++) {
    if (!Number.isFinite(arr[i])) return true;
  }
  return false;
}

async function probeEngineRealtime(
  candidate: StreamingAudioEngine,
  probeResampler: StreamingStereoResampler | null,
  hopLen: number,
  ctxSr: number,
  maxRtf = WEBGPU_MAX_RTF
): Promise<{ ok: boolean; rtf: number; reason?: string }> {
  const probeL = new Float32Array(hopLen);
  const probeR = new Float32Array(hopLen);
  for (let i = 0; i < hopLen; i++) {
    const t = i / ctxSr;
    const s = 0.25 * Math.sin(2 * Math.PI * 220 * t) + 0.1 * Math.sin(2 * Math.PI * 660 * t);
    probeL[i] = s;
    probeR[i] = s;
  }

  const times: number[] = [];
  for (let i = 0; i < 6; i++) {
    const t0 = performance.now();
    const res = probeResampler
      ? await probeResampler.processWorkletHop(probeL, probeR, (engL, engR) => candidate.processHop(engL, engR))
      : await candidate.processHop(probeL, probeR);
    const dt = performance.now() - t0;
    if (hasInvalidSamples(res.left) || hasInvalidSamples(res.right)) {
      return { ok: false, rtf: 99, reason: 'Produced NaN/Infinity audio output' };
    }
    if (i >= 2) {
      times.push(dt);
    }
  }

  candidate.reset();
  probeResampler?.reset();

  const avgMs = times.reduce((a, b) => a + b, 0) / Math.max(1, times.length);
  const hopMs = (hopLen / ctxSr) * 1000;
  const rtf = hopMs > 0 ? avgMs / hopMs : 0;
  if (rtf > maxRtf) {
    return {
      ok: false,
      rtf,
      reason: `RTF ${rtf.toFixed(2)} > ${maxRtf}`,
    };
  }
  return { ok: true, rtf };
}

async function warmupEngine(
  candidate: StreamingAudioEngine,
  probeResampler: StreamingStereoResampler | null,
  hopLen: number
): Promise<void> {
  const zL = new Float32Array(hopLen);
  const zR = new Float32Array(hopLen);
  for (let i = 0; i < 2; i++) {
    if (probeResampler) {
      await probeResampler.processWorkletHop(zL, zR, (engL, engR) => candidate.processHop(engL, engR));
    } else {
      await candidate.processHop(zL, zR);
    }
  }
  candidate.reset();
  probeResampler?.reset();
}

async function fallbackToWasmLive(reason: string): Promise<void> {
  if (fallingBackToWasm || !retainedModelBytes) return;
  fallingBackToWasm = true;
  try {
    if (engine) {
      await engine.dispose().catch(() => {});
      engine = null;
    }
    const wasmEngine = createEngine(currentModelId);
    await wasmEngine.init({
      modelBytes: retainedModelBytes.slice(0),
      meta: currentMeta,
      backend: 'wasm',
      ortBaseUrl: currentOrtBaseUrl,
      musicStrength: currentMusicStrength,
    });
    (wasmEngine as { fallbackReason: string | null }).fallbackReason = reason;
    engine = wasmEngine;
    resampler?.reset();
    inferTimes = [];
    totalHops = 0;
    const telemetry = computeTelemetry();
    if (telemetry) {
      self.postMessage({ type: 'TELEMETRY', telemetry });
    }
  } finally {
    fallingBackToWasm = false;
  }
}

function attachAudioPort(port: MessagePort): void {
  if (audioPort) {
    audioPort.onmessage = null;
    audioPort.close();
  }
  overloadResetNeeded = false;
  audioPort = port;
  audioPort.onmessage = (ev: MessageEvent) => {
    const msg = ev.data;
    if (!msg || msg.type !== 'HOP') return;

    if (pendingHops >= MAX_PENDING_HOPS) {
      if (engine?.activeBackend === 'webgpu' && !disableAutoFallback && !fallingBackToWasm && !pendingWasmFallbackReason) {
        pendingWasmFallbackReason =
          'WebGPU queue backlog exceeded real-time budget; automatically switched to WASM SIMD';
      }
      overloadResetNeeded = true;
      audioPort?.postMessage({
        type: 'HOP_DROPPED',
        seq: msg.seq,
        startSample: msg.startSample,
        generation: msg.generation,
      });
      return;
    }

    pendingHops += 1;
    processingQueue = processingQueue
      .then(async () => {
        if (!engine || !audioPort) return;
        try {
          if (pendingWasmFallbackReason && engine.activeBackend === 'webgpu' && !disableAutoFallback) {
            const reason = pendingWasmFallbackReason;
            pendingWasmFallbackReason = null;
            await fallbackToWasmLive(reason);
          }
          if (overloadResetNeeded && pendingHops <= 2) {
            engine.reset();
            resampler?.reset();
            overloadResetNeeded = false;
          }
          const inL = msg.left as Float32Array;
          const inR = msg.right as Float32Array;
          let res;
          try {
            res = resampler
              ? await resampler.processWorkletHop(inL, inR, (engL, engR) => engine!.processHop(engL, engR))
              : await engine.processHop(inL, inR);
          } catch (inferErr) {
            if (engine.activeBackend === 'webgpu' && !disableAutoFallback && retainedModelBytes) {
              const msgText = inferErr instanceof Error ? inferErr.message : String(inferErr);
              await fallbackToWasmLive(`WebGPU runtime error (${msgText}); automatically switched to WASM SIMD`);
              res = resampler
                ? await resampler.processWorkletHop(inL, inR, (engL, engR) => engine!.processHop(engL, engR))
                : await engine.processHop(inL, inR);
            } else {
              throw inferErr;
            }
          }

          dualMonoActive = res.dualMonoDeduped;
          totalHops += 1;
          inferTimes.push(res.inferenceMs);
          if (inferTimes.length > 100) inferTimes.shift();

          const outL = new Float32Array(res.left);
          const outR = new Float32Array(res.right);
          audioPort.postMessage(
            {
              type: 'HOP_OUT',
              left: outL,
              right: outR,
              seq: msg.seq,
              startSample: msg.startSample,
              generation: msg.generation,
            },
            [outL.buffer, outR.buffer]
          );

          if (engine.activeBackend === 'webgpu' && !disableAutoFallback && totalHops >= 20) {
            const hopMs = (workletHopSize / contextSampleRate) * 1000;
            const avg = inferTimes.reduce((a, b) => a + b, 0) / inferTimes.length;
            const rollingRtf = hopMs > 0 ? avg / hopMs : 0;
            if (rollingRtf > WEBGPU_LIVE_MAX_RTF) {
              await fallbackToWasmLive(
                `WebGPU fell behind real-time (RTF ${rollingRtf.toFixed(2)} > ${WEBGPU_LIVE_MAX_RTF}); automatically switched to WASM SIMD`
              );
            }
          }

          const now = performance.now();
          if (now - lastTelemetryAt >= 450) {
            lastTelemetryAt = now;
            const telemetry = computeTelemetry();
            if (telemetry) {
              self.postMessage({ type: 'TELEMETRY', telemetry });
            }
          }
        } catch (err) {
          self.postMessage({
            type: 'ERROR',
            error: err instanceof Error ? err.message : String(err),
          });
        }
      })
      .finally(() => {
        pendingHops = Math.max(0, pendingHops - 1);
      });
  };
  audioPort.start();
}

self.onmessage = async (ev: MessageEvent) => {
  const msg = ev.data;
  if (!msg) return;

  if (msg.type === 'INIT') {
    try {
      if (engine) {
        await engine.dispose();
        engine = null;
      }
      resampler = null;
      inferTimes = [];
      totalHops = 0;
      pendingHops = 0;
      pendingWasmFallbackReason = null;
      overloadResetNeeded = false;
      dualMonoActive = false;
      wasmProbeRtf = null;
      webgpuProbeRtf = null;
      currentModelId = msg.modelId as ModelId;
      currentMeta = msg.meta;
      currentOrtBaseUrl = msg.ortBaseUrl as string;
      requestedBackend = msg.backend as ExecutionBackend;
      disableAutoFallback = Boolean(msg.disableAutoFallback);
      if (
        msg.musicStrength === 'off' ||
        msg.musicStrength === 'gentle' ||
        msg.musicStrength === 'balanced' ||
        msg.musicStrength === 'ultra'
      ) {
        currentMusicStrength = msg.musicStrength;
      }
      const rawBytes = msg.modelBytes as ArrayBuffer;
      retainedModelBytes = rawBytes.slice(0);

      contextSampleRate =
        typeof msg.contextSampleRate === 'number' && msg.contextSampleRate > 0
          ? msg.contextSampleRate
          : MODEL_CATALOG[currentModelId].sampleRate;
      workletHopSize =
        typeof msg.workletHopSize === 'number' && msg.workletHopSize > 0
          ? msg.workletHopSize
          : MODEL_CATALOG[currentModelId].hopSize;

      let next: StreamingAudioEngine;
      if (requestedBackend === 'webgpu' && !disableAutoFallback) {
        // 1. Initialize & benchmark WASM SIMD baseline first
        const wasmEngine = createEngine(currentModelId);
        await wasmEngine.init({
          modelBytes: retainedModelBytes.slice(0),
          meta: currentMeta,
          backend: 'wasm',
          ortBaseUrl: currentOrtBaseUrl,
        });
        const wasmResampler =
          contextSampleRate !== wasmEngine.sampleRate
            ? new StreamingStereoResampler(contextSampleRate, wasmEngine.sampleRate, workletHopSize, wasmEngine.hopSize)
            : null;
        const wasmProbe = await probeEngineRealtime(wasmEngine, wasmResampler, workletHopSize, contextSampleRate, 10);
        wasmProbeRtf = +wasmProbe.rtf.toFixed(3);

        // 2. Try WebGPU candidate and keep it ONLY if real-time safe AND strictly faster than WASM SIMD
        const gpuEngine = createEngine(currentModelId);
        try {
          await gpuEngine.init({
            modelBytes: rawBytes,
            meta: currentMeta,
            backend: 'webgpu',
            ortBaseUrl: currentOrtBaseUrl,
          });
          if (gpuEngine.activeBackend !== 'webgpu') {
            (wasmEngine as { fallbackReason: string | null }).fallbackReason =
              gpuEngine.fallbackReason ?? 'WebGPU unavailable; automatically using WASM SIMD';
            await gpuEngine.dispose().catch(() => {});
            next = wasmEngine;
            resampler = wasmResampler;
          } else {
            const gpuResampler =
              contextSampleRate !== gpuEngine.sampleRate
                ? new StreamingStereoResampler(contextSampleRate, gpuEngine.sampleRate, workletHopSize, gpuEngine.hopSize)
                : null;
            const gpuProbe = await probeEngineRealtime(gpuEngine, gpuResampler, workletHopSize, contextSampleRate);
            webgpuProbeRtf = +gpuProbe.rtf.toFixed(3);
            if (gpuProbe.ok && gpuProbe.rtf < wasmProbe.rtf) {
              await wasmEngine.dispose().catch(() => {});
              next = gpuEngine;
              resampler = gpuResampler;
            } else {
              await gpuEngine.dispose().catch(() => {});
              const reason = !gpuProbe.ok
                ? `WebGPU too slow for real-time (RTF ${gpuProbe.rtf.toFixed(2)}) vs WASM SIMD (RTF ${wasmProbe.rtf.toFixed(2)}); automatically using WASM SIMD`
                : `WASM SIMD (RTF ${wasmProbe.rtf.toFixed(2)}) is faster than WebGPU (RTF ${gpuProbe.rtf.toFixed(2)}) on this device; automatically using WASM SIMD`;
              (wasmEngine as { fallbackReason: string | null }).fallbackReason = reason;
              next = wasmEngine;
              resampler = wasmResampler;
            }
          }
        } catch (gpuErr) {
          await gpuEngine.dispose().catch(() => {});
          (wasmEngine as { fallbackReason: string | null }).fallbackReason = `WebGPU failed (${
            gpuErr instanceof Error ? gpuErr.message : String(gpuErr)
          }); automatically using WASM SIMD`;
          next = wasmEngine;
          resampler = wasmResampler;
        }
      } else {
        next = createEngine(currentModelId);
        await next.init({
          modelBytes: rawBytes,
          meta: currentMeta,
          backend: requestedBackend,
          ortBaseUrl: currentOrtBaseUrl,
        });
        if (contextSampleRate !== next.sampleRate) {
          resampler = new StreamingStereoResampler(
            contextSampleRate,
            next.sampleRate,
            workletHopSize,
            next.hopSize
          );
        }
        if (requestedBackend === 'wasm') {
          await warmupEngine(next, resampler, workletHopSize);
        }
      }

      engine = next;
      engine.setMusicStrength?.(currentMusicStrength);

      if (msg.audioPort) {
        attachAudioPort(msg.audioPort as MessagePort);
      }

      self.postMessage({
        type: 'READY',
        telemetry: computeTelemetry(),
      });
    } catch (err) {
      self.postMessage({
        type: 'ERROR',
        error: err instanceof Error ? err.message : String(err),
      });
    }
  } else if (msg.type === 'SET_MUSIC_STRENGTH') {
    if (
      msg.musicStrength === 'off' ||
      msg.musicStrength === 'gentle' ||
      msg.musicStrength === 'balanced' ||
      msg.musicStrength === 'ultra'
    ) {
      currentMusicStrength = msg.musicStrength;
      engine?.setMusicStrength?.(currentMusicStrength);
    }
  } else if (msg.type === 'ATTACH_PORT' && msg.audioPort) {
    attachAudioPort(msg.audioPort as MessagePort);
  } else if (msg.type === 'RESET') {
    engine?.reset();
    resampler?.reset();
    overloadResetNeeded = false;
    inferTimes = [];
  } else if (msg.type === 'DISPOSE') {
    if (audioPort) {
      audioPort.onmessage = null;
      audioPort.close();
      audioPort = null;
    }
    resampler = null;
    if (engine) {
      await engine.dispose();
      engine = null;
    }
    retainedModelBytes = null;
    self.postMessage({ type: 'DISPOSED' });
  }
};
