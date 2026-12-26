import rawModels from './models.data.json';
import type {
  Capabilities,
  CorridorKeyModelId,
  CutoutModelFamily,
  EraseOptions,
  ProviderPref,
  ResolvedProvider,
  RuntimeSettings,
  UpscaleModelFamily,
} from './types';

export interface ModelSpec {
  id: string;
  family: string;
  task: 'cutout' | 'corridor' | 'upscale' | 'erase' | 'depth' | 'colorize' | 'faceDetect' | 'faceRestore';
  label: string;
  precision: string;
  providers: ResolvedProvider[];
  file: string;
  bytes: number;
  sha256: string;
  url: string;
  license: string;
  source: string;
  description: string;
  optional?: boolean;
}

export const MODELS: ModelSpec[] = rawModels as ModelSpec[];
export const MODEL_BY_ID: Record<string, ModelSpec> = Object.fromEntries(
  MODELS.map((m) => [m.id, m]),
);

export const TASK_LABELS: Record<ModelSpec['task'], string> = {
  cutout: 'Background removal / matting',
  corridor: 'Neural chroma keying (CorridorKey)',
  upscale: 'Super-resolution upscaling',
  erase: 'Object erasing (inpainting)',
  depth: 'Depth estimation',
  colorize: 'Colorization',
  faceDetect: 'Face detection and alignment',
  faceRestore: 'Face restoration',
};

export function modelsForTask(task: ModelSpec['task']): ModelSpec[] {
  return MODELS.filter((m) => m.task === task);
}

export function coreModels(): ModelSpec[] {
  return MODELS.filter((m) => !m.optional);
}

/** Resolve the engine for one step: step override, then runtime, then auto. */
export function resolveProvider(
  stepEngine: ProviderPref,
  runtime: Pick<RuntimeSettings, 'provider'>,
  caps: Pick<Capabilities, 'webgpu'>,
): ResolvedProvider {
  const pref = stepEngine !== 'auto' ? stepEngine : runtime.provider;
  if (pref === 'webgpu') return caps.webgpu ? 'webgpu' : 'wasm';
  if (pref === 'wasm') return 'wasm';
  return caps.webgpu ? 'webgpu' : 'wasm';
}

/** Model families offered in the cutout select. */
export const CUTOUT_FAMILIES: { value: CutoutModelFamily; label: string; hint: string }[] = [
  { value: 'auto', label: 'Auto (best for the active engine)', hint: 'BiRefNet-Lite on WebGPU, ORMBG on WebAssembly.' },
  { value: 'birefnet-lite', label: 'BiRefNet-Lite', hint: 'Best edges. 1024 px input, MIT.' },
  { value: 'ormbg', label: 'ORMBG', hint: 'Apache-2.0, fast on CPU threads and GPU. 1024 px input.' },
  { value: 'isnet', label: 'IS-Net general-use', hint: 'Classic saliency model. 1024 px input.' },
];

export const UPSCALE_FAMILIES: { value: UpscaleModelFamily; label: string; hint: string }[] = [
  { value: 'realesr-general', label: 'Real-ESRGAN General x4v3', hint: 'Balanced photos, 1.2M parameters, very fast.' },
  { value: 'realesr-general-wdn', label: 'Real-ESRGAN General WDN x4v3', hint: 'Stronger denoise, removes JPEG artefacts.' },
  { value: 'realesr-anime', label: 'Real-ESRGAN Anime 6B', hint: 'Anime, line art, illustrations, screenshots.' },
  { value: 'realesrgan-x4plus', label: 'Real-ESRGAN x4plus', hint: 'Heavy 16.7M parameter model, maximum texture.' },
];

const UPSCALE_FAMILY_IDS: Record<UpscaleModelFamily, { fp16: string; fp32: string }> = {
  'realesr-general': { fp16: 'realesr-general-x4v3-fp16', fp32: 'realesr-general-x4v3-fp32' },
  'realesr-general-wdn': { fp16: 'realesr-general-wdn-x4v3-fp16', fp32: 'realesr-general-wdn-x4v3-fp32' },
  'realesr-anime': { fp16: 'realesr-anime-fp16', fp32: 'realesr-anime-fp32' },
  'realesrgan-x4plus': { fp16: 'realesrgan-x4plus-fp16', fp32: 'realesrgan-x4plus-fp32' },
};

function spec(id: string): ModelSpec {
  const m = MODEL_BY_ID[id];
  if (!m) throw new Error(`Unknown model id: ${id}`);
  return m;
}

