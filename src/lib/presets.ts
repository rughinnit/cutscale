import { clonePipeline, createDefaultPipeline, mergeKnown } from './defaults';
import type { Pipeline, StepId } from './types';
import { DEFAULT_ORDER } from './types';

export interface Preset {
  id: string;
  name: string;
  description: string;
  builtin: boolean;
  /** Patch applied over the default pipeline. */
  patch: {
    enabled?: Partial<Record<StepId, boolean>>;
    order?: StepId[];
  } & Record<string, unknown>;
}

type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K] };

function patchPipeline(preset: Preset, base?: Pipeline): Pipeline {
  let p = clonePipeline(base ?? createDefaultPipeline());
  const { enabled, order, ...values } = preset.patch;
  p.enabled = {
    erase: false,
    cutout: false,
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
    ...(enabled ?? {}),
  };
  for (const [step, val] of Object.entries(values)) {
    const current = (p as unknown as Record<string, unknown>)[step];
    if (current && val && typeof val === 'object') {
      (p as unknown as Record<string, unknown>)[step] = mergeKnown(current, val);
    }
  }
  if (order) {
    p.order = order;
    for (const s of DEFAULT_ORDER) if (!p.order.includes(s)) p.order.push(s);
  }
  // Export always runs last: it encodes the raster produced by all other steps.
  p.order = [...p.order.filter((s) => s !== 'export'), 'export'];
  return p;
}

export const BUILTIN_PRESETS: Preset[] = [
  {
    id: 'transparent-png',
    name: 'Transparent PNG',
    description: 'Cut the subject out and export a transparent PNG. The default pipeline.',
    builtin: true,
    patch: { enabled: { cutout: true, export: true } },
  },
  {
    id: 'upscaled-cutout',
    name: 'Upscaled cutout',
    description: 'Cut out, upscale 2x with Real-ESRGAN General, export PNG.',
    builtin: true,
    patch: {
      enabled: { cutout: true, upscale: true, export: true },
      upscale: { scale: 2, model: 'realesr-general' },
      export: { format: 'png', filenameSuffix: '-cut-2x' },
    },
  },
  {
    id: 'green-screen-key',
    name: 'Green screen key (native)',
    description: 'Native chroma keyer: removes a green or blue screen colour to alpha, despills the foreground, cleans the matte and exports PNG.',
    builtin: true,
    patch: {
      enabled: { chromaKey: true, export: true },
      order: ['chromaKey', 'export'],
      chromaKey: { keyColor: '#00b140', algorithm: 'ratio', tolerance: 0.35, softness: 0.25, despill: 0.8, despeckle: 80, fillHoles: 120, feather: 0.6, choke: 0 },
      export: { format: 'png', filenameSuffix: '-key' },
    },
  },
  {
    id: 'corridorkey-green',
    name: 'CorridorKey green screen',
    description: 'CorridorKey v1 neural keyer: predicts straight foreground colour and linear alpha from a green-screen plate. Model weights use the Corridor Key Licence (CC BY-NC-SA 4.0 + terms).',
    builtin: true,
    patch: {
      enabled: { corridorKey: true, export: true },
      order: ['corridorKey', 'export'],
      corridorKey: { model: 'fp16-512', hintMode: 'chroma', keyColor: '#00b140', despill: 1 },
      export: { format: 'png', filenameSuffix: '-corridorkey' },
    },
  },
  {
    id: 'sticker',
    name: 'Sticker with outline',
    description: 'Cut out, add a white sticker outline and soft drop shadow, export PNG.',
    builtin: true,
    patch: {
      enabled: { cutout: true, composite: true, export: true },
      composite: {
        background: 'transparent',
        outlineEnabled: true,
        outlineWidth: 8,
        outlineColor: '#ffffff',
        shadowEnabled: true,
        shadowOpacity: 0.4,
        shadowBlur: 18,
        shadowOffsetY: 10,
        autoPad: true,
        padExtra: 4,
      },
      export: { format: 'png', filenameSuffix: '-sticker' },
    },
  },
  {
    id: 'product-white',
    name: 'Product on white',
    description: 'Cut out, trim to the product, center it on a pure white 1600 px canvas, export PNG.',
    builtin: true,
    patch: {
      enabled: { cutout: true, composite: true, resize: true, export: true },
      composite: {
        background: 'color',
        color: '#ffffff',
        autoPad: false,
        trimTransparent: true,
        trimMargin: 24,
      },
      resize: { mode: 'longEdge', longEdge: 1600, allowUpscale: true, fit: 'contain' },
      export: { format: 'png', filenameSuffix: '-product' },
    },
  },
  {
    id: 'depth-portrait',
    name: 'Depth portrait',
    description: 'Estimate depth and blur everything outside the focal plane, export JPEG.',
    builtin: true,
    patch: {
      enabled: { depthBlur: true, export: true },
      depthBlur: { focusX: 0.5, focusY: 0.42, focusRange: 0.12, maxBlur: 16, falloff: 1.5 },
      export: { format: 'jpeg', quality: 92, filenameSuffix: '-dof' },
    },
  },
  {
    id: 'old-photo-colorize',
    name: 'Colorize old photo',
    description: 'Restore faces, colorize with DDColor and apply gentle auto contrast, export JPEG.',
    builtin: true,
    patch: {
      enabled: { colorize: true, faceRestore: true, enhance: true, export: true },
      order: ['colorize', 'faceRestore', 'enhance', 'export'],
      colorize: { colorScale: 1, maxChroma: 0, faintThreshold: 0, blend: 1 },
      enhance: { autoContrast: true, sharpen: 15 },
      export: { format: 'jpeg', quality: 94, filenameSuffix: '-color' },
    },
  },
  {
    id: 'object-eraser',
    name: 'Object eraser',
    description: 'Erase the painted region with MI-GAN, keep everything else untouched, export PNG.',
    builtin: true,
    patch: {
      enabled: { erase: true, export: true },
      order: ['erase', 'export'],
      export: { format: 'png', filenameSuffix: '-clean' },
    },
  },
  {
    id: 'anime-upscale',
    name: 'Anime / line art upscale',
    description: 'Upscale illustrations and screenshots 4x with Real-ESRGAN Anime 6B, export PNG.',
    builtin: true,
    patch: {
      enabled: { upscale: true, export: true },
      upscale: { model: 'realesr-anime', scale: 4, textureMix: 0.05 },
      export: { format: 'png', filenameSuffix: '-4x' },
    },
  },
  {
    id: 'web-optimizer',
    name: 'Web optimizer',
    description: 'No AI: limit to 1920 px long edge and compress to under 300 KB WebP.',
    builtin: true,
    patch: {
      enabled: { resize: true, export: true },
      resize: { mode: 'longEdge', longEdge: 1920, allowUpscale: false },
      export: {
        format: 'webp',
        quality: 82,
        targetSizeKB: 300,
        filenameSuffix: '-web',
      },
    },
  },
];

export function applyPreset(preset: Preset, base?: Pipeline): Pipeline {
  return patchPipeline(preset, base);
}

export function isValidPreset(value: unknown): value is Preset {
  if (!value || typeof value !== 'object') return false;
  const p = value as Partial<Preset>;
  return typeof p.id === 'string' && typeof p.name === 'string' && !!p.patch && typeof p.patch === 'object';
}

export type { DeepPartial };
