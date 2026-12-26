import { zipSync } from 'fflate';
import { maskHasContent, scaleMask } from '../lib/alpha';
import { decodeImageBlob, downloadBlob } from '../lib/canvas';
import { createDefaultPipeline, hasAiSteps, restorePipeline } from '../lib/defaults';
import { detectCapabilities, capsSummary } from '../lib/engine';
import { encodeRaster } from '../lib/encode';
import { clearModelCache, cachedModelIds, deleteCachedModel, fetchModelBuffer, storageEstimate, type ModelProgress } from '../lib/modelStore';
import { MODEL_BY_ID, coreModels } from '../lib/modelRegistry';
import { executePipeline } from '../lib/pipeline';
import { applyPreset, isValidPreset, type Preset } from '../lib/presets';
import { terminateWorkers } from '../lib/workers';
import type {
  BatchItem,
  BatchOptions,
  ExecuteProgress,
  LogLevel,
  MaskRaster,
  Pipeline,
  ResultMeta,
  RuntimeSettings,
  SourceMeta,
  StepId,
  ViewMode,
} from '../lib/types';
import { assets, persistState, store, type ViewTab } from './store';

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const APP_VERSION = '0.1.0';

// ---------------------------------------------------------------------------
// Logging
// ---------------------------------------------------------------------------
export function log(level: LogLevel, text: string, step?: StepId): void {
  const st = store.get();
  const entry = { id: st.nextLogId, at: Date.now(), level, text, step };
  const logs = [...st.logs, entry];
  if (logs.length > 600) logs.splice(0, logs.length - 600);
  store.set({ logs, nextLogId: st.nextLogId + 1 });
  if (level === 'error') console.error(`[cutscale] ${text}`);
  else if (level === 'warn') console.warn(`[cutscale] ${text}`);
  else console.debug(`[cutscale] ${text}`);
}

export function clearLogs(): void {
  store.set({ logs: [] });
}

// ---------------------------------------------------------------------------
// Startup and navigation
// ---------------------------------------------------------------------------
export async function initApp(): Promise<void> {
  try {
    const caps = await detectCapabilities();
    store.set({ caps });
    log('info', `Cutscale ${APP_VERSION} engine: ${capsSummary(caps)}`);
    if (caps.webgpu) {
      log('info', `WebGPU adapter: ${caps.adapterLabel}${caps.shaderF16 ? ' (shader-f16 available)' : ' (no shader-f16: FP16 models will use their FP32 builds)'}`);
    } else {
      log('warn', 'WebGPU is not available here; AI steps will run on WebAssembly (CPU), which is slower.');
    }
    if (!caps.crossOriginIsolated) {
      log('warn', 'Not cross-origin isolated: WASM multi-threading is disabled. Serve the app with the COOP/COEP headers from public/_headers to enable threads.');
    }
    if (!caps.secureContext) log('warn', 'Not a secure context: WebGPU and persistent caching are unavailable.');
    await refreshModelCache();
    store.set({ ready: true });
  } catch (err) {
    log('error', `Startup probe failed: ${errMsg(err)}`);
    store.set({ ready: true });
  }
}

export function setView(view: ViewTab): void {
  store.set({ view });
}

export function setViewMode(viewMode: ViewMode): void {
  const st = store.get();
  store.set({ viewMode, ...(st.tool !== 'none' ? { tool: 'none' as const } : {}) });
}

export function setSplitPos(splitPos: number): void {
  store.set({ splitPos: Math.min(1, Math.max(0, splitPos)) });
}

export function setZoom(zoom: number | 'fit', panX?: number, panY?: number): void {
  const st = store.get();
  if (zoom === 'fit') {
    store.set({ zoom: 1, panX: 0, panY: 0, fitToken: st.fitToken + 1 });
    return;
  }
  store.set({ zoom: Math.min(64, Math.max(0.05, zoom)), panX: panX ?? st.panX, panY: panY ?? st.panY });
}

export function setPan(panX: number, panY: number): void {
  store.set({ panX, panY });
}

export function selectStep(step: StepId | null): void {
  const st = store.get();
  const patch: Partial<typeof st> = { selectedStep: step };
  if (step !== 'erase' && st.tool === 'mask') patch.tool = 'none';
  if (step !== 'depthBlur' && st.tool === 'focus') patch.tool = 'none';
  store.set(patch);
}

