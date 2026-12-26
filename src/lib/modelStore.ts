import { MODEL_BY_ID, MODELS, type ModelSpec } from './modelRegistry';

const CACHE_NAME = 'cutscale-models-v1';
const OPFS_DIR = 'cutscale-models';
const MEMORY = new Map<string, ArrayBuffer>();

export type ModelSource = 'memory' | 'cache' | 'local' | 'remote';

export interface ModelProgress {
  phase: 'cache' | 'download' | 'verify';
  loaded: number;
  total: number;
  source?: ModelSource;
}

export interface ModelBuffer {
  buffer: ArrayBuffer;
  source: ModelSource;
}

function cacheKey(spec: ModelSpec): string {
  const origin = typeof location !== 'undefined' ? location.origin : 'http://localhost';
  return `${origin}/__cutscale_models__/${spec.id}/${spec.sha256.slice(0, 16)}`;
}

function opfsName(spec: ModelSpec): string {
  return `${spec.id}__${spec.sha256.slice(0, 16)}.onnx`;
}

function hasCaches(): boolean {
  return typeof caches !== 'undefined';
}

/** OPFS is used for the persistent weight store because Chrome's Cache API
 * rejects entries around 300 MB ("Unexpected internal error"), while OPFS
 * stores files of any size. Cache API remains as a fallback. */
function opfsAvailable(): boolean {
  return typeof navigator !== 'undefined' && !!navigator.storage && typeof navigator.storage.getDirectory === 'function';
}

async function opfsDir(create: boolean): Promise<FileSystemDirectoryHandle | null> {
  if (!opfsAvailable()) return null;
  try {
    const root = await navigator.storage.getDirectory();
    return await root.getDirectoryHandle(OPFS_DIR, { create });
  } catch {
    return null;
  }
}

async function opfsRead(spec: ModelSpec): Promise<ArrayBuffer | null> {
  try {
    const dir = await opfsDir(false);
    if (!dir) return null;
    const fh = await dir.getFileHandle(opfsName(spec));
    const file = await fh.getFile();
    if (file.size !== spec.bytes) return null;
    return await file.arrayBuffer();
  } catch {
    return null;
  }
}

async function opfsWrite(spec: ModelSpec, buffer: ArrayBuffer): Promise<boolean> {
  try {
    const dir = await opfsDir(true);
    if (!dir) return false;
    const fh = await dir.getFileHandle(opfsName(spec), { create: true });
    const writable = await fh.createWritable();
    await writable.write(buffer);
    await writable.close();
    return true;
  } catch {
    return false;
  }
}

async function opfsDelete(spec: ModelSpec): Promise<boolean> {
  try {
    const dir = await opfsDir(false);
    if (!dir) return false;
    await dir.removeEntry(opfsName(spec));
    return true;
  } catch {
    return false;
  }
}

export async function sha256Hex(buffer: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function readWithProgress(
  response: Response,
  total: number,
  onProgress?: (p: ModelProgress) => void,
  source?: ModelSource,
): Promise<ArrayBuffer> {
  if (!response.body) {
    const buf = await response.arrayBuffer();
    onProgress?.({ phase: 'download', loaded: buf.byteLength, total, source });
    return buf;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let loaded = 0;
  let lastReport = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      loaded += value.byteLength;
      if (loaded - lastReport > 512 * 1024 || loaded >= total) {
        lastReport = loaded;
        onProgress?.({ phase: 'download', loaded, total, source });
      }
    }
  }
  const out = new Uint8Array(loaded);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  onProgress?.({ phase: 'download', loaded, total: total || loaded, source });
  return out.buffer;
}

async function downloadCandidate(url: string, total: number, onProgress: (p: ModelProgress) => void, source: ModelSource): Promise<ArrayBuffer | null> {
  let res: Response;
  try {
    res = await fetch(url, { mode: 'cors', credentials: 'omit' });
  } catch {
    return null;
  }
  if (!res.ok) return null;
  const ctype = res.headers.get('content-type') || '';
  if (ctype.includes('text/html') || ctype.includes('application/json')) return null;
  const len = Number(res.headers.get('content-length') || 0) || total;
  const buf = await readWithProgress(res, len, onProgress, source);
  // A missing local file on an SPA host can return index.html with status 200.
  if (buf.byteLength < Math.min(total * 0.5, 1024)) return null;
  return buf;
}

async function persistModel(spec: ModelSpec, buffer: ArrayBuffer): Promise<void> {
  const wroteOpfs = await opfsWrite(spec, buffer);
  if (wroteOpfs) return;
  // Fall back to Cache API (works for smaller weights; may reject huge ones).
  if (!hasCaches()) return;
  try {
    const cache = await caches.open(CACHE_NAME);
    await cache.put(cacheKey(spec), new Response(buffer.slice(0), { headers: { 'content-type': 'application/octet-stream' } }));
  } catch {
    // Quota or per-entry limit: the model still works for this session.
  }
}

/**
 * Load a model weight file with progress.
 * Order: in-memory -> OPFS -> Cache API -> same-origin /models -> upstream URL.
 * Every path verifies the SHA-256 from models.data.json.
 */
