// Shared types for Cutscale. Everything under src/lib is framework-free so it
// can run on the UI thread, inside Web Workers and under Vitest in Node.

/** RGBA raster, row-major, 4 bytes per pixel. */
export interface Raster {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

/** 8-bit coverage mask (0 = untouched, 255 = erase/selected). */
export interface MaskRaster {
  width: number;
  height: number;
  data: Uint8Array;
}

export type FormatId = 'png' | 'jpeg' | 'webp' | 'avif';

export type ProviderPref = 'auto' | 'webgpu' | 'wasm';
export type ResolvedProvider = 'webgpu' | 'wasm';

export type StepId =
  | 'erase'
  | 'cutout'
  | 'chromaKey'
  | 'corridorKey'
  | 'colorize'
  | 'faceRestore'
  | 'depthBlur'
  | 'upscale'
  | 'composite'
  | 'enhance'
  | 'geometry'
  | 'resize'
  | 'export';

/** Default execution order. Users can reorder every step in the pipeline. */
export const DEFAULT_ORDER: StepId[] = [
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

/** Steps that run ONNX models. They use a worker and can download weights. */
export const AI_STEPS: StepId[] = ['cutout', 'corridorKey', 'upscale', 'erase', 'depthBlur', 'faceRestore', 'colorize'];

// ---------------------------------------------------------------------------
// Step options
// ---------------------------------------------------------------------------

export type CutoutModelFamily = 'auto' | 'birefnet-lite' | 'ormbg' | 'isnet';

export interface CutoutOptions {
  /** auto picks BiRefNet-Lite on WebGPU and IS-Net INT8 on WebAssembly. */
  model: CutoutModelFamily;
  /** Overrides the global runtime provider for this step only. */
  engine: ProviderPref;
  /** Gaussian sigma (px) applied to the matte after thresholding/levels. */
  feather: number;
  /** Positive expands the matte outward, negative pulls it inward (px). */
  shift: number;
  /** Contrast around the 0.5 matte midpoint. 1 = unchanged. */
  contrast: number;
  /** Gamma on the matte. Below 1 lifts faint alpha, above 1 hardens it. */
  gamma: number;
  /** Matte level mapped to zero (0..0.45). */
  blackPoint: number;
  /** Matte level mapped to one (0.55..1). */
  whitePoint: number;
  invert: boolean;
  /** Multiply the new matte with an alpha channel the image already had. */
  preserveAlpha: boolean;
  /** Remove foreground islands smaller than this many pixels. 0 = off. */
  minIsland: number;
  /** Edge colour decontamination strength (0..1). Removes background spill. */
  decontaminate: number;
  /** Sigma (px) of the background colour estimate used by decontamination. */
  decontaminateRadius: number;
}

export type ChromaAlgorithm = 'ratio' | 'chroma';
export type SpillChannelPref = 'auto' | 'red' | 'green' | 'blue';

export interface ChromaKeyOptions {
  /** Colour to key out, as #rrggbb (default classic chroma green #00b140). */
  keyColor: string;
  /** ratio = brightness-invariant screen dominance; chroma = CbCr distance to the key colour. */
  algorithm: ChromaAlgorithm;
  /** 0..0.95: how much of the key colour likeness counts as background. */
  tolerance: number;
  /** 0.01..0.95: width of the soft edge transition. */
  softness: number;
  /** Channel despill removes spill from; auto = dominant channel of keyColor. */
  spillChannel: SpillChannelPref;
  /** 0..1: luminance-preserving despill strength. */
  despill: number;
  /** Remove foreground islands smaller than this many pixels. 0 = off. */
  despeckle: number;
  /** Fill transparent holes inside the foreground smaller than this many pixels. 0 = off. */
  fillHoles: number;
  /** Gaussian sigma applied to the resulting alpha (px). */
  feather: number;
  /** Positive erodes the matte (removes edge fringe), negative grows it (px, approximate). */
  choke: number;
  /** Multiply the new alpha with an alpha the image already had. */
  preserveAlpha: boolean;
}

export type CorridorKeyModelId =
  | 'fp16-512'
  | 'fp16-1024'
  | 'fp16-1536'
  | 'fp16-2048'
  | 'int8-512'
  | 'int8-768'
  | 'int8-1024';

export interface CorridorKeyOptions {
  /** Bucket / precision of the CorridorKey v1 ONNX export. */
  model: CorridorKeyModelId;
  engine: ProviderPref;
  /** chroma = derive a coarse hint with the native chroma keyer; alpha = use the raster's alpha channel. */
  hintMode: 'chroma' | 'alpha';
  /** Screen colour used for the coarse hint and to pick the despill channel. */
  keyColor: string;
  /** Native chroma-keyer tolerance used when hintMode is chroma. */
  hintTolerance: number;
  /** Native chroma-keyer softness used when hintMode is chroma. */
  hintSoftness: number;
  /** Despill channel: auto follows the dominant channel of keyColor. */
  spillChannel: SpillChannelPref;
  /** 0..1 luminance-preserving despill on the predicted straight foreground. */
  despill: number;
  /** Remove foreground islands smaller than this many pixels from the predicted alpha. 0 = off. */
  despeckle: number;
  /** Gaussian sigma applied to the predicted alpha (px). */
  feather: number;
  /** Multiply the predicted alpha with the alpha the image already had. */
  preserveAlpha: boolean;
}

export type UpscaleModelFamily =
  | 'realesr-general'
  | 'realesr-general-wdn'
  | 'realesr-anime'
  | 'realesrgan-x4plus';

export interface UpscaleOptions {
  model: UpscaleModelFamily;
  engine: ProviderPref;
  /** 2, 4 or 8. 8 runs two model passes (4x then 4x from a 2x reduced intermediate). */
  scale: number;
  /** Source pixels per tile edge. 0 = auto (128 on WebGPU, 64 on WebAssembly). */
  tileSize: number;
  /** Context border (source px) fed to the model around each tile, then cropped. */
  tilePad: number;
  /** Blend ratio of a plain Lanczos resize mixed back over the model output. */
  textureMix: number;
  /** Alpha channel upsampling: smooth bilinear or hard nearest neighbour. */
  alphaUpsample: 'bilinear' | 'nearest';
  /** Bleed opaque colours into transparent pixels before upscaling RGB. */
  colorBleed: boolean;
  /** Dilation passes used for the colour bleed (2..12). */
  colorBleedPasses: number;
  /** Hard cap on the output long edge (px). 0 = no edge cap. */
  maxOutputEdge: number;
  /** Hard cap on output megapixels. 0 = no cap. */
  maxOutputMegapixels: number;
  /** What to do when the requested scale would exceed a cap. */
  oversizePolicy: 'downscale' | 'error';
}

export interface EraseOptions {
  model: 'migan';
  engine: ProviderPref;
  /** Grow the painted mask outward by this many pixels before inpainting. */
  maskGrow: number;
  /** Feather (px) used when blending the inpainted region back. */
  maskFeather: number;
  /** crop = only the mask bounding box + context is resized; full = whole image. */
  contextMode: 'crop' | 'full';
  /** Context padding around the mask bounding box, percent of its longer side. */
  contextPad: number;
  /** Long edge (px) of the image sent to MI-GAN (256..768). */
  workSize: number;
  /** Keep the alpha channel of the source raster untouched. */
  preserveAlpha: boolean;
}

export interface DepthBlurOptions {
  model: 'depth-anything-v2-small';
  engine: ProviderPref;
  /** Depth network input side, rounded down to a multiple of 14 (14..700). */
  inputSize: number;
  /** Focus point in normalised image coordinates (0..1). Picked on the canvas. */
  focusX: number;
  focusY: number;
  /** Depth range that stays fully sharp, in normalised depth units (0..1). */
  focusRange: number;
  /** Curve exponent on the blur ramp. Higher = more of the scene stays sharp. */
  falloff: number;
  /** Blur radius at full defocus, in pixels per 1000 px of image long edge. */
  maxBlur: number;
  /** Number of discrete blur layers blended per pixel (2..8). */
  layers: number;
  /** Show depth map in the viewport after running (stores it for the Depth view). */
  keepDepthMap: boolean;
}

export interface FaceRestoreOptions {
  model: 'gfpgan-v1.4';
  detector: 'scrfd-2.5g';
  engine: ProviderPref;
  /** Blend factor between the original face pixels and the restored ones. */
  strength: number;
  /** SCRFD detection score threshold (0.1..0.9). */
  detThreshold: number;
  /** IoU threshold for non-maximum suppression (0.1..0.9). */
  nmsThreshold: number;
  /** Maximum number of faces restored per image (1..20). */
  maxFaces: number;
  /** Ignore detections whose box is smaller than this many pixels (long edge). */
  minFacePx: number;
  /** Soft border (px at 512 scale) that feathers the restored crop into place. */
  feather: number;
}

export interface ColorizeOptions {
  model: 'ddcolor-tiny';
  engine: ProviderPref;
  /** Multiplier applied to predicted Lab a/b channels (0..2). */
  colorScale: number;
  /** Soft cap on chroma at L*=50; 0 disables the cap (0..100). */
  maxChroma: number;
  /** Chroma values below this fade to neutral; 0 disables the fade (0..40). */
  faintThreshold: number;
  /** Extra saturation multiplier applied after scaling (0..2). */
  saturation: number;
  /** Blend between original RGB and colorised RGB (0..1). */
  blend: number;
}

export interface EnhanceOptions {
  brightness: number;
  contrast: number;
  saturation: number;
  /** Positive warms the image (red up, blue down), negative cools it. */
  temperature: number;
  gamma: number;
  /** Unsharp mask amount (0..100). */
  sharpen: number;
  /** Unsharp mask sigma in pixels (0.5..10). */
  sharpenRadius: number;
  autoContrast: boolean;
  autoWhiteBalance: boolean;
  /** Darken corners (0..100). */
  vignette: number;
}

export type CropAspect = 'free' | '1:1' | '4:3' | '3:4' | '16:9' | '9:16' | '4:5' | '5:4' | '3:2' | '2:3';
export type CropAnchor =
  | 'center'
  | 'top-left'
  | 'top'
  | 'top-right'
  | 'left'
  | 'right'
  | 'bottom-left'
  | 'bottom'
  | 'bottom-right';

export interface GeometryOptions {
  /** Clockwise rotation in 90 degree steps. */
  rotate: 0 | 90 | 180 | 270;
  /** Extra rotation in degrees (-45..45) applied after the quarter turns. */
  angle: number;
  flipH: boolean;
  flipV: boolean;
  cropEnabled: boolean;
  /** Explicit crop rectangle in px of the rotated image. 0 = derive it. */
  cropX: number;
  cropY: number;
  cropW: number;
  cropH: number;
  cropAspect: CropAspect;
  cropAnchor: CropAnchor;
}

export interface ResizeOptions {
  mode: 'off' | 'dimensions' | 'percentage' | 'longEdge' | 'megapixels';
  width: number;
  height: number;
  /** 0 = derive from width/height ratio. */
  percentage: number;
  longEdge: number;
  megapixels: number;
  /** How dimensions are fitted into width x height. */
  fit: 'contain' | 'cover' | 'stretch';
  allowUpscale: boolean;
  smoothing: 'high' | 'medium' | 'low';
}

export interface ExportOptions {
  format: FormatId;
  /** Lossy quality 1..100 (JPEG, WebP, AVIF). Ignored for PNG. */
  quality: number;
  /** Binary-search quality to fit under this many KB. 0 = off. */
  targetSizeKB: number;
  /** auto/never keep alpha when the format supports it; always flattens. */
  flatten: 'auto' | 'never' | 'always';
  /** Colour used when transparency is flattened. */
  flattenColor: string;
  /** Downscale the export so the long edge is at most this (0 = off). */
  maxDimension: number;
  /** Appended before the extension, e.g. photo-cutdown.png. */
  filenameSuffix: string;
}

export interface PipelineValues {
  cutout: CutoutOptions;
  chromaKey: ChromaKeyOptions;
  corridorKey: CorridorKeyOptions;
  composite: CompositeOptions;
  upscale: UpscaleOptions;
  erase: EraseOptions;
  depthBlur: DepthBlurOptions;
  faceRestore: FaceRestoreOptions;
  colorize: ColorizeOptions;
  enhance: EnhanceOptions;
  geometry: GeometryOptions;
  resize: ResizeOptions;
  export: ExportOptions;
}

export interface CompositeOptions {
  background: 'transparent' | 'color' | 'gradient' | 'blur';
  color: string;
  gradientFrom: string;
  gradientTo: string;
  /** Gradient direction in degrees, 0 = left to right, 90 = top to bottom. */
  gradientAngle: number;
  /** Blur sigma (px) of the original image used by the blur background mode. */
  bgBlur: number;
  shadowEnabled: boolean;
  shadowColor: string;
  shadowOpacity: number;
  /** Gaussian sigma (px) of the drop shadow. */
  shadowBlur: number;
  shadowOffsetX: number;
  shadowOffsetY: number;
  outlineEnabled: boolean;
  /** Sticker outline width in pixels. */
  outlineWidth: number;
  outlineColor: string;
  /** Grow the canvas so shadow, outline and padding are never clipped. */
  autoPad: boolean;
  /** Extra padding on every side in pixels. */
  padExtra: number;
  /** Crop to the visible foreground bounds before composing. */
  trimTransparent: boolean;
  /** Margin kept around the foreground when trimming (px). */
  trimMargin: number;
}

export type Pipeline = PipelineValues & {
  order: StepId[];
  enabled: Record<StepId, boolean>;
};

// ---------------------------------------------------------------------------
// Runtime
// ---------------------------------------------------------------------------

export interface RuntimeSettings {
  /** Default provider for every AI step. Steps can override with engine. */
  provider: ProviderPref;
  /** 0 = auto (cores - 1, capped at 4). Only used when cross-origin isolated. */
  wasmThreads: number;
  /** Reveal advanced / expert fields everywhere. */
  expertMode: boolean;
  /** Re-run the pipeline shortly after every setting change. */
  autoRun: boolean;
  /** Extra console logging from workers. */
  debugLogs: boolean;
  /** Refuse to decode images above this many megapixels. 0 = no limit. */
  maxSourceMegapixels: number;
}

export interface Capabilities {
  webgpu: boolean;
  adapterLabel: string;
  shaderF16: boolean;
  maxBufferSize: number;
  maxStorageBuffersPerShaderStage: number;
  crossOriginIsolated: boolean;
  cores: number;
  deviceMemory: number;
  userAgent: string;
  secureContext: boolean;
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'success';

export interface LogEntry {
  id: number;
  at: number;
  level: LogLevel;
  text: string;
  step?: StepId;
}

export interface ExecuteProgress {
  step: StepId;
  index: number;
  total: number;
  fraction: number;
  stage: string;
}

export interface StepResultInfo {
  step: StepId;
  ms: number;
  note?: string;
}

export interface ExecuteResult {
  raster: Raster;
  steps: StepResultInfo[];
  warnings: string[];
  /** Present when the depth-blur step ran with keepDepthMap enabled. */
  depthMap?: { data: Float32Array; width: number; height: number };
}

export interface SourceMeta {
  name: string;
  type: string;
  size: number;
  width: number;
  height: number;
}

export interface ResultMeta {
  width: number;
  height: number;
  format: FormatId | null;
  mime: string | null;
  bytes: number;
  filename: string;
  ms: number;
  steps: StepResultInfo[];
  warnings: string[];
}

export type ViewMode = 'original' | 'result' | 'split' | 'alpha' | 'mask' | 'depth';

export interface BatchItem {
  id: number;
  file: File;
  name: string;
  relPath: string;
  status: 'pending' | 'running' | 'done' | 'error' | 'skipped';
  progress: number;
  stage: string;
  message: string;
  outName?: string;
  outBytes?: number;
  error?: string;
}

export interface BatchOptions {
  /** Name of the downloaded zip, without extension. */
  zipName: string;
  /** Add cutscale-manifest.json to the zip describing inputs, outputs and steps. */
  includeManifest: boolean;
  /** Stop the batch on the first failed file instead of continuing. */
  stopOnError: boolean;
}

export interface ModelCacheStatus {
  id: string;
  cached: boolean;
}