// ---------------------------------------------------------------------------
// Pipeline editing
// ---------------------------------------------------------------------------
export function syncReady(): import('../lib/types').Capabilities {
  const st = store.get();
  if (st.caps) return st.caps;
  throw new Error('Engine capabilities are not ready yet');
}

export function updateStepOption(step: StepId, key: string, value: unknown): void {
  const st = store.get();
  const current = (st.pipeline as unknown as Record<string, Record<string, unknown>>)[step];
  const pipeline = { ...st.pipeline, [step]: { ...current, [key]: value } } as Pipeline;
  store.set({ pipeline, dirty: true, activePresetId: null });
  persistState();
  maybeAutoRun();
}

export function toggleStep(step: StepId, enabled?: boolean): void {
  const st = store.get();
  const next = enabled ?? !st.pipeline.enabled[step];
  if (step === 'export') return;
  const pipeline: Pipeline = { ...st.pipeline, enabled: { ...st.pipeline.enabled, [step]: next } };
  const patch: Partial<typeof st> = { pipeline, dirty: true, activePresetId: null };
  if (next) {
    patch.selectedStep = step;
    if (step === 'erase' && !st.hasMask) {
      patch.tool = 'mask';
      patch.viewMode = 'original';
      log('info', 'Eraser enabled: paint over what you want removed with the mask brush, then press Run.');
    }
    if (step === 'depthBlur') {
      patch.tool = 'focus';
      log('info', 'Depth blur enabled: click the point on the image that must stay sharp (Focus picker).');
    }
  } else {
    if (st.tool === 'mask' && step === 'erase') patch.tool = 'none';
    if (st.tool === 'focus' && step === 'depthBlur') patch.tool = 'none';
  }
  store.set(patch);
  persistState();
  maybeAutoRun();
}

export function moveStep(step: StepId, dir: -1 | 1): void {
  const st = store.get();
  const order = [...st.pipeline.order];
  const i = order.indexOf(step);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= order.length) return;
  // The export step is always last: it encodes the final raster.
  if (step === 'export' || order[j] === 'export') return;
  [order[i], order[j]] = [order[j], order[i]];
  const pipeline: Pipeline = { ...st.pipeline, order };
  store.set({ pipeline, dirty: true, activePresetId: null });
  persistState();
  log('debug', `Pipeline order: ${order.map((s) => s).join(' -> ')}`);
  maybeAutoRun();
}

export function applyPresetById(id: string): void {
  const st = store.get();
  const preset = st.presets.find((p) => p.id === id);
  if (!preset) {
    log('warn', `Unknown preset: ${id}`);
    return;
  }
  const pipeline = applyPreset(preset);
  const firstEnabled = pipeline.order.find((s) => s !== 'export' && pipeline.enabled[s]) ?? 'export';
  store.set({ pipeline, activePresetId: id, dirty: true, selectedStep: firstEnabled, tool: 'none' });
  log('info', `Preset applied: ${preset.name} (${pipeline.order.filter((s) => s !== 'export' && pipeline.enabled[s]).join(', ') || 'export only'})`);
  persistState();
  maybeAutoRun();
}

export function resetPipelineAction(): void {
  const pipeline = createDefaultPipeline();
  store.set({ pipeline, activePresetId: 'transparent-png', dirty: true, selectedStep: 'cutout' });
  log('info', 'Pipeline reset to the Transparent PNG defaults.');
  persistState();
  maybeAutoRun();
}

export function saveCurrentAsPreset(name: string): void {
  const clean = name.trim();
  if (!clean) {
    log('warn', 'Preset name cannot be empty.');
    return;
  }
  const st = store.get();
  const id = `custom-${Date.now().toString(36)}`;
  const snapshot = JSON.parse(JSON.stringify(st.pipeline)) as Pipeline;
  const preset: Preset = {
    id,
    name: clean,
    description: `User preset saved from the current pipeline (${snapshot.order.filter((s) => s !== 'export' && snapshot.enabled[s]).join(', ') || 'export only'}).`,
    builtin: false,
    patch: snapshot as unknown as Preset['patch'],
  };
  store.set({ presets: [...st.presets, preset], activePresetId: id });
  persistState();
  log('success', `Saved preset "${clean}".`);
}

