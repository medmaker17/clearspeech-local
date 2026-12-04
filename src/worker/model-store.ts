/**
 * Local IndexedDB store for user-imported non-commercial StemgenRT weights
 * (CC BY-NC-SA 4.0) so the permissive MIT `dist/` build can run StemgenRT
 * completely offline once the user accepts the license and picks the local file.
 */
const DB_NAME = 'clearspeech_local_models_v1';
const STORE_NAME = 'weights';
const STEMGEN_KEY = 'stemgen_rt_vocals';

export const EXPECTED_STEMGEN_VOCALS_SHA256 =
  '924e59ac14833483cefc870fbad11f2a048ad4903bac32139ae0285c039e835f';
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

export async function validateStemgenWeights(bytes: ArrayBuffer): Promise<string> {
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_MODEL_BYTES) {
    throw new Error('INVALID_WEIGHTS_SIZE');
  }
  const sha256 = await sha256Hex(bytes);
  if (sha256 !== EXPECTED_STEMGEN_VOCALS_SHA256) {
    throw new Error('INVALID_WEIGHTS_SHA256');
  }
  return sha256;
}

export async function saveStemgenWeights(bytes: ArrayBuffer, fileName: string): Promise<StoredWeightRecord> {
  const sha256 = await validateStemgenWeights(bytes);
  const record: StoredWeightRecord = {
    id: STEMGEN_KEY,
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

export async function loadStemgenWeights(): Promise<StoredWeightRecord | null> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const req = tx.objectStore(STORE_NAME).get(STEMGEN_KEY);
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

export async function deleteStemgenWeights(): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).delete(STEMGEN_KEY);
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
