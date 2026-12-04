import { MODEL_CATALOG, OPTIONAL_MODEL_IDS, type OptionalModelId } from './model-catalog';

/**
 * Local IndexedDB store for user-imported optional ONNX weights
 * (StemgenRT CC BY-NC-SA 4.0, FastEnhancer-T/M, GTCRN, DPDFNet-8 HR)
 * so permissive and mobile builds never bundle their weights while still
 * running them 100% locally after SHA-256 verification.
 */
const DB_NAME = 'clearspeech_local_models_v1';
const STORE_NAME = 'weights';

export const EXPECTED_STEMGEN_VOCALS_SHA256 = MODEL_CATALOG.stemgen_rt.expectedSha256;
export const MAX_MODEL_BYTES = 32 * 1024 * 1024;

export interface StoredWeightRecord {
  id: string;
  bytes: ArrayBuffer;
  sha256: string;
  fileName: string;
  storedAt: string;
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function sha256Hex(buffer: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export async function validateOptionalModelWeights(modelId: OptionalModelId, bytes: ArrayBuffer): Promise<string> {
  const spec = MODEL_CATALOG[modelId];
  const limit = spec?.maxBytes ?? MAX_MODEL_BYTES;
  if (bytes.byteLength === 0 || bytes.byteLength > limit) {
    throw new Error('INVALID_WEIGHTS_SIZE');
  }
  const sha256 = await sha256Hex(bytes);
  if (sha256 !== spec.expectedSha256) {
    throw new Error('INVALID_WEIGHTS_SHA256');
  }
  return sha256;
}

export async function saveModelWeights(
  modelId: OptionalModelId,
  bytes: ArrayBuffer,
  fileName: string
): Promise<StoredWeightRecord> {
  const sha256 = await validateOptionalModelWeights(modelId, bytes);
  const record: StoredWeightRecord = {
    id: MODEL_CATALOG[modelId].storageKey,
    bytes,
    sha256,
    fileName,
    storedAt: new Date().toISOString(),
  };
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put(record);
    tx.oncomplete = () => {
      db.close();
      resolve(record);
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error);
    };
  });
}

export async function loadModelWeights(modelId: OptionalModelId): Promise<StoredWeightRecord | null> {
  const db = await openDb();
  const key = MODEL_CATALOG[modelId].storageKey;
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const req = tx.objectStore(STORE_NAME).get(key);
    req.onsuccess = () => {
      db.close();
      resolve((req.result as StoredWeightRecord | undefined) ?? null);
    };
    req.onerror = () => {
      db.close();
      reject(req.error);
    };
  });
}

export async function deleteModelWeights(modelId: OptionalModelId): Promise<void> {
  const db = await openDb();
  const key = MODEL_CATALOG[modelId].storageKey;
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).delete(key);
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error);
    };
  });
}

export async function listStoredModelIds(): Promise<Set<OptionalModelId>> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const req = tx.objectStore(STORE_NAME).getAllKeys();
    req.onsuccess = () => {
      db.close();
      const keys = new Set((req.result as IDBValidKey[]).map((k) => String(k)));
      const out = new Set<OptionalModelId>();
      for (const id of OPTIONAL_MODEL_IDS) {
        if (keys.has(MODEL_CATALOG[id].storageKey)) {
          out.add(id);
        }
      }
      resolve(out);
    };
    req.onerror = () => {
      db.close();
      reject(req.error);
    };
  });
}

// Backwards-compatible StemgenRT wrappers
export function validateStemgenWeights(bytes: ArrayBuffer): Promise<string> {
  return validateOptionalModelWeights('stemgen_rt', bytes);
}

export function saveStemgenWeights(bytes: ArrayBuffer, fileName: string): Promise<StoredWeightRecord> {
  return saveModelWeights('stemgen_rt', bytes, fileName);
}

export function loadStemgenWeights(): Promise<StoredWeightRecord | null> {
  return loadModelWeights('stemgen_rt');
}

export function deleteStemgenWeights(): Promise<void> {
  return deleteModelWeights('stemgen_rt');
}