export function deletePreset(id: string): void {
  const st = store.get();
  const preset = st.presets.find((p) => p.id === id);
  if (!preset || preset.builtin) return;
  store.set({ presets: st.presets.filter((p) => p.id !== id), activePresetId: st.activePresetId === id ? null : st.activePresetId });
  persistState();
  log('info', `Deleted preset "${preset.name}".`);
}

export function exportPipelineJson(): string {
  return JSON.stringify({ cutscale: APP_VERSION, savedAt: new Date().toISOString(), pipeline: store.get().pipeline }, null, 2);
}

export function importPipelineJson(text: string): boolean {
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && 'pipeline' in (parsed as Record<string, unknown>)) {
      const pipeline = restorePipeline((parsed as { pipeline: unknown }).pipeline);
      store.set({ pipeline, activePresetId: null, dirty: true, selectedStep: 'cutout' });
      log('success', 'Pipeline JSON imported.');
      persistState();
      maybeAutoRun();
      return true;
    }
    if (isValidPreset(parsed)) {
      const preset: Preset = { ...(parsed as Preset), id: (parsed as Preset).id || `custom-${Date.now().toString(36)}`, builtin: false };
      store.set({ pipeline: applyPreset(preset), presets: [...store.get().presets, preset], activePresetId: preset.id, dirty: true });
      log('success', `Preset "${preset.name}" imported.`);
      persistState();
      maybeAutoRun();
      return true;
    }
    if (parsed && typeof parsed === 'object' && 'order' in (parsed as Record<string, unknown>)) {
      const pipeline = restorePipeline(parsed);
      store.set({ pipeline, activePresetId: null, dirty: true, selectedStep: 'cutout' });
      log('success', 'Pipeline JSON imported.');
      persistState();
      maybeAutoRun();
      return true;
    }
    throw new Error('No pipeline or preset found');
  } catch (err) {
    log('error', `Could not import JSON: ${errMsg(err)}`);
    return false;
  }
}

export function updateRuntime<K extends keyof RuntimeSettings>(key: K, value: RuntimeSettings[K]): void {
  const runtime = { ...store.get().runtime, [key]: value };
  store.set({ runtime });
  persistState();
  if (key !== 'debugLogs') maybeAutoRun();
}

/** Generic setter used by the runtime settings form. */
export function updateRuntimeKey(key: string, value: unknown): void {
  updateRuntime(key as keyof RuntimeSettings, value as never);
}

/** Download every core model that is not cached yet, one at a time. */
export async function downloadAllCoreModels(): Promise<void> {
  if (store.get().modelDownload) return;
  let downloaded = 0;
  let failed = 0;
  for (const model of coreModels()) {
    if (store.get().cachedModels.includes(model.id)) continue;
    await downloadModel(model.id);
    if (store.get().cachedModels.includes(model.id)) downloaded++;
    else failed++;
    await tick();
  }
  log(failed ? 'warn' : 'success', `Core model prefetch finished: ${downloaded} downloaded, ${failed} failed, ${coreModels().filter((m) => store.get().cachedModels.includes(m.id)).length} cached.`);
}

// ---------------------------------------------------------------------------
// Auto-run scheduling
// ---------------------------------------------------------------------------
let autoTimer: ReturnType<typeof setTimeout> | null = null;

function maybeAutoRun(): void {
  const st = store.get();
  if (!st.source || st.running || st.batchRunning) return;
  const cheap = !hasAiSteps(st.pipeline);
  if (!st.runtime.autoRun && !cheap) return;
  if (autoTimer) clearTimeout(autoTimer);
  autoTimer = setTimeout(() => {
    autoTimer = null;
    const s = store.get();
    if (s.source && !s.running && !s.batchRunning) void runSingle();
  }, 280);
}

// ---------------------------------------------------------------------------
// Single image run
// ---------------------------------------------------------------------------
let runToken = 0;
let cancelRequested = false;

