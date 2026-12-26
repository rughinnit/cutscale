import type {
  Pipeline,
  PipelineValues,
  RuntimeSettings,
  StepId,
} from './types';
import { DEFAULT_ORDER } from './types';

export const STEP_IDS: StepId[] = [
  'erase',
  'cutout',
  'chromaKey',
  'corridorKey',
  'colorize',
  'faceRestore',
  'depthBlur',
  'upscale',
  'composite',
  'enhance',
  'geometry',
  'resize',
  'export',
];

export const DEFAULT_VALUES: PipelineValues = {
  erase: {
    model: 'migan',
    engine: 'auto',
    maskGrow: 8,
    maskFeather: 4,
    contextMode: 'crop',
    contextPad: 25,
    workSize: 512,
    preserveAlpha: true,
  },
  cutout: {
    model: 'auto',
    engine: 'auto',
    feather: 0.6,
    shift: 0,
    contrast: 1,
    gamma: 1,
    blackPoint: 0,
    whitePoint: 1,
    invert: false,
    preserveAlpha: true,
    minIsland: 0,
    decontaminate: 0.35,
    decontaminateRadius: 3,
  },
  chromaKey: {
    keyColor: '#00b140',
    algorithm: 'ratio',
    tolerance: 0.35,
    softness: 0.25,
    spillChannel: 'auto',
    despill: 0.8,
    despeckle: 0,
    fillHoles: 0,
    feather: 0.6,
    choke: 0,
    preserveAlpha: true,
  },
  corridorKey: {
    model: 'fp16-512',
    engine: 'auto',
    hintMode: 'chroma',
    keyColor: '#00b140',
    hintTolerance: 0.35,
    hintSoftness: 0.25,
    spillChannel: 'auto',
    despill: 1,
    despeckle: 0,
    feather: 0,
    preserveAlpha: false,
  },
  colorize: {
    model: 'ddcolor-tiny',
    engine: 'auto',
    colorScale: 1,
    maxChroma: 0,
    faintThreshold: 0,
    saturation: 1,
    blend: 1,
  },
  faceRestore: {
    model: 'gfpgan-v1.4',
    detector: 'scrfd-2.5g',
    engine: 'auto',
    strength: 0.8,
    detThreshold: 0.5,
    nmsThreshold: 0.4,
    maxFaces: 5,
    minFacePx: 24,
    feather: 24,
  },
  depthBlur: {
    model: 'depth-anything-v2-small',
    engine: 'auto',
    inputSize: 518,
    focusX: 0.5,
    focusY: 0.45,
    focusRange: 0.12,
    falloff: 1.5,
    maxBlur: 14,
    layers: 5,
    keepDepthMap: true,
  },
  upscale: {
    model: 'realesr-general',
    engine: 'auto',
    scale: 4,
    tileSize: 0,
    tilePad: 16,
    textureMix: 0.12,
    alphaUpsample: 'bilinear',
    colorBleed: true,
    colorBleedPasses: 6,
    maxOutputEdge: 8192,
    maxOutputMegapixels: 36,
    oversizePolicy: 'downscale',
  },
  composite: {
    background: 'transparent',
    color: '#ffffff',
    gradientFrom: '#f8fafc',
    gradientTo: '#cbd5e1',
    gradientAngle: 180,
    bgBlur: 16,
    shadowEnabled: false,
    shadowColor: '#000000',
    shadowOpacity: 0.35,
    shadowBlur: 24,
    shadowOffsetX: 0,
    shadowOffsetY: 12,
    outlineEnabled: false,
    outlineWidth: 6,
    outlineColor: '#ffffff',
    autoPad: true,
    padExtra: 0,
    trimTransparent: false,
    trimMargin: 0,
  },
  enhance: {
    brightness: 0,
    contrast: 0,
    saturation: 0,
    temperature: 0,
    gamma: 1,
    sharpen: 0,
    sharpenRadius: 1.5,
    autoContrast: false,
    autoWhiteBalance: false,
    vignette: 0,
  },
  geometry: {
    rotate: 0,
    angle: 0,
    flipH: false,
    flipV: false,
    cropEnabled: false,
    cropX: 0,
    cropY: 0,
    cropW: 0,
    cropH: 0,
    cropAspect: 'free',
    cropAnchor: 'center',
  },
  resize: {
    mode: 'off',
    width: 1280,
    height: 1280,
    percentage: 50,
    longEdge: 1920,
    megapixels: 2,
    fit: 'contain',
    allowUpscale: true,
    smoothing: 'high',
  },
  export: {
    format: 'png',
    quality: 90,
    targetSizeKB: 0,
    flatten: 'auto',
    flattenColor: '#ffffff',
    maxDimension: 0,
    filenameSuffix: '-cutscale',
  },
};

export function createDefaultPipeline(): Pipeline {
  return {
    ...structuredClone(DEFAULT_VALUES),
    order: [...DEFAULT_ORDER],
    enabled: {
      erase: false,
      cutout: true,
      chromaKey: false,
      corridorKey: false,
      colorize: false,
      faceRestore: false,
      depthBlur: false,
      upscale: false,
      composite: false,
      enhance: false,
      geometry: false,
      resize: false,
      export: true,
    },
  };
}

export const DEFAULT_RUNTIME: RuntimeSettings = {
  provider: 'auto',
  wasmThreads: 0,
  expertMode: false,
  autoRun: false,
  debugLogs: false,
  maxSourceMegapixels: 64,
};

/** Steps whose activation implies async model work. */
export function hasAiSteps(pipeline: Pipeline): boolean {
  return (['cutout', 'corridorKey', 'upscale', 'erase', 'depthBlur', 'faceRestore', 'colorize'] as StepId[]).some(
    (s) => pipeline.enabled[s],
  );
}

export function clonePipeline(p: Pipeline): Pipeline {
  return structuredClone(p);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Deep merge that only accepts keys already present in the base object. */
export function mergeKnown<T>(base: T, patch: unknown): T {
  if (!isPlainObject(base)) {
    return patch === undefined || patch === null ? base : (patch as T);
  }
  if (!isPlainObject(patch)) return base;
  const out: Record<string, unknown> = { ...base };
  for (const key of Object.keys(base)) {
    if (key in patch) {
      out[key] = mergeKnown((base as Record<string, unknown>)[key], patch[key]);
    }
  }
  return out as T;
}

/** Merge a stored pipeline over a fresh default, dropping unknown keys. */
export function restorePipeline(stored: unknown): Pipeline {
  const base = createDefaultPipeline();
  if (!isPlainObject(stored)) return base;
  const merged = mergeKnown(base, stored) as Pipeline;
  // Order must be a permutation of the known step ids.
  const seen = new Set<StepId>();
  const order: StepId[] = [];
  if (Array.isArray(merged.order)) {
    for (const s of merged.order) {
      if (STEP_IDS.includes(s as StepId) && !seen.has(s as StepId)) {
        seen.add(s as StepId);
        order.push(s as StepId);
      }
    }
  }
  for (const s of STEP_IDS) if (!seen.has(s)) order.push(s);
  merged.order = [...order.filter((s) => s !== 'export'), 'export'];
  merged.enabled.export = true;
  return merged;
}

export function restoreRuntime(stored: unknown): RuntimeSettings {
  return mergeKnown(DEFAULT_RUNTIME, stored);
}