export async function fetchModelBuffer(
  specOrId: ModelSpec | string,
  onProgress?: (p: ModelProgress) => void,
): Promise<ModelBuffer> {
  const spec = typeof specOrId === 'string' ? MODEL_BY_ID[specOrId] : specOrId;
  if (!spec) throw new Error(`Unknown model: ${String(specOrId)}`);
  const mem = MEMORY.get(spec.id);
  if (mem) return { buffer: mem, source: 'memory' };

  // 1. Persistent stores: OPFS first, then Cache API (legacy/small entries).
  onProgress?.({ phase: 'cache', loaded: 0, total: spec.bytes });
  for (const reader of [
    () => opfsRead(spec),
    async (): Promise<ArrayBuffer | null> => {
      if (!hasCaches()) return null;
      try {
        const cache = await caches.open(CACHE_NAME);
        const hit = await cache.match(cacheKey(spec));
        return hit ? await hit.arrayBuffer() : null;
      } catch {
        return null;
      }
    },
  ]) {
    const buf = await reader();
    if (buf && buf.byteLength === spec.bytes) {
      onProgress?.({ phase: 'verify', loaded: spec.bytes, total: spec.bytes, source: 'cache' });
      if ((await sha256Hex(buf)) === spec.sha256) {
        MEMORY.set(spec.id, buf);
        return { buffer: buf, source: 'cache' };
      }
      // Corrupt entry: drop it from both stores and continue to the network.
      await deleteCachedModel(spec.id);
    }
  }

  // 2. Same-origin copy (bundled during build or placed in public/models).
  onProgress?.({ phase: 'download', loaded: 0, total: spec.bytes, source: 'local' });
  let buf = await downloadCandidate(`/models/${spec.file}`, spec.bytes, onProgress ?? (() => {}), 'local');
  let source: ModelSource = 'local';

  // 3. Upstream URL (Hugging Face).
  if (!buf) {
    source = 'remote';
    onProgress?.({ phase: 'download', loaded: 0, total: spec.bytes, source: 'remote' });
    buf = await downloadCandidate(spec.url, spec.bytes, onProgress ?? (() => {}), 'remote');
  }
  if (!buf) {
    throw new Error(`Could not download model "${spec.label}". Place ${spec.file} in public/models or check the network.`);
  }

  onProgress?.({ phase: 'verify', loaded: buf.byteLength, total: spec.bytes, source });
  const digest = await sha256Hex(buf);
  if (digest !== spec.sha256) {
    throw new Error(
      `Integrity check failed for ${spec.file}: expected ${spec.sha256.slice(0, 16)}..., got ${digest.slice(0, 16)}...`,
    );
  }
  MEMORY.set(spec.id, buf);
  await persistModel(spec, buf);
  return { buffer: buf, source };
}

export async function isModelCached(id: string): Promise<boolean> {
  const spec = MODEL_BY_ID[id];
  if (!spec) return false;
  if (MEMORY.has(id)) return true;
  try {
    const dir = await opfsDir(false);
    if (dir) {
      const fh = await dir.getFileHandle(opfsName(spec));
      const file = await fh.getFile();
      if (file.size === spec.bytes) return true;
    }
  } catch {
    // fall through to Cache API
  }
  if (hasCaches()) {
    try {
      const cache = await caches.open(CACHE_NAME);
      if (await cache.match(cacheKey(spec))) return true;
    } catch {
      // ignore
    }
  }
  return false;
}

export async function cachedModelIds(): Promise<Set<string>> {
  const out = new Set<string>();
  for (const id of Object.keys(MODEL_BY_ID)) {
    if (await isModelCached(id)) out.add(id);
  }
  return out;
}

export async function deleteCachedModel(id: string): Promise<boolean> {
  const spec = MODEL_BY_ID[id];
  MEMORY.delete(id);
  if (!spec) return false;
  let removed = await opfsDelete(spec);
  if (hasCaches()) {
    try {
      const cache = await caches.open(CACHE_NAME);
      removed = (await cache.delete(cacheKey(spec))) || removed;
    } catch {
      // ignore
    }
  }
  return removed;
}

export async function clearModelCache(): Promise<void> {
  MEMORY.clear();
  if (opfsAvailable()) {
    try {
      const root = await navigator.storage.getDirectory();
      await root.removeEntry(OPFS_DIR, { recursive: true });
    } catch {
      // directory absent or already removed
    }
  }
  if (hasCaches()) {
    try {
      await caches.delete(CACHE_NAME);
    } catch {
      // ignore
    }
  }
}

export async function storageEstimate(): Promise<{ usage: number; quota: number } | null> {
  try {
    if (navigator.storage?.estimate) {
      const est = await navigator.storage.estimate();
      return { usage: est.usage ?? 0, quota: est.quota ?? 0 };
    }
  } catch {
    // ignore
  }
  return null;
}

export async function requestPersistentStorage(): Promise<boolean> {
  try {
    if (navigator.storage?.persist) return await navigator.storage.persist();
  } catch {
    // ignore
  }
  return false;
}

export function totalCoreModelBytes(): number {
  return MODELS.filter((m) => !m.optional).reduce((a, m) => a + m.bytes, 0);
}
