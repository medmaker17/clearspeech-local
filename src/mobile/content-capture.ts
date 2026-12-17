import type { MusicStrength } from '../dsp/audio-options';
import type { SfxProtectionMode } from '../dsp/sfx-arbiter';
import { computeWorkletHopSize, MODEL_CATALOG } from '../worker/model-catalog';
import type { ExecutionBackend, ModelId, WorkerTelemetry } from '../worker/engines/types';

declare const __MOBILE_TARGET__: 'chromium' | 'firefox';

interface MediaHandle {
  audioCtx: AudioContext;
  sourceNode: MediaElementAudioSourceNode;
  passthroughGain: GainNode;
  workletLoaded: boolean;
}

interface ActiveMobileGraph {
  id: number;
  mediaEl: HTMLMediaElement;
  handle: MediaHandle;
  modelId: ModelId;
  backend: ExecutionBackend;
  workletNode: AudioWorkletNode;
  cleanupTransport: () => void;
  resetTransport: () => void;
}

const extApi = (globalThis as { browser?: typeof chrome }).browser ?? chrome;
const GUARD_KEY = '__CLEARSPEECH_MOBILE_CAPTURE__';

if (!(window as unknown as Record<string, unknown>)[GUARD_KEY]) {
  (window as unknown as Record<string, unknown>)[GUARD_KEY] = true;

  const mediaHandles = new WeakMap<HTMLMediaElement, MediaHandle>();
  let activeGraph: ActiveMobileGraph | null = null;
  let nextGraphId = 1;
  let currentBypass = false;
  let currentWetMix = 1.0;
  let currentSmartScenes = true;
  let currentMusicStrength: MusicStrength = 'balanced';
  let currentSfxMode: SfxProtectionMode = 'extended';
  let currentVoiceClarity = false;
  let silenceStartMs: number | null = null;
  let lastWarning: string | null = null;

  // Chromium hidden extension-origin worker iframe state
  const extOrigin = new URL(extApi.runtime.getURL('')).origin;
  let workerFrame: HTMLIFrameElement | null = null;
  let workerFrameToken: string | null = null;
  let workerFrameReady: Promise<void> | null = null;
  let nextReqId = 1;
  const pendingFrameReqs = new Map<
    number,
    { resolve: (t?: WorkerTelemetry) => void; reject: (e: Error) => void; timer: number }
  >();

  function sendStatus(payload: Record<string, unknown>): void {
    extApi.runtime.sendMessage({ type: 'MOBILE_STATUS', ...payload }).catch(() => {});
  }

  function collectMediaElements(root: Document | ShadowRoot, out: HTMLMediaElement[]): void {
    const els = root.querySelectorAll('video, audio');
    els.forEach((el) => out.push(el as HTMLMediaElement));
    root.querySelectorAll('*').forEach((node) => {
      if (node.shadowRoot) {
        collectMediaElements(node.shadowRoot, out);
      }
    });
  }

  function findBestMediaElement(): HTMLMediaElement | null {
    const all: HTMLMediaElement[] = [];
    collectMediaElements(document, all);
    if (all.length === 0) return null;

    const playing = all.find((el) => !el.paused && !el.ended && el.readyState >= 2);
    if (playing) return playing;

    const video = all.find((el) => el.tagName === 'VIDEO');
    return video ?? all[0];
  }

  function getOrCreateMediaHandle(el: HTMLMediaElement): MediaHandle {
    const existing = mediaHandles.get(el);
    if (existing) return existing;

    const audioCtx = new AudioContext({ latencyHint: 'balanced' });
    const sourceNode = audioCtx.createMediaElementSource(el);
    const passthroughGain = audioCtx.createGain();
    passthroughGain.gain.value = 1.0;
    sourceNode.connect(passthroughGain);
    passthroughGain.connect(audioCtx.destination);

    const handle: MediaHandle = {
      audioCtx,
      sourceNode,
      passthroughGain,
      workletLoaded: false,
    };
    mediaHandles.set(el, handle);
    return handle;
  }

  function getHeapMb(): number | null {
    const perf = performance as Performance & { memory?: { usedJSHeapSize: number } };
    if (perf.memory && typeof perf.memory.usedJSHeapSize === 'number') {
      return Math.round((perf.memory.usedJSHeapSize / (1024 * 1024)) * 10) / 10;
    }
    return null;
  }

  function destroyChromiumFrame(): void {
    for (const [, pending] of pendingFrameReqs) {
      clearTimeout(pending.timer);
      pending.reject(new Error('FRAME_CLOSED'));
    }
    pendingFrameReqs.clear();
    if (workerFrame) {
      try {
        if (workerFrame.contentWindow && workerFrameToken) {
          workerFrame.contentWindow.postMessage(
            { type: 'DISPOSE_WORKER', token: workerFrameToken },
            extOrigin
          );
        }
      } catch {}
      workerFrame.remove();
      workerFrame = null;
    }
    workerFrameToken = null;
    workerFrameReady = null;
  }

  window.addEventListener('message', (ev: MessageEvent) => {
    if (!workerFrame || ev.source !== workerFrame.contentWindow || ev.origin !== extOrigin) return;
    const msg = ev.data;
    if (!msg || typeof msg !== 'object' || msg.token !== workerFrameToken) return;

    if (msg.type === 'WORKER_INIT_OK') {
      const pending = pendingFrameReqs.get(Number(msg.reqId));
      if (pending) {
        clearTimeout(pending.timer);
        pendingFrameReqs.delete(Number(msg.reqId));
        pending.resolve(msg.telemetry as WorkerTelemetry | undefined);
      }
    } else if (msg.type === 'WORKER_INIT_ERR') {
      const pending = pendingFrameReqs.get(Number(msg.reqId));
      if (pending) {
        clearTimeout(pending.timer);
        pendingFrameReqs.delete(Number(msg.reqId));
        pending.reject(new Error(String(msg.error || 'WORKER_INIT_ERR')));
      }
    } else if (msg.type === 'WORKER_TELEMETRY') {
      sendStatus({ telemetry: msg.telemetry, heapMb: getHeapMb() });
    } else if (msg.type === 'WORKER_ERROR') {
      sendStatus({ error: String(msg.error || 'WORKER_ERROR') });
    }
  });

  async function ensureChromiumFrame(): Promise<void> {
    if (workerFrame && workerFrameReady) {
      return workerFrameReady;
    }
    const tokenBytes = new Uint8Array(16);
    crypto.getRandomValues(tokenBytes);
    const token = Array.from(tokenBytes, (b) => b.toString(16).padStart(2, '0')).join('');
    workerFrameToken = token;

    const reg = (await extApi.runtime.sendMessage({
      type: 'MOBILE_REGISTER_TOKEN',
      token,
    })) as { ok?: boolean };
    if (!reg?.ok) {
      throw new Error('TOKEN_REGISTER_FAILED');
    }

    const iframe = document.createElement('iframe');
    iframe.src = extApi.runtime.getURL('mobile-frame.html');
    iframe.style.cssText =
      'position:fixed;width:0;height:0;border:0;opacity:0;pointer-events:none;z-index:-1;';
    iframe.setAttribute('aria-hidden', 'true');
    workerFrame = iframe;

    workerFrameReady = new Promise<void>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        window.removeEventListener('message', onReady);
        reject(new Error('CSP_FRAME_BLOCKED'));
      }, 8000);

      function onReady(ev: MessageEvent): void {
        if (ev.source !== iframe.contentWindow || ev.origin !== extOrigin) return;
        const m = ev.data;
        if (!m || typeof m !== 'object') return;
        if (m.type === 'FRAME_BOOTED') {
          iframe.contentWindow?.postMessage({ type: 'FRAME_AUTH', token }, extOrigin);
          return;
        }
        if (m.token !== token) return;
        if (m.type === 'FRAME_READY') {
          clearTimeout(timer);
          window.removeEventListener('message', onReady);
          resolve();
        } else if (m.type === 'FRAME_ERROR') {
          clearTimeout(timer);
          window.removeEventListener('message', onReady);
          reject(new Error(String(m.error || 'CSP_FRAME_BLOCKED')));
        }
      }

      window.addEventListener('message', onReady);
      iframe.addEventListener('error', () => {
        clearTimeout(timer);
        window.removeEventListener('message', onReady);
        reject(new Error('CSP_FRAME_BLOCKED'));
      });
    });

    (document.body ?? document.documentElement).appendChild(iframe);
    return workerFrameReady;
  }

  async function buildMobileGraph(
    mediaEl: HTMLMediaElement,
    modelId: ModelId,
    backend: ExecutionBackend,
    isSwitch: boolean
  ): Promise<ActiveMobileGraph> {
    if ((mediaEl as HTMLMediaElement & { mediaKeys?: unknown }).mediaKeys != null) {
      throw new Error('DRM_PROTECTED');
    }

    const handle = getOrCreateMediaHandle(mediaEl);
    if (handle.audioCtx.state === 'suspended') {
      await handle.audioCtx.resume();
    }

    if (!handle.workletLoaded) {
      try {
        await handle.audioCtx.audioWorklet.addModule(
          extApi.runtime.getURL('worklet/audio-bridge-processor.js')
        );
        handle.workletLoaded = true;
      } catch {
        throw new Error('CSP_WORKLET_BLOCKED');
      }
    }

    const spec = MODEL_CATALOG[modelId];
    const contextSampleRate = handle.audioCtx.sampleRate;
    const workletHopSize = computeWorkletHopSize(modelId, contextSampleRate, backend);
    const channel = new MessageChannel();

    let telemetry: WorkerTelemetry | undefined;
    let cleanupTransport = () => {};
    let resetTransport = () => {};

    if (__MOBILE_TARGET__ === 'chromium') {
      await ensureChromiumFrame();
      const reqId = nextReqId++;
      telemetry = await new Promise<WorkerTelemetry | undefined>((resolve, reject) => {
        const timer = window.setTimeout(() => {
          pendingFrameReqs.delete(reqId);
          reject(new Error('Worker initialization timeout'));
        }, 20000);
        pendingFrameReqs.set(reqId, { resolve, reject, timer });
        workerFrame!.contentWindow!.postMessage(
          {
            type: isSwitch ? 'SWITCH_WORKER' : 'INIT_WORKER',
            token: workerFrameToken,
            reqId,
            modelId,
            backend,
            contextSampleRate,
            workletHopSize,
            musicStrength: currentMusicStrength,
          },
          extOrigin,
          [channel.port1]
        );
      });
      resetTransport = () => {
        workerFrame?.contentWindow?.postMessage(
          { type: 'RESET_WORKER', token: workerFrameToken },
          extOrigin
        );
      };
      cleanupTransport = () => {};
    } else {
      // Firefox Android: background event page hosts the ONNX Worker directly (no iframe injected)
      const bgPort = extApi.runtime.connect({ name: 'clearspeech-mobile-audio' });
      telemetry = await new Promise<WorkerTelemetry | undefined>((resolve, reject) => {
        const timer = window.setTimeout(() => reject(new Error('Worker initialization timeout')), 20000);
        bgPort.onMessage.addListener((msg: {
          type?: string;
          telemetry?: WorkerTelemetry;
          error?: string;
          left?: number[];
          right?: number[];
          seq?: number;
        }) => {
          if (msg?.type === 'READY') {
            clearTimeout(timer);
            resolve(msg.telemetry);
          } else if (msg?.type === 'TELEMETRY') {
            sendStatus({ telemetry: msg.telemetry, heapMb: getHeapMb() });
          } else if (msg?.type === 'ERROR') {
            clearTimeout(timer);
            sendStatus({ error: msg.error || 'WORKER_ERROR' });
            reject(new Error(msg.error || 'WORKER_ERROR'));
          } else if (msg?.type === 'HOP_OUT' && msg.left && msg.right) {
            const outL = new Float32Array(msg.left);
            const outR = new Float32Array(msg.right);
            channel.port1.postMessage(
              { type: 'HOP_OUT', left: outL, right: outR, seq: msg.seq },
              [outL.buffer, outR.buffer]
            );
          }
        });
        bgPort.postMessage({
          type: 'INIT',
          modelId,
          backend,
          contextSampleRate,
          workletHopSize,
          musicStrength: currentMusicStrength,
        });
      });

      channel.port1.onmessage = (ev: MessageEvent) => {
        const m = ev.data;
        if (m?.type === 'HOP') {
          bgPort.postMessage({
            type: 'HOP',
            left: Array.from(m.left as Float32Array),
            right: Array.from(m.right as Float32Array),
            seq: m.seq,
          });
        }
      };
      channel.port1.start();

      resetTransport = () => {
        try {
          bgPort.postMessage({ type: 'RESET' });
        } catch {}
      };
      cleanupTransport = () => {
        try {
          channel.port1.onmessage = null;
          channel.port1.close();
        } catch {}
        try {
          bgPort.disconnect();
        } catch {}
      };
    }

    const graphId = nextGraphId++;
    const effectiveDelaySamples =
      telemetry?.effectiveAlgorithmicDelaySamples ?? spec.algorithmicDelaySamples;

    const workletNode = new AudioWorkletNode(handle.audioCtx, 'audio-bridge-processor', {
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
        const metrics = msg.audioMetrics as { inputRms: number; outputRms: number; diffRms: number };
        const isPlayingUnmuted =
          !mediaEl.paused && !mediaEl.muted && mediaEl.volume > 0 && mediaEl.currentTime > 0.5;
        let warning: string | null = null;
        if (isPlayingUnmuted && metrics.inputRms < 1e-6) {
          if (silenceStartMs === null) silenceStartMs = Date.now();
          else if (Date.now() - silenceStartMs >= 2500) warning = 'CROSS_ORIGIN_SILENCE';
        } else {
          silenceStartMs = null;
        }
        lastWarning = warning;
        sendStatus({
          graphId,
          statsSeq: msg.statsSeq,
          underruns: msg.underruns,
          measuredDelaySamples: msg.measuredDelaySamples,
          measuredLatencyMs: msg.measuredLatencyMs,
          musicGate: typeof msg.musicGate === 'number' ? msg.musicGate : null,
          musicReductionDb: typeof msg.musicReductionDb === 'number' ? msg.musicReductionDb : null,
          sceneTelemetry: msg.sceneTelemetry ?? null,
          audioMetrics: metrics,
          heapMb: getHeapMb(),
          warning: lastWarning,
        });
      }
    };

    workletNode.port.postMessage({ type: 'ATTACH_WORKER_PORT', port: channel.port2 }, [channel.port2]);

    if (telemetry) {
      sendStatus({ graphId, telemetry, heapMb: getHeapMb() });
    }

    return {
      id: graphId,
      mediaEl,
      handle,
      modelId,
      backend,
      workletNode,
      cleanupTransport,
      resetTransport,
    };
  }

  function activateGraph(next: ActiveMobileGraph, prev: ActiveMobileGraph | null): void {
    const { sourceNode, passthroughGain, audioCtx } = next.handle;
    try {
      sourceNode.disconnect(passthroughGain);
    } catch {}
    if (prev) {
      try {
        prev.workletNode.port.onmessage = null;
        sourceNode.disconnect(prev.workletNode);
        prev.workletNode.disconnect();
      } catch {}
      prev.cleanupTransport();
    }
    sourceNode.connect(next.workletNode);
    next.workletNode.connect(audioCtx.destination);
    activeGraph = next;
  }

  function stopCaptureGraph(): void {
    silenceStartMs = null;
    lastWarning = null;
    const prev = activeGraph;
    activeGraph = null;
    if (prev) {
      const { sourceNode, passthroughGain, audioCtx } = prev.handle;
      try {
        prev.workletNode.port.onmessage = null;
        sourceNode.disconnect(prev.workletNode);
        prev.workletNode.disconnect();
      } catch {}
      try {
        sourceNode.connect(passthroughGain);
        passthroughGain.connect(audioCtx.destination);
      } catch {}
      prev.cleanupTransport();
    }
    if (__MOBILE_TARGET__ === 'chromium') {
      destroyChromiumFrame();
    }
  }

  window.addEventListener('pagehide', () => {
    stopCaptureGraph();
  });

  extApi.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (sender.id && sender.id !== extApi.runtime.id) return false;
    if (!msg || typeof msg !== 'object') return false;

    (async () => {
      if (msg.type === 'CS_MOBILE_START') {
        try {
          stopCaptureGraph();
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

          const mediaEl = findBestMediaElement();
          if (!mediaEl) {
            throw new Error('NO_MEDIA_ELEMENT');
          }
          const next = await buildMobileGraph(
            mediaEl,
            msg.modelId as ModelId,
            msg.backend as ExecutionBackend,
            false
          );
          activateGraph(next, null);
          sendResponse({ ok: true, activeGraphId: next.id });
        } catch (err) {
          stopCaptureGraph();
          sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      if (msg.type === 'CS_MOBILE_SWITCH') {
        if (!activeGraph) {
          sendResponse({ ok: false, error: 'NO_ACTIVE_CAPTURE', activeModelId: null });
          return;
        }
        const prev = activeGraph;
        try {
          const next = await buildMobileGraph(
            prev.mediaEl,
            msg.modelId as ModelId,
            msg.backend as ExecutionBackend,
            true
          );
          activateGraph(next, prev);
          sendResponse({ ok: true, activeModelId: next.modelId, activeGraphId: next.id });
        } catch (err) {
          sendResponse({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
            activeModelId: prev.modelId,
          });
        }
        return;
      }

      if (msg.type === 'CS_MOBILE_SET_BYPASS') {
        currentBypass = Boolean(msg.bypass);
        activeGraph?.workletNode.port.postMessage({ type: 'SET_BYPASS', bypass: currentBypass });
        sendResponse({ ok: true });
        return;
      }

      if (msg.type === 'CS_MOBILE_SET_WET_MIX') {
        currentWetMix = Number(msg.wetMix);
        activeGraph?.workletNode.port.postMessage({ type: 'SET_WET_MIX', wetMix: currentWetMix });
        sendResponse({ ok: true });
        return;
      }

      if (msg.type === 'CS_MOBILE_SET_SMART_SCENES') {
        currentSmartScenes = Boolean(msg.enabled);
        activeGraph?.workletNode.port.postMessage({ type: 'SET_SMART_SCENES', enabled: currentSmartScenes });
        sendResponse({ ok: true });
        return;
      }

      if (msg.type === 'CS_MOBILE_SET_AUDIO_OPTIONS') {
        if (
          msg.musicStrength === 'off' ||
          msg.musicStrength === 'gentle' ||
          msg.musicStrength === 'balanced' ||
          msg.musicStrength === 'ultra'
        ) {
          currentMusicStrength = msg.musicStrength;
          if (__MOBILE_TARGET__ === 'chromium') {
            workerFrame?.contentWindow?.postMessage(
              { type: 'SET_MUSIC_STRENGTH', token: workerFrameToken, musicStrength: currentMusicStrength },
              extOrigin
            );
          }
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

      if (msg.type === 'CS_MOBILE_SOFT_RESET') {
        activeGraph?.workletNode.port.postMessage({ type: 'RESET' });
        activeGraph?.resetTransport();
        sendResponse({ ok: true });
        return;
      }

      if (msg.type === 'CS_MOBILE_STOP') {
        stopCaptureGraph();
        sendResponse({ ok: true });
      }
    })();

    return true;
  });
}