export async function runSingle(): Promise<void> {
  const st = store.get();
  if (st.running) return;
  if (!assets.source || !st.source) {
    log('warn', 'Load an image first.');
    return;
  }
  if (st.batchRunning) {
    log('warn', 'A batch is running; wait for it to finish.');
    return;
  }
  const token = ++runToken;
  cancelRequested = false;
  const t0 = performance.now();
  store.set({
    running: true,
    error: null,
    progress: { label: 'Starting pipeline', fraction: 0, step: null, index: 0, total: 0 },
  });
  try {
    const caps = store.get().caps ?? (await detectCapabilities());
    if (!store.get().caps) store.set({ caps });
    const pipeline = store.get().pipeline;
    const runtime = store.get().runtime;
    const stepsOn = pipeline.order.filter((s) => s !== 'export' && pipeline.enabled[s]);
    log('info', `Run started: ${stepsOn.length ? stepsOn.join(' -> ') : 'no processing steps'} -> export ${pipeline.export.format.toUpperCase()}`);

    const result = await executePipeline(assets.source, pipeline, { runtime, caps }, {
      onProgress: (p: ExecuteProgress) => {
        if (token !== runToken) return;
        const total = Math.max(1, p.total);
        store.set({
          progress: {
            label: p.stage,
            fraction: (p.index + Math.min(1, Math.max(0, p.fraction))) / total,
            step: p.step,
            index: p.index,
            total,
          },
        });
      },
      onLog: (level, text, step) => log(level, text, step),
      mask: assets.mask,
      isCancelled: () => cancelRequested || token !== runToken,
    });
    if (token !== runToken) return;
    const raster = result.raster;
    assets.result = raster;
    assets.depth = result.depthMap ?? null;

    if (cancelRequested) throw new Error('Cancelled');
    store.set({ progress: { label: `Encoding ${pipeline.export.format.toUpperCase()}`, fraction: 0.99, step: 'export', index: Math.max(0, stepsOn.length - 1), total: Math.max(1, stepsOn.length) } });
    await tick();
    const enc = await encodeRaster(raster, pipeline.export, st.source.name);
    assets.resultBlob = enc.blob;
    const ms = performance.now() - t0;
    const meta: ResultMeta = {
      width: enc.width,
      height: enc.height,
      format: enc.format,
      mime: enc.mime,
      bytes: enc.bytes,
      filename: enc.filename,
      ms,
      steps: result.steps,
      warnings: result.warnings,
    };
    const wasOriginal = store.get().viewMode === 'original';
    const patch: Partial<typeof st> = {
      result: meta,
      running: false,
      progress: null,
      dirty: false,
      hasMask: assets.mask ? maskHasContent(assets.mask) : false,
      viewMode: wasOriginal ? 'result' : store.get().viewMode,
      maskVersion: store.get().maskVersion + 1,
      depthVersion: store.get().depthVersion + (result.depthMap ? 1 : 0),
    };
    store.set(patch);
    if (enc.note) log('info', enc.note);
    for (const w of result.warnings) log('warn', w);
    log('success', `Done in ${(ms / 1000).toFixed(2)} s: ${enc.width}x${enc.height} ${enc.format.toUpperCase()} (${(enc.bytes / 1024).toFixed(1)} KB)`);
  } catch (err) {
    if (token !== runToken) return;
    const msg = errMsg(err);
    if (msg === 'Cancelled' || cancelRequested) {
      log('warn', 'Run cancelled.');
      store.set({ running: false, progress: null });
      return;
    }
    log('error', msg);
    store.set({ running: false, progress: null, error: msg });
  }
}

export function cancelRun(): void {
  if (!store.get().running) return;
  cancelRequested = true;
  runToken++;
  terminateWorkers();
  log('warn', 'Cancelling run...');
  store.set({ running: false, progress: null });
}

export function downloadResult(): void {
  const st = store.get();
  if (!assets.resultBlob || !st.result) {
    log('warn', 'No result to download yet.');
    return;
  }
  downloadBlob(assets.resultBlob, st.result.filename);
  log('info', `Downloaded ${st.result.filename} (${(st.result.bytes / 1024).toFixed(1)} KB).`);
}

