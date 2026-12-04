import { loadStemgenWeights } from '../worker/model-store';
import type { ExecutionBackend, ModelId, WorkerTelemetry } from '../worker/engines/types';

const MODEL_SPEC: Record<
  ModelId,
  { sampleRate: number; hopSize: number; algorithmicDelaySamples: number; url: string; metaUrl?: string }
> = {
  stemgen_rt: {
    sampleRate: 44100,
    hopSize: 128,
    algorithmicDelaySamples: 128,
    url: 'models/non-commercial/stemgen_rt_vocals.onnx',
  },
  dpdfnet_hr: {
    sampleRate: 48000,
    hopSize: 480,
    algorithmicDelaySamples: 2400,
    url: 'models/permissive/dpdfnet2_48khz_hr.onnx',
    metaUrl: 'models/permissive/dpdfnet2_48khz_hr.meta.json',
  },
  fastenhancer: {
    sampleRate: 48000,
    hopSize: 512,
    algorithmicDelaySamples: 512,
    url: 'models/permissive/fastenhancer_s.onnx',
  },
};

interface ActiveGraph {
  id: number;
  modelId: ModelId;
  backend: ExecutionBackend;
  audioCtx: AudioContext;
  sourceNode: MediaStreamAudioSourceNode;
  workletNode: AudioWorkletNode;
  worker: Worker;
}

let captureStream: MediaStream | null = null;
let activeGraph: ActiveGraph | null = null;
let nextGraphId = 1;
let keepAliveTimer: number | null = null;

let currentBypass = false;
let currentWetMix = 1.0;

async function fetchModelAsset(modelId: ModelId): Promise<{ modelBytes: ArrayBuffer; meta?: unknown }> {
  const spec = MODEL_SPEC[modelId];
  let modelBytes: ArrayBuffer | null = null;

  if (modelId === 'stemgen_rt') {
    const stored = await loadStemgenWeights();
    if (stored) {
      modelBytes = stored.bytes.slice(0);
    } else {
      try {
        const resp = await fetch(chrome.runtime.getURL(spec.url));
        if (!resp.ok) {
          throw new Error('STEMGEN_WEIGHTS_NOT_FOUND');
        }
        modelBytes = await resp.arrayBuffer();
      } catch {
        throw new Error('STEMGEN_WEIGHTS_NOT_FOUND');
      }
    }
  } else {
    const resp = await fetch(chrome.runtime.getURL(spec.url));
    if (!resp.ok) {
      throw new Error(`Model file missing (${spec.url}): HTTP ${resp.status}`);
    }
    modelBytes = await resp.arrayBuffer();
  }

  let meta: unknown;
  if (spec.metaUrl) {
    const mResp = await fetch(chrome.runtime.getURL(spec.metaUrl));
    if (!mResp.ok) {
      throw new Error(`Model metadata missing (${spec.metaUrl}): HTTP ${mResp.status}`);
    }
    meta = await mResp.json();
  }

  return { modelBytes, meta };
}

function getHeapMb(): number | null {
  const perf = performance as Performance & { memory?: { usedJSHeapSize: number } };
  if (perf.memory && typeof perf.memory.usedJSHeapSize === 'number') {
    return Math.round((perf.memory.usedJSHeapSize / (1024 * 1024)) * 10) / 10;
  }
  return null;
}

function sendStatus(payload: Record<string, unknown>): void {
  chrome.runtime.sendMessage({ type: 'OFFSCREEN_STATUS', ...payload }).catch(() => {});
}

async function teardownGraph(graph: ActiveGraph | null): Promise<void> {
  if (!graph) return;
  try {
    graph.sourceNode.disconnect();
  } catch {}
  try {
    graph.workletNode.port.onmessage = null;
    graph.workletNode.disconnect();
  } catch {}
  try {
    graph.worker.onmessage = null;
    graph.worker.onerror = null;
    graph.worker.postMessage({ type: 'DISPOSE' });
    graph.worker.terminate();
  } catch {}
  await graph.audioCtx.close().catch(() => {});
}

