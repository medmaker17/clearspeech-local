import type { MusicStrength } from '../dsp/audio-options';
import { isOptionalModelId, MODEL_CATALOG } from '../worker/model-catalog';
import { loadModelWeights } from '../worker/model-store';
import type { ExecutionBackend, ModelId, WorkerTelemetry } from '../worker/engines/types';

let frameToken = '';
let parentOrigin = '';
let tokenVerified = false;
let activeWorker: Worker | null = null;

function decodeBase64ToBuffer(b64: string): ArrayBuffer {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out.buffer;
}

async function fetchModelAsset(modelId: ModelId): Promise<{ modelBytes: ArrayBuffer; meta?: unknown }> {
  const spec = MODEL_CATALOG[modelId];
  let modelBytes: ArrayBuffer | null = null;

  if (isOptionalModelId(modelId)) {
    const stored = await loadModelWeights(modelId).catch(() => null);
    if (stored) {
      modelBytes = stored.bytes.slice(0);
    } else {
      const bgRes = (await chrome.runtime
        .sendMessage({ type: 'MOBILE_LOAD_OPTIONAL_MODEL', modelId })
        .catch(() => null)) as { ok?: boolean; base64?: string } | null;
      if (bgRes?.ok && bgRes.base64) {
        modelBytes = decodeBase64ToBuffer(bgRes.base64);
      } else if (spec.bundledUrl) {
        const resp = await fetch(chrome.runtime.getURL(spec.bundledUrl));
        if (!resp.ok) {
          throw new Error(modelId === 'stemgen_rt' ? 'STEMGEN_WEIGHTS_NOT_FOUND' : 'MODEL_WEIGHTS_NOT_FOUND');
        }
        modelBytes = await resp.arrayBuffer();
      } else {
        throw new Error('MODEL_WEIGHTS_NOT_FOUND');
      }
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

function postParent(payload: Record<string, unknown>): void {
  if (!parentOrigin) return;
  window.parent.postMessage({ ...payload, token: frameToken }, parentOrigin);
}

async function spawnWorker(
  modelId: ModelId,
  backend: ExecutionBackend,
  contextSampleRate: number,
  workletHopSize: number,
  audioPort: MessagePort,
  musicStrength: MusicStrength = 'balanced'
): Promise<{ worker: Worker; telemetry?: WorkerTelemetry }> {
  const { modelBytes, meta } = await fetchModelAsset(modelId);
  const worker = new Worker(chrome.runtime.getURL('worker/inference-worker.js'), { type: 'module' });

  const telemetry = await new Promise<WorkerTelemetry | undefined>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Worker initialization timeout')), 20000);
    worker.onmessage = (ev: MessageEvent) => {
      const msg = ev.data;
      if (msg?.type === 'READY') {
        clearTimeout(timer);
        resolve(msg.telemetry as WorkerTelemetry | undefined);
      } else if (msg?.type === 'TELEMETRY') {
        postParent({ type: 'WORKER_TELEMETRY', telemetry: msg.telemetry });
      } else if (msg?.type === 'ERROR') {
        clearTimeout(timer);
        postParent({ type: 'WORKER_ERROR', error: String(msg.error) });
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
        contextSampleRate,
        workletHopSize,
        musicStrength,
        ortBaseUrl: chrome.runtime.getURL('ort/'),
        audioPort,
      },
      [modelBytes, audioPort]
    );
  });

  return { worker, telemetry };
}

function disposeWorker(w: Worker | null): void {
  if (!w) return;
  try {
    w.onmessage = null;
    w.onerror = null;
    w.postMessage({ type: 'DISPOSE' });
    w.terminate();
  } catch {}
}

window.addEventListener('message', async (ev: MessageEvent) => {
  if (ev.source !== window.parent) return;
  const msg = ev.data;
  if (!msg || typeof msg !== 'object') return;

  if (!tokenVerified) {
    if (msg.type !== 'FRAME_AUTH' || typeof msg.token !== 'string' || !msg.token) return;
    try {
      const resp = (await chrome.runtime.sendMessage({
        type: 'MOBILE_CONSUME_TOKEN',
        token: msg.token,
      })) as { ok?: boolean };
      if (!resp?.ok) {
        window.parent.postMessage({ type: 'FRAME_ERROR', token: msg.token, error: 'INVALID_FRAME_TOKEN' }, ev.origin);
        return;
      }
      frameToken = msg.token;
      parentOrigin = ev.origin;
      tokenVerified = true;
      postParent({ type: 'FRAME_READY' });
    } catch {
      window.parent.postMessage({ type: 'FRAME_ERROR', token: msg.token, error: 'INVALID_FRAME_TOKEN' }, ev.origin);
    }
    return;
  }

  if (ev.origin !== parentOrigin || msg.token !== frameToken) return;

  if (msg.type === 'INIT_WORKER' || msg.type === 'SWITCH_WORKER') {
    const reqId = msg.reqId;
    const port = ev.ports?.[0];
    if (!port) {
      postParent({ type: 'WORKER_INIT_ERR', reqId, error: 'MISSING_AUDIO_PORT' });
      return;
    }
    try {
      const next = await spawnWorker(
        msg.modelId as ModelId,
        msg.backend as ExecutionBackend,
        Number(msg.contextSampleRate),
        Number(msg.workletHopSize),
        port,
        (msg.musicStrength as MusicStrength | undefined) ?? 'balanced'
      );
      const prev = activeWorker;
      activeWorker = next.worker;
      disposeWorker(prev);
      postParent({ type: 'WORKER_INIT_OK', reqId, telemetry: next.telemetry });
    } catch (err) {
      postParent({
        type: 'WORKER_INIT_ERR',
        reqId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  } else if (msg.type === 'SET_MUSIC_STRENGTH') {
    activeWorker?.postMessage({ type: 'SET_MUSIC_STRENGTH', musicStrength: msg.musicStrength });
  } else if (msg.type === 'RESET_WORKER') {
    activeWorker?.postMessage({ type: 'RESET' });
  } else if (msg.type === 'DISPOSE_WORKER') {
    disposeWorker(activeWorker);
    activeWorker = null;
  }
});

window.parent.postMessage({ type: 'FRAME_BOOTED' }, '*');