// ---------------------------------------------------------------------------
// Source loading
// ---------------------------------------------------------------------------
export async function loadSourceFile(file: File): Promise<void> {
  const st = store.get();
  if (st.running || st.batchRunning) {
    log('warn', 'Wait for the current run to finish before loading another image.');
    return;
  }
  try {
    log('info', `Decoding ${file.name} (${(file.size / 1048576).toFixed(2)} MB)...`);
    const raster = await decodeImageBlob(file);
    const mp = (raster.width * raster.height) / 1e6;
    const maxMp = store.get().runtime.maxSourceMegapixels;
    if (maxMp > 0 && mp > maxMp) {
      throw new Error(`Image is ${mp.toFixed(1)} MP, above the ${maxMp} MP source limit. Raise it in the runtime settings to allow this file.`);
    }
    assets.source = raster;
    assets.sourceFile = file;
    assets.result = null;
    assets.resultBlob = null;
    assets.mask = null;
    assets.depth = null;
    const meta: SourceMeta = { name: file.name, type: file.type || 'image/*', size: file.size, width: raster.width, height: raster.height };
    store.set({
      source: meta,
      result: null,
      error: null,
      viewMode: 'original',
      tool: 'none',
      zoom: 1,
      panX: 0,
      panY: 0,
      fitToken: store.get().fitToken + 1,
      hasMask: false,
      maskVersion: store.get().maskVersion + 1,
      depthVersion: 0,
      dirty: true,
    });
    log('success', `Loaded ${file.name}: ${raster.width}x${raster.height} px (${mp.toFixed(2)} MP), ${file.type || 'unknown type'}.`);
    await runSingle();
  } catch (err) {
    const msg = errMsg(err);
    log('error', `Could not load ${file.name}: ${msg}`);
    store.set({ error: msg });
  }
}

export async function loadSourceFromBlob(blob: Blob, name = 'clipboard.png'): Promise<void> {
  await loadSourceFile(new File([blob], name, { type: blob.type || 'image/png' }));
}

// ---------------------------------------------------------------------------
// Interactive tools: mask brush and focus picker
// ---------------------------------------------------------------------------
export function setTool(tool: 'none' | 'mask' | 'focus'): void {
  const st = store.get();
  if (tool === 'mask') {
    if (!assets.source) {
      log('warn', 'Load an image first.');
      return;
    }
    const patch: Partial<typeof st> = { tool: 'mask', viewMode: 'original', selectedStep: 'erase' };
    if (!st.pipeline.enabled.erase) {
      patch.pipeline = { ...st.pipeline, enabled: { ...st.pipeline.enabled, erase: true } };
      patch.dirty = true;
      patch.activePresetId = null;
    }
    store.set(patch);
    persistState();
    return;
  }
  if (tool === 'focus') {
    if (!assets.source) {
      log('warn', 'Load an image first.');
      return;
    }
    const patch: Partial<typeof st> = { tool: 'focus', selectedStep: 'depthBlur' };
    if (!st.pipeline.enabled.depthBlur) {
      patch.pipeline = { ...st.pipeline, enabled: { ...st.pipeline.enabled, depthBlur: true } };
      patch.dirty = true;
      patch.activePresetId = null;
    }
    store.set(patch);
    persistState();
    return;
  }
  store.set({ tool: 'none' });
}

function ensureMask(): MaskRaster | null {
  const src = assets.source;
  if (!src) return null;
  if (!assets.mask || assets.mask.width !== src.width || assets.mask.height !== src.height) {
    assets.mask = { width: src.width, height: src.height, data: new Uint8Array(src.width * src.height) };
  }
  return assets.mask;
}

export function setBrushMode(mode: 'add' | 'subtract'): void {
  store.set({ brushMode: mode });
}

export function setBrushSize(size: number): void {
  store.set({ brushSize: Math.max(1, Math.min(400, Math.round(size))) });
}

/** Paint a circular brush segment in source pixel coordinates. */
export function paintMaskSegment(x0: number, y0: number, x1: number, y1: number): void {
  const st = store.get();
  if (st.tool !== 'mask') return;
  const mask = ensureMask();
  const src = assets.source;
  if (!mask || !src) return;
  const r = Math.max(1, st.brushSize / 2);
  const add = st.brushMode === 'add';
  const value = add ? 255 : 0;
  const stamp = (cx: number, cy: number): void => {
    const minX = Math.max(0, Math.floor(cx - r));
    const maxX = Math.min(mask.width - 1, Math.ceil(cx + r));
    const minY = Math.max(0, Math.floor(cy - r));
    const maxY = Math.min(mask.height - 1, Math.ceil(cy + r));
    const r2 = r * r;
    for (let y = minY; y <= maxY; y++) {
      const dy = y + 0.5 - cy;
      for (let x = minX; x <= maxX; x++) {
        const dx = x + 0.5 - cx;
        if (dx * dx + dy * dy <= r2) mask.data[y * mask.width + x] = value;
      }
    }
  };
  const dist = Math.hypot(x1 - x0, y1 - y0);
  const steps = Math.max(1, Math.ceil(dist / Math.max(1, r * 0.4)));
  for (let i = 0; i <= steps; i++) stamp(x0 + ((x1 - x0) * i) / steps, y0 + ((y1 - y0) * i) / steps);
  store.set({ maskVersion: st.maskVersion + 1, hasMask: true, dirty: true });
}