export function pickCutoutModel(
  family: CutoutModelFamily,
  provider: ResolvedProvider,
  caps: Pick<Capabilities, 'shaderF16'>,
): ModelSpec {
  const fam = family === 'auto' ? (provider === 'webgpu' ? 'birefnet-lite' : 'ormbg') : family;
  if (fam === 'birefnet-lite') {
    if (provider === 'webgpu' && caps.shaderF16) return spec('birefnet-lite-fp16');
    return spec('birefnet-lite-fp32');
  }
  if (fam === 'ormbg') return spec('ormbg-fp16');
  return provider === 'webgpu' ? spec('isnet-fp16') : spec('isnet-int8');
}

export function pickUpscaleModel(
  family: UpscaleModelFamily,
  provider: ResolvedProvider,
  caps: Pick<Capabilities, 'shaderF16'>,
): ModelSpec {
  const ids = UPSCALE_FAMILY_IDS[family];
  const wantFp16 = provider === 'webgpu' && caps.shaderF16;
  return spec(wantFp16 ? ids.fp16 : ids.fp32);
}

export function pickDepthModel(
  provider: ResolvedProvider,
  caps: Pick<Capabilities, 'shaderF16'>,
): ModelSpec {
  return provider === 'webgpu' && caps.shaderF16
    ? spec('depth-anything-v2-small-fp16')
    : spec('depth-anything-v2-small-int8');
}

export function pickCorridorModel(modelId: CorridorKeyModelId): ModelSpec {
  return spec(`corridorkey-${modelId}`);
}

/** Working resolution (square side) of a CorridorKey bucket, e.g. fp16-1024 -> 1024. */
export function corridorBucket(modelId: CorridorKeyModelId): number {
  const n = Number(modelId.split('-')[1]);
  return Number.isFinite(n) ? n : 512;
}

/** Options for the CorridorKey step's model select, derived from the registry. */
export const CORRIDOR_MODEL_OPTIONS: { value: CorridorKeyModelId; label: string; hint: string }[] = [
  { value: 'fp16-512', label: '512 - FP16 (138 MB)', hint: 'Lowest memory, works on integrated GPUs; upsampled to full resolution.' },
  { value: 'fp16-1024', label: '1024 - FP16 (149 MB, optional download)', hint: 'Finer edges on HD plates; needs a few GB of VRAM.' },
  { value: 'fp16-1536', label: '1536 - FP16 (166 MB, optional download)', hint: 'For 2K+ plates on desktop GPUs.' },
  { value: 'fp16-2048', label: '2048 - FP16 (191 MB, optional download)', hint: 'Native training resolution, highest fidelity and VRAM cost.' },
  { value: 'int8-512', label: '512 - INT8 (76 MB, optional download)', hint: 'Half the download of FP16, lower edge precision; CPU-friendly.' },
  { value: 'int8-768', label: '768 - INT8 (84 MB, optional download)', hint: 'Middle size for CPU or low-memory GPUs.' },
  { value: 'int8-1024', label: '1024 - INT8 (97 MB, optional download)', hint: 'Larger INT8 bucket for finer edges.' },
];

export function pickEraseModel(_options: EraseOptions): ModelSpec {
  return spec('migan');
}

export function pickColorizeModel(): ModelSpec {
  return spec('ddcolor-tiny');
}

export function pickFaceModels(): { detector: ModelSpec; restorer: ModelSpec } {
  return { detector: spec('scrfd-2.5g'), restorer: spec('gfpgan-v1.4') };
}

/**
 * Providers to try, in order, for a model given the caller's preference.
 * The worker walks this list until an InferenceSession is created and its
 * first run succeeds.
 */
export function providerAttempts(
  model: ModelSpec,
  preferred: ResolvedProvider,
  caps: Pick<Capabilities, 'webgpu'>,
): ResolvedProvider[] {
  const allowed = model.providers.filter((p) => p === 'wasm' || caps.webgpu);
  const order: ResolvedProvider[] = [];
  if (allowed.includes(preferred)) order.push(preferred);
  for (const p of allowed) if (!order.includes(p)) order.push(p);
  return order;
}

export function formatMB(bytes: number): string {
  return `${(bytes / 1048576).toFixed(1)} MB`;
}

export function findModelByFamily(task: ModelSpec['task'], family: string): ModelSpec[] {
  return MODELS.filter((m) => m.task === task && m.family === family);
}