async function teardownAll(): Promise<void> {
  if (keepAliveTimer !== null) {
    clearInterval(keepAliveTimer);
    keepAliveTimer = null;
  }
  const prev = activeGraph;
  activeGraph = null;
  await teardownGraph(prev);
  if (captureStream) {
    for (const track of captureStream.getTracks()) {
      track.onended = null;
      track.stop();
    }
    captureStream = null;
  }
}

/**
 * Prepare a new AudioContext + AudioWorklet + Worker graph BEFORE touching `activeGraph`.
 * If any step fails, any partially created resources are cleaned up and `activeGraph`
 * remains completely intact and playing audio.
 */
async function buildAudioGraph(modelId: ModelId, backend: ExecutionBackend): Promise<ActiveGraph> {
  if (!captureStream) throw new Error('No active capture stream');

  const spec = MODEL_SPEC[modelId];
  const { modelBytes, meta } = await fetchModelAsset(modelId);

  const graphId = nextGraphId++;
  const audioCtx = new AudioContext({ sampleRate: spec.sampleRate, latencyHint: 'interactive' });
  let sourceNode: MediaStreamAudioSourceNode | null = null;
  let workletNode: AudioWorkletNode | null = null;
  let worker: Worker | null = null;

  try {
    await audioCtx.audioWorklet.addModule(chrome.runtime.getURL('worklet/audio-bridge-processor.js'));

    sourceNode = audioCtx.createMediaStreamSource(captureStream);
    workletNode = new AudioWorkletNode(audioCtx, 'audio-bridge-processor', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [2],
      channelCount: 2,
      channelCountMode: 'explicit',
      processorOptions: {
        hopSize: spec.hopSize,
        algorithmicDelaySamples: spec.algorithmicDelaySamples,
        bypass: currentBypass,
        wetMix: currentWetMix,
      },
    });

    worker = new Worker(chrome.runtime.getURL('worker/inference-worker.js'), { type: 'module' });
    const channel = new MessageChannel();

    await new Promise<void>((resolve, reject) => {
      if (!worker) return reject(new Error('Worker missing'));
      const timer = setTimeout(() => reject(new Error('Worker initialization timeout')), 20000);
      worker.onmessage = (ev: MessageEvent) => {
        const msg = ev.data;
        if (msg?.type === 'READY') {
          clearTimeout(timer);
          if (msg.telemetry) {
            sendStatus({ telemetry: msg.telemetry as WorkerTelemetry, heapMb: getHeapMb() });
          }
          resolve();
        } else if (msg?.type === 'TELEMETRY') {
          if (activeGraph?.id === graphId) {
            sendStatus({ telemetry: msg.telemetry as WorkerTelemetry, heapMb: getHeapMb() });
          }
        } else if (msg?.type === 'ERROR') {
          clearTimeout(timer);
          if (activeGraph?.id === graphId) {
            sendStatus({ error: msg.error });
          }
          reject(new Error(String(msg.error)));
        }
      };
      worker.onerror = (err) => {
        clearTimeout(timer);
        reject(new Error(err.message || 'Worker error'));
      };

      worker.postMessage(
        {
          type: 'INIT',
          modelId,
          backend,
          modelBytes,
          meta,
          ortBaseUrl: chrome.runtime.getURL('ort/'),
          audioPort: channel.port1,
        },
        [modelBytes, channel.port1]
      );
    });

    workletNode.port.onmessage = (ev: MessageEvent) => {
      if (activeGraph?.id !== graphId) return;
      const msg = ev.data;
      if (msg?.type === 'WORKLET_STATS') {
        sendStatus({
          underruns: msg.underruns,
          measuredDelaySamples: msg.measuredDelaySamples,
          measuredLatencyMs: msg.measuredLatencyMs,
          audioMetrics: msg.audioMetrics,
          heapMb: getHeapMb(),
        });
      }
    };

    workletNode.port.postMessage({ type: 'ATTACH_WORKER_PORT', port: channel.port2 }, [channel.port2]);
    sourceNode.connect(workletNode);
    workletNode.connect(audioCtx.destination);
    if (audioCtx.state === 'suspended') {
      await audioCtx.resume();
    }

    return {
      id: graphId,
      modelId,
      backend,
      audioCtx,
      sourceNode,
      workletNode,
      worker,
    };
  } catch (err) {
    try {
      sourceNode?.disconnect();
    } catch {}
    try {
      workletNode?.disconnect();
    } catch {}
    try {
      worker?.terminate();
    } catch {}
    await audioCtx.close().catch(() => {});
    throw err;
  }
}