export function clearMask(): void {
  const st = store.get();
  if (!assets.mask) return;
  assets.mask.data.fill(0);
  store.set({ maskVersion: st.maskVersion + 1, hasMask: false, dirty: true });
  log('info', 'Mask cleared.');
}

export function pickFocusPoint(nx: number, ny: number): void {
  const st = store.get();
  const x = Math.min(1, Math.max(0, nx));
  const y = Math.min(1, Math.max(0, ny));
  const pipeline: Pipeline = {
    ...st.pipeline,
    depthBlur: { ...st.pipeline.depthBlur, focusX: Math.round(x * 1000) / 1000, focusY: Math.round(y * 1000) / 1000 },
  };
  store.set({ pipeline, dirty: true, selectedStep: 'depthBlur', activePresetId: null });
  log('info', `Focus point set to ${(x * 100).toFixed(1)}% x ${(y * 100).toFixed(1)}%.`);
  persistState();
  maybeAutoRun();
}

/** Resolve the mask for the eraser at a different working size. */
export function maskForSize(width: number, height: number): MaskRaster | null {
  if (!assets.mask) return null;
  return scaleMask(assets.mask, width, height);
}

// ---------------------------------------------------------------------------
// Model management
// ---------------------------------------------------------------------------
export async function refreshModelCache(): Promise<void> {
  try {
    const ids = await cachedModelIds();
    const storage = await storageEstimate();
    store.set({ cachedModels: [...ids], storage });
  } catch {
    // best effort
  }
}

export async function downloadModel(id: string): Promise<void> {
  const spec = MODEL_BY_ID[id];
  if (!spec) {
    log('warn', `Unknown model: ${id}`);
    return;
  }
  if (store.get().modelDownload) {
    log('warn', 'Another model download is already in progress.');
    return;
  }
  log('info', `Downloading ${spec.label} (${(spec.bytes / 1048576).toFixed(1)} MB)...`);
  store.set({ modelDownload: { id, fraction: 0, label: 'Starting' } });
  try {
    const res = await fetchModelBuffer(spec, (p: ModelProgress) => {
      const label =
        p.phase === 'verify' ? 'Verifying SHA-256' : p.phase === 'cache' ? 'Checking cache' : `Downloading from ${p.source ?? 'source'}`;
      store.set({ modelDownload: { id, fraction: Math.min(1, p.total ? p.loaded / p.total : 0), label } });
    });
    log('success', `${spec.label} ready (${res.source === 'memory' ? 'already in memory' : res.source}).`);
    await refreshModelCache();
  } catch (err) {
    log('error', errMsg(err));
  } finally {
    store.set({ modelDownload: null });
  }
}

export async function removeModel(id: string): Promise<void> {
  const ok = await deleteCachedModel(id);
  log(ok ? 'info' : 'warn', ok ? `Removed cached model ${id}.` : `Model ${id} was not in the cache.`);
  await refreshModelCache();
}

export async function clearAllModels(): Promise<void> {
  await clearModelCache();
  log('info', 'Cleared all cached model weights.');
  await refreshModelCache();
}

export function freeWorkerMemory(): void {
  if (store.get().running || store.get().batchRunning) {
    log('warn', 'Stop the running job before unloading model memory.');
    return;
  }
  terminateWorkers();
  log('info', 'Unloaded ONNX sessions from worker memory. The next run reloads weights from the cache.');
}

// ---------------------------------------------------------------------------
// Batch mode
// ---------------------------------------------------------------------------
let batchCancel = false;

