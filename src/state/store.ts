import { useEffect, useState } from 'preact/hooks';
import { restorePipeline, restoreRuntime } from '../lib/defaults';
import { BUILTIN_PRESETS, isValidPreset, type Preset } from '../lib/presets';
import type {
  BatchItem,
  BatchOptions,
  Capabilities,
  LogEntry,
  Pipeline,
  ResultMeta,
  RuntimeSettings,
  SourceMeta,
  StepId,
  ViewMode,
} from '../lib/types';
import type { Raster, MaskRaster } from '../lib/types';

// ---------------------------------------------------------------------------
// Non-reactive pixel buffers. Keeping megabyte arrays out of the reactive
// store avoids diffing them on every state change.
// ---------------------------------------------------------------------------
export const assets: {
  source: Raster | null;
  sourceFile: File | null;
  result: Raster | null;
  resultBlob: Blob | null;
  mask: MaskRaster | null;
  depth: { data: Float32Array; width: number; height: number } | null;
  batchZip: { blob: Blob; name: string; bytes: number } | null;
  batchOutputs: Map<number, { blob: Blob; name: string }>;
} = {
  source: null,
  sourceFile: null,
  result: null,
  resultBlob: null,
  mask: null,
  depth: null,
  batchZip: null,
  batchOutputs: new Map(),
};

export type ViewTab = 'studio' | 'batch' | 'models';

export interface ProgressState {
  label: string;
  fraction: number | null;
  step: StepId | null;
  index: number;
  total: number;
}

export interface ModelDownloadState {
  id: string;
  fraction: number;
  label: string;
}

export interface AppState {
  ready: boolean;
  view: ViewTab;
  pipeline: Pipeline;
  runtime: RuntimeSettings;
  caps: Capabilities | null;
  source: SourceMeta | null;
  result: ResultMeta | null;
  running: boolean;
  progress: ProgressState | null;
  dirty: boolean;
  error: string | null;
  viewMode: ViewMode;
  splitPos: number;
  zoom: number;
  panX: number;
  panY: number;
  fitToken: number;
  selectedStep: StepId | null;
  tool: 'none' | 'mask' | 'focus';
  brushMode: 'add' | 'subtract';
  brushSize: number;
  maskVersion: number;
  hasMask: boolean;
  depthVersion: number;
  logs: LogEntry[];
  showLogs: boolean;
  nextLogId: number;
  presets: Preset[];
  activePresetId: string | null;
  batchItems: BatchItem[];
  batchOptions: BatchOptions;
  batchRunning: boolean;
  batchOverall: number;
  batchStage: string;
  batchZipReady: boolean;
  nextBatchId: number;
  cachedModels: string[];
  storage: { usage: number; quota: number } | null;
  modelDownload: ModelDownloadState | null;
}

const LS_PIPELINE = 'cutscale.pipeline.v1';
const LS_RUNTIME = 'cutscale.runtime.v1';
const LS_PRESETS = 'cutscale.presets.v1';

function readJson(key: string): unknown {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function loadUserPresets(): Preset[] {
  const raw = readJson(LS_PRESETS);
  if (!Array.isArray(raw)) return [];
  return raw.filter(isValidPreset).map((p) => ({ ...p, builtin: false }));
}

const storedRuntime = restoreRuntime(readJson(LS_RUNTIME));

export const initialState: AppState = {
  ready: false,
  view: 'studio',
  pipeline: restorePipeline(readJson(LS_PIPELINE)),
  runtime: storedRuntime,
  caps: null,
  source: null,
  result: null,
  running: false,
  progress: null,
  dirty: false,
  error: null,
  viewMode: 'original',
  splitPos: 0.5,
  zoom: 1,
  panX: 0,
  panY: 0,
  fitToken: 0,
  selectedStep: 'cutout',
  tool: 'none',
  brushMode: 'add',
  brushSize: 24,
  maskVersion: 0,
  hasMask: false,
  depthVersion: 0,
  logs: [],
  showLogs: false,
  nextLogId: 1,
  presets: [...BUILTIN_PRESETS, ...loadUserPresets()],
  activePresetId: 'transparent-png',
  batchItems: [],
  batchOptions: { zipName: 'cutscale-batch', includeManifest: true, stopOnError: false },
  batchRunning: false,
  batchOverall: 0,
  batchStage: '',
  batchZipReady: false,
  nextBatchId: 1,
  cachedModels: [],
  storage: null,
  modelDownload: null,
};

export class Store {
  private state: AppState;
  private listeners = new Set<(s: AppState) => void>();
  constructor(initial: AppState) {
    this.state = initial;
  }
  get(): AppState {
    return this.state;
  }
  set(patch: Partial<AppState> | ((s: AppState) => Partial<AppState>)): void {
    const p = typeof patch === 'function' ? patch(this.state) : patch;
    this.state = { ...this.state, ...p };
    for (const l of this.listeners) l(this.state);
  }
  subscribe(fn: (s: AppState) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
}

export const store = new Store(initialState);

/** Re-render on every store change. The tree is small enough that a single
 * top-level subscription keeps the code simple and predictable. */
export function useAppState(): AppState {
  const [, setTick] = useState(0);
  useEffect(() => store.subscribe(() => setTick((t) => t + 1)), []);
  return store.get();
}

let saveTimer: ReturnType<typeof setTimeout> | null = null;

/** Persist pipeline, runtime and custom presets (debounced). */
export function persistState(): void {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      const s = store.get();
      localStorage.setItem(LS_PIPELINE, JSON.stringify(s.pipeline));
      localStorage.setItem(LS_RUNTIME, JSON.stringify(s.runtime));
      localStorage.setItem(LS_PRESETS, JSON.stringify(s.presets.filter((p) => !p.builtin)));
    } catch {
      // Storage can be full or blocked; persistence is best-effort.
    }
  }, 250);
}
