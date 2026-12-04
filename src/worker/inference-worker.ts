import { StemgenEngine } from './engines/stemgen-engine';
import { DpdfNetEngine } from './engines/dpdfnet-engine';
import { FastEnhancerEngine } from './engines/fastenhancer-engine';
import type { ExecutionBackend, ModelId, StreamingAudioEngine, WorkerTelemetry } from './engines/types';

let engine: StreamingAudioEngine | null = null;
let audioPort: MessagePort | null = null;
let inferTimes: number[] = [];
let totalHops = 0;
let lastTelemetryAt = 0;
let dualMonoActive = false;
let requestedBackend: ExecutionBackend = 'wasm';
let processingQueue: Promise<void> = Promise.resolve();

function createEngine(modelId: ModelId): StreamingAudioEngine {
  switch (modelId) {
    case 'stemgen_rt':
      return new StemgenEngine();
    case 'dpdfnet_hr':
      return new DpdfNetEngine();
    case 'fastenhancer':
      return new FastEnhancerEngine();
  }
}

function computeTelemetry(): WorkerTelemetry | null {
  if (!engine) return null;
  const sorted = [...inferTimes].sort((a, b) => a - b);
  const sum = inferTimes.reduce((a, b) => a + b, 0);
  const avg = inferTimes.length ? sum / inferTimes.length : 0;
  const p95 = sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] : 0;
  const hopDurationMs = (engine.hopSize / engine.sampleRate) * 1000;
  return {
    modelId: engine.id,
    requestedBackend,
    activeBackend: engine.activeBackend,
    fallbackReason: engine.fallbackReason,
    sampleRate: engine.sampleRate,
    hopSize: engine.hopSize,
    algorithmicDelaySamples: engine.algorithmicDelaySamples,
    avgInferMs: avg,
    p95InferMs: p95,
    rtf: hopDurationMs > 0 ? avg / hopDurationMs : 0,
    dualMonoActive,
    totalHops,
  };
}

function attachAudioPort(port: MessagePort): void {
  if (audioPort) {
    audioPort.onmessage = null;
    audioPort.close();
  }
  audioPort = port;
  audioPort.onmessage = (ev: MessageEvent) => {
    const msg = ev.data;
    if (!msg || msg.type !== 'HOP') return;

    processingQueue = processingQueue.then(async () => {
      if (!engine || !audioPort) return;
      try {
        const res = await engine.processHop(msg.left as Float32Array, msg.right as Float32Array);
        dualMonoActive = res.dualMonoDeduped;
        totalHops += 1;
        inferTimes.push(res.inferenceMs);
        if (inferTimes.length > 100) inferTimes.shift();

        const outL = new Float32Array(res.left);
        const outR = new Float32Array(res.right);
        audioPort.postMessage(
          { type: 'HOP_OUT', left: outL, right: outR, seq: msg.seq },
          [outL.buffer, outR.buffer]
        );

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
      inferTimes = [];
      totalHops = 0;
      dualMonoActive = false;
      requestedBackend = msg.backend as ExecutionBackend;

      const next = createEngine(msg.modelId as ModelId);
      await next.init({
        modelBytes: msg.modelBytes as ArrayBuffer,
        meta: msg.meta,
        backend: requestedBackend,
        ortBaseUrl: msg.ortBaseUrl as string,
      });
      engine = next;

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
  } else if (msg.type === 'ATTACH_PORT' && msg.audioPort) {
    attachAudioPort(msg.audioPort as MessagePort);
  } else if (msg.type === 'RESET') {
    engine?.reset();
    inferTimes = [];
  } else if (msg.type === 'DISPOSE') {
    if (audioPort) {
      audioPort.onmessage = null;
      audioPort.close();
      audioPort = null;
    }
    if (engine) {
      await engine.dispose();
      engine = null;
    }
    self.postMessage({ type: 'DISPOSED' });
  }
};