export function addBatchFiles(list: FileList | File[]): void {
  const files = Array.from(list).filter((f) => /^image\//.test(f.type) || /\.(jpe?g|png|webp|avif|gif|bmp|svg)$/i.test(f.name));
  if (!files.length) {
    log('warn', 'No image files were found in the selection.');
    return;
  }
  const st = store.get();
  let id = st.nextBatchId;
  const items = [...st.batchItems];
  for (const f of files) {
    const rel = (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name;
    items.push({ id: id++, file: f, name: f.name, relPath: rel, status: 'pending', progress: 0, stage: '', message: '' });
  }
  store.set({ batchItems: items, nextBatchId: id, batchZipReady: false });
  assets.batchZip = null;
  log('info', `Added ${files.length} image(s) to the batch queue (${items.length} queued).`);
}

export function removeBatchItem(id: number): void {
  const st = store.get();
  if (st.batchRunning) return;
  store.set({ batchItems: st.batchItems.filter((i) => i.id !== id), batchZipReady: false });
  assets.batchZip = null;
}

export function clearBatch(): void {
  if (store.get().batchRunning) return;
  store.set({ batchItems: [], batchZipReady: false, batchOverall: 0, batchStage: '' });
  assets.batchZip = null;
  assets.batchOutputs = new Map();
}

export function updateBatchOption<K extends keyof BatchOptions>(key: K, value: BatchOptions[K]): void {
  store.set({ batchOptions: { ...store.get().batchOptions, [key]: value } });
}

function updateBatchItem(id: number, patch: Partial<BatchItem>): void {
  const items = store.get().batchItems.map((i) => (i.id === id ? { ...i, ...patch } : i));
  store.set({ batchItems: items });
}

export async function runBatch(): Promise<void> {
  const st0 = store.get();
  if (st0.batchRunning) return;
  if (st0.running) {
    log('warn', 'A single-image run is in progress; wait for it to finish.');
    return;
  }
  if (!st0.batchItems.length) {
    log('warn', 'Add images to the batch first.');
    return;
  }
  const caps = st0.caps ?? (await detectCapabilities());
  if (!st0.caps) store.set({ caps });
  const pipeline = st0.pipeline;
  const runtime = st0.runtime;
  batchCancel = false;
  assets.batchZip = null;
  assets.batchOutputs = new Map();
  const started = performance.now();
  store.set({
    batchRunning: true,
    batchZipReady: false,
    batchOverall: 0,
    batchStage: 'Starting batch',
    batchItems: st0.batchItems.map((i) => ({ ...i, status: 'pending', progress: 0, stage: '', message: '', error: undefined, outName: undefined, outBytes: undefined })),
  });
  await tick();
  const stepsOn = pipeline.order.filter((s) => s !== 'export' && pipeline.enabled[s]);
  log('info', `Batch started: ${st0.batchItems.length} file(s), steps [${stepsOn.join(', ') || 'none'}] -> ${pipeline.export.format.toUpperCase()}`);
  const queue = store.get().batchItems.slice();
  let okCount = 0;
  let failCount = 0;
  let skipCount = 0;

  for (let i = 0; i < queue.length; i++) {
    if (batchCancel) break;
    const item = queue[i];
    updateBatchItem(item.id, { status: 'running', progress: 0, stage: 'Decoding', error: undefined });
    store.set({ batchStage: `File ${i + 1}/${queue.length}: ${item.name}` });
    try {
      const raster = await decodeImageBlob(item.file);
      const mp = (raster.width * raster.height) / 1e6;
      if (runtime.maxSourceMegapixels > 0 && mp > runtime.maxSourceMegapixels) {
        throw new Error(`Image is ${mp.toFixed(1)} MP, above the ${runtime.maxSourceMegapixels} MP source limit.`);
      }
      const result = await executePipeline(raster, pipeline, { runtime, caps }, {
        mask: assets.mask,
        isCancelled: () => batchCancel,
        onProgress: (p) => {
          const frac = (i + Math.min(1, Math.max(0, p.fraction))) / queue.length;
          store.set({ batchOverall: Math.min(1, frac), batchStage: `File ${i + 1}/${queue.length}: ${item.name} - ${p.stage}` });
          updateBatchItem(item.id, { progress: (p.index + p.fraction) / Math.max(1, p.total), stage: p.stage });
        },
        onLog: (level, text) => {
          if (level === 'warn' || level === 'error') log(level, `${item.name}: ${text}`);
        },
      });
      if (batchCancel) throw new Error('Cancelled');
      updateBatchItem(item.id, { stage: 'Encoding' });
      const enc = await encodeRaster(result.raster, pipeline.export, item.name);
      assets.batchOutputs.set(item.id, { blob: enc.blob, name: enc.filename });
      const note = enc.note ? ` ${enc.note}` : '';
      if (enc.note) log('info', `${item.name}: ${enc.note}`);
      updateBatchItem(item.id, {
        status: 'done',
        progress: 1,
        stage: 'Done',
        outName: enc.filename,
        outBytes: enc.bytes,
        message: `${enc.width}x${enc.height} ${enc.format.toUpperCase()} ${(enc.bytes / 1024).toFixed(1)} KB.${note}`,
      });
      okCount++;
    } catch (err) {
      const msg = errMsg(err);
      if (msg === 'Cancelled' || batchCancel) {
        updateBatchItem(item.id, { status: 'skipped', stage: 'Cancelled', error: 'Cancelled' });
        skipCount++;
      } else {
        updateBatchItem(item.id, { status: 'error', stage: 'Failed', error: msg });
        failCount++;
        log('error', `${item.name}: ${msg}`);
        if (store.get().batchOptions.stopOnError) {
          store.set({ batchStage: 'Stopped on the first error' });
          log('warn', 'Batch stopped on the first error (stopOnError is enabled).');
          break;
        }
      }
    }
    store.set({ batchOverall: Math.min(1, (i + 1) / queue.length) });
    await tick();
  }

  if (batchCancel) {
    for (const it of store.get().batchItems) {
      if (it.status === 'pending') updateBatchItem(it.id, { status: 'skipped', stage: 'Cancelled', error: 'Batch cancelled' });
    }
  }

  if (assets.batchOutputs.size > 0) {
    try {
      store.set({ batchStage: 'Building zip archive' });
      await tick();
      const entries: Record<string, Uint8Array> = {};
      const manifest = {
        tool: `Cutscale ${APP_VERSION}`,
        generatedAt: new Date().toISOString(),
        steps: stepsOn,
        export: pipeline.export,
        files: [] as { input: string; output: string; bytes: number }[],
      };
      const used = new Set<string>();
      for (const item of store.get().batchItems) {
        const out = assets.batchOutputs.get(item.id);
        if (!out) continue;
        const dir = item.relPath.includes('/') ? item.relPath.slice(0, item.relPath.lastIndexOf('/') + 1) : '';
        let path = `${dir}${out.name}`;
        let n = 1;
        while (used.has(path)) {
          const dot = out.name.lastIndexOf('.');
          path = `${dir}${out.name.slice(0, dot)}-${n}${out.name.slice(dot)}`;
          n++;
        }
        used.add(path);
        entries[path] = new Uint8Array(await out.blob.arrayBuffer());
        manifest.files.push({ input: item.relPath, output: path, bytes: out.blob.size });
      }
      if (store.get().batchOptions.includeManifest) {
        entries['cutscale-manifest.json'] = new TextEncoder().encode(JSON.stringify(manifest, null, 2));
      }
      const zipped = zipSync(entries, { level: 0 });
      const zipName = `${(store.get().batchOptions.zipName.trim() || 'cutscale-batch').replace(/[<>:"/\\|?*]/g, '_')}.zip`;
      const blob = new Blob([new Uint8Array(zipped)], { type: 'application/zip' });
      assets.batchZip = { blob, name: zipName, bytes: blob.size };
      store.set({ batchZipReady: true, batchOverall: 1, batchStage: 'Zip ready' });
      log('success', `Batch finished in ${((performance.now() - started) / 1000).toFixed(1)} s: ${okCount} done, ${failCount} failed${skipCount ? `, ${skipCount} skipped` : ''}. Zip ${zipName} is ${(blob.size / 1024).toFixed(1)} KB.`);
    } catch (err) {
      log('error', `Could not build the zip archive: ${errMsg(err)}`);
    }
  } else {
    log('warn', `Batch finished with no outputs: ${okCount} done, ${failCount} failed${skipCount ? `, ${skipCount} skipped` : ''}.`);
  }
  store.set({ batchRunning: false });
}

export function cancelBatch(): void {
  if (!store.get().batchRunning) return;
  batchCancel = true;
  terminateWorkers();
  log('warn', 'Cancelling batch...');
}

export function downloadBatchZip(): void {
  const zip = assets.batchZip;
  if (!zip) {
    log('warn', 'No batch zip is ready yet.');
    return;
  }
  downloadBlob(zip.blob, zip.name);
  log('info', `Downloaded ${zip.name} (${(zip.bytes / 1024).toFixed(1)} KB).`);
}