async function switchAudioGraph(modelId: ModelId, backend: ExecutionBackend): Promise<void> {
  const prev = activeGraph;
  const next = await buildAudioGraph(modelId, backend);
  activeGraph = next;
  if (prev) {
    await teardownGraph(prev);
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) return false;
  if (!msg || typeof msg !== 'object') return false;

  (async () => {
    if (msg.type === 'OFFSCREEN_START') {
      try {
        if (typeof msg.streamId !== 'string' || msg.streamId.length === 0) {
          throw new Error('INVALID_STREAM_ID');
        }
        if (!(msg.modelId in MODEL_SPEC)) {
          throw new Error('INVALID_MODEL');
        }
        await teardownAll();
        currentBypass = Boolean(msg.bypass);
        currentWetMix =
          typeof msg.wetMix === 'number' && Number.isFinite(msg.wetMix)
            ? Math.max(0, Math.min(1, msg.wetMix))
            : 1.0;

        captureStream = await navigator.mediaDevices.getUserMedia({
          audio: {
            mandatory: {
              chromeMediaSource: 'tab',
              chromeMediaSourceId: msg.streamId,
            },
          } as unknown as MediaTrackConstraints,
          video: false,
        });

        for (const track of captureStream.getAudioTracks()) {
          track.onended = () => {
            sendStatus({ error: 'TAB_AUDIO_ENDED' });
          };
        }

        await switchAudioGraph(msg.modelId as ModelId, msg.backend as ExecutionBackend);

        keepAliveTimer = window.setInterval(() => {
          chrome.runtime.sendMessage({ type: 'OFFSCREEN_KEEPALIVE' }).catch(() => {});
        }, 20000);

        sendResponse({ ok: true });
      } catch (err) {
        await teardownAll();
        sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (msg.type === 'OFFSCREEN_SWITCH_ENGINE') {
      if (!(msg.modelId in MODEL_SPEC)) {
        sendResponse({ ok: false, error: 'INVALID_MODEL', activeModelId: activeGraph?.modelId ?? null });
        return;
      }
      try {
        await switchAudioGraph(msg.modelId as ModelId, msg.backend as ExecutionBackend);
        sendResponse({ ok: true, activeModelId: activeGraph?.modelId ?? null });
      } catch (err) {
        // Previous activeGraph remains intact and playing audio!
        sendResponse({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          activeModelId: activeGraph?.modelId ?? null,
        });
      }
      return;
    }

    if (msg.type === 'OFFSCREEN_SET_BYPASS') {
      currentBypass = Boolean(msg.bypass);
      activeGraph?.workletNode.port.postMessage({ type: 'SET_BYPASS', bypass: currentBypass });
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === 'OFFSCREEN_SET_WET_MIX') {
      currentWetMix = Number(msg.wetMix);
      activeGraph?.workletNode.port.postMessage({ type: 'SET_WET_MIX', wetMix: currentWetMix });
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === 'OFFSCREEN_SOFT_RESET') {
      activeGraph?.workletNode.port.postMessage({ type: 'RESET' });
      activeGraph?.worker.postMessage({ type: 'RESET' });
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === 'OFFSCREEN_STOP') {
      await teardownAll();
      sendResponse({ ok: true });
    }
  })();

  return true;
});
