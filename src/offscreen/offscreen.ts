import type { MusicStrength } from '../dsp/audio-options';
import type { SfxProtectionMode } from '../dsp/sfx-arbiter';
import { computeWorkletHopSize, isOptionalModelId, MODEL_CATALOG } from '../worker/model-catalog';
import { loadModelWeights } from '../worker/model-store';
import type { ExecutionBackend, ModelId, WorkerTelemetry } from '../worker/engines/types';

interface ActiveGraph {
  id: number;
  modelId: ModelId;
  backend: ExecutionBackend;
  audioCtx: AudioContext;
  sourceNode: MediaStreamAudioSourceNode;
  workletNode: AudioWorkletNode;
  worker: Worker;
  initialTelemetry?: WorkerTelemetry;
}

let captureStream: MediaStream | null = null;
let activeGraph: ActiveGraph | null = null;
let nextGraphId = 1;
let keepAliveTimer: number | null = null;

let currentBypass = false;
let currentWetMix = 1.0;
let currentSmartScenes = true;
let currentMusicStrength: MusicStrength = 'balanced';
let currentSfxMode: SfxProtectionMode = 'extended';
let currentVoiceClarity = false;

async function fetchModelAsset(modelId: ModelId): Promise<{ modelBytes: ArrayBuffer; meta?: unknown }> {
  const spec = MODEL_CATALOG[modelId];
  let modelBytes: ArrayBuffer | null = null;

  if (isOptionalModelId(modelId)) {
    const stored = await loadModelWeights(modelId);
    if (stored) {
      modelBytes = stored.bytes.slice(0);
    } else if (spec.bundledUrl) {
      try {
        const resp = await fetch(chrome.runtime.getURL(spec.bundledUrl));
        if (!resp.ok) {
          throw new Error(modelId === 'stemgen_rt' ? 'STEMGEN_WEIGHTS_NOT_FOUND' : 'MODEL_WEIGHTS_NOT_FOUND');
        }
        modelBytes = await resp.arrayBuffer();
      } catch {
        throw new Error(modelId === 'stemgen_rt' ? 'STEMGEN_WEIGHTS_NOT_FOUND' : 'MODEL_WEIGHTS_NOT_FOUND');
      }
    } else {
      throw new Error('MODEL_WEIGHTS_NOT_FOUND');
    }
  } else {
    const resp = await fetch(chrome.runtime.getURL(spec.bundledUrl!));
    if (!resp.ok) {
      throw new Error(`Model file missing (${spec.bundledUrl}): HTTP ${resp.status}`);
    }
    modelBytes = await resp.arrayBuffer();
  }

  let meta: unknown;
  if (spec.bundledMetaUrl) {
    const mResp = await fetch(chrome.runtime.getURL(spec.bundledMetaUrl));
    if (!mResp.ok) {
      throw new Error(`Model metadata missing (${spec.bundledMetaUrl}): HTTP ${mResp.status}`);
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

  const spec = MODEL_CATALOG[modelId];
  const { modelBytes, meta } = await fetchModelAsset(modelId);

  const graphId = nextGraphId++;
  const ctxSampleRate = spec.sampleRate === 16000 ? 48000 : spec.sampleRate;
  const audioCtx = new AudioContext({ sampleRate: ctxSampleRate, latencyHint: 'balanced' });
  const workletHopSize = computeWorkletHopSize(modelId, audioCtx.sampleRate, backend);

  let sourceNode: MediaStreamAudioSourceNode | null = null;
  let workletNode: AudioWorkletNode | null = null;
  let worker: Worker | null = null;

  try {
    await audioCtx.audioWorklet.addModule(chrome.runtime.getURL('worklet/audio-bridge-processor.js'));

    worker = new Worker(chrome.runtime.getURL('worker/inference-worker.js'), { type: 'module' });
    const channel = new MessageChannel();

    const readyTelemetry = await new Promise<WorkerTelemetry | undefined>((resolve, reject) => {
      if (!worker) return reject(new Error('Worker missing'));
      const timer = setTimeout(() => reject(new Error('Worker initialization timeout')), 20000);
      worker.onmessage = (ev: MessageEvent) => {
        const msg = ev.data;
        if (msg?.type === 'READY') {
          clearTimeout(timer);
          resolve(msg.telemetry as WorkerTelemetry | undefined);
        } else if (msg?.type === 'TELEMETRY') {
          if (activeGraph?.id === graphId) {
            sendStatus({ graphId, telemetry: msg.telemetry as WorkerTelemetry, heapMb: getHeapMb() });
          }
        } else if (msg?.type === 'ERROR') {
          clearTimeout(timer);
          if (activeGraph?.id === graphId) {
            sendStatus({ graphId, error: msg.error });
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
          contextSampleRate: audioCtx.sampleRate,
          workletHopSize,
          musicStrength: currentMusicStrength,
          ortBaseUrl: chrome.runtime.getURL('ort/'),
          audioPort: channel.port1,
        },
        [modelBytes, channel.port1]
      );
    });

    const effectiveDelaySamples =
      readyTelemetry?.effectiveAlgorithmicDelaySamples ?? spec.algorithmicDelaySamples;

    sourceNode = audioCtx.createMediaStreamSource(captureStream);
    workletNode = new AudioWorkletNode(audioCtx, 'audio-bridge-processor', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [2],
      channelCount: 2,
      channelCountMode: 'explicit',
      processorOptions: {
        hopSize: workletHopSize,
        algorithmicDelaySamples: effectiveDelaySamples,
        bypass: currentBypass,
        wetMix: currentWetMix,
        smartScenes: currentSmartScenes,
        musicStrength: currentMusicStrength,
        sfxMode: currentSfxMode,
        voiceClarity: currentVoiceClarity,
      },
    });

    workletNode.port.onmessage = (ev: MessageEvent) => {
      if (activeGraph?.id !== graphId) return;
      const msg = ev.data;
      if (msg?.type === 'WORKLET_STATS') {
        const ctxAny = audioCtx as AudioContext & { outputLatency?: number };
        sendStatus({
          graphId,
          statsSeq: msg.statsSeq,
          underruns: msg.underruns,
          measuredDelaySamples: msg.measuredDelaySamples,
          measuredLatencyMs: msg.measuredLatencyMs,
          audioCtxBaseLatencyMs: +((audioCtx.baseLatency || 0) * 1000).toFixed(1),
          audioCtxOutputLatencyMs: +((ctxAny.outputLatency || 0) * 1000).toFixed(1),
          musicGate: typeof msg.musicGate === 'number' ? msg.musicGate : null,
          musicReductionDb: typeof msg.musicReductionDb === 'number' ? msg.musicReductionDb : null,
          sceneTelemetry: msg.sceneTelemetry ?? null,
          audioMetrics: msg.audioMetrics,
          heapMb: getHeapMb(),
        });
      }
    };

    workletNode.port.postMessage({ type: 'ATTACH_WORKER_PORT', port: channel.port2 }, [channel.port2]);
    sourceNode.connect(workletNode);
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
      initialTelemetry: readyTelemetry,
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
  if (prev) {
    try {
      prev.workletNode.disconnect();
    } catch {}
  }
  next.workletNode.connect(next.audioCtx.destination);
  activeGraph = next;
  if (next.initialTelemetry) {
    sendStatus({ graphId: next.id, telemetry: next.initialTelemetry, heapMb: getHeapMb() });
  }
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
        if (!(msg.modelId in MODEL_CATALOG)) {
          throw new Error('INVALID_MODEL');
        }
        await teardownAll();
        currentBypass = Boolean(msg.bypass);
        currentSmartScenes = typeof msg.smartScenes === 'boolean' ? msg.smartScenes : true;
        currentMusicStrength =
          msg.musicStrength === 'off' ||
          msg.musicStrength === 'gentle' ||
          msg.musicStrength === 'balanced' ||
          msg.musicStrength === 'ultra'
            ? msg.musicStrength
            : 'balanced';
        currentSfxMode =
          msg.sfxMode === 'off' || msg.sfxMode === 'standard' || msg.sfxMode === 'extended'
            ? msg.sfxMode
            : 'extended';
        currentVoiceClarity = Boolean(msg.voiceClarity);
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

        sendResponse({ ok: true, activeGraphId: activeGraph?.id ?? 0 });
      } catch (err) {
        await teardownAll();
        sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (msg.type === 'OFFSCREEN_SWITCH_ENGINE') {
      if (!(msg.modelId in MODEL_CATALOG)) {
        sendResponse({
          ok: false,
          error: 'INVALID_MODEL',
          activeModelId: activeGraph?.modelId ?? null,
          activeGraphId: activeGraph?.id ?? 0,
        });
        return;
      }
      try {
        await switchAudioGraph(msg.modelId as ModelId, msg.backend as ExecutionBackend);
        sendResponse({
          ok: true,
          activeModelId: activeGraph?.modelId ?? null,
          activeGraphId: activeGraph?.id ?? 0,
        });
      } catch (err) {
        sendResponse({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          activeModelId: activeGraph?.modelId ?? null,
          activeGraphId: activeGraph?.id ?? 0,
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

    if (msg.type === 'OFFSCREEN_SET_SMART_SCENES') {
      currentSmartScenes = Boolean(msg.enabled);
      activeGraph?.workletNode.port.postMessage({ type: 'SET_SMART_SCENES', enabled: currentSmartScenes });
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === 'OFFSCREEN_SET_AUDIO_OPTIONS') {
      if (
        msg.musicStrength === 'off' ||
        msg.musicStrength === 'gentle' ||
        msg.musicStrength === 'balanced' ||
        msg.musicStrength === 'ultra'
      ) {
        currentMusicStrength = msg.musicStrength;
        activeGraph?.worker.postMessage({
          type: 'SET_MUSIC_STRENGTH',
          musicStrength: currentMusicStrength,
        });
      }
      if (msg.sfxMode === 'off' || msg.sfxMode === 'standard' || msg.sfxMode === 'extended') {
        currentSfxMode = msg.sfxMode;
      }
      if (typeof msg.voiceClarity === 'boolean') {
        currentVoiceClarity = msg.voiceClarity;
      }
      activeGraph?.workletNode.port.postMessage({
        type: 'SET_AUDIO_OPTIONS',
        musicStrength: currentMusicStrength,
        sfxMode: currentSfxMode,
        voiceClarity: currentVoiceClarity,
      });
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
