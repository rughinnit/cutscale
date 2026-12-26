// Declarative schema for every pipeline option. The inspector UI is generated
// from this data, so adding a knob here is enough to make it configurable,
// documented and persisted. Fields flagged expert: true only render while
// Expert mode is on.

import type { StepId } from './types';
import { CORRIDOR_MODEL_OPTIONS, CUTOUT_FAMILIES, UPSCALE_FAMILIES } from './modelRegistry';

export type FieldKind = 'bool' | 'range' | 'number' | 'select' | 'color' | 'text' | 'readonly';

export interface SelectOption {
  value: string | number;
  label: string;
  hint?: string;
}

export interface FieldDef {
  key: string;
  label: string;
  help: string;
  kind: FieldKind;
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
  options?: SelectOption[];
  expert?: boolean;
  placeholder?: string;
  /** Only render when this returns true for the current step values. */
  showIf?: (values: Record<string, unknown>) => boolean;
}

export interface FieldSection {
  title: string;
  description?: string;
  fields: FieldDef[];
}

export interface StepDefinition {
  id: StepId;
  title: string;
  summary: string;
  detail: string;
  ai: boolean;
  sections: FieldSection[];
}

export const STEP_TITLES: Record<StepId, string> = {
  erase: 'Erase objects',
  cutout: 'Cut out subject',
  chromaKey: 'Chroma key (native)',
  corridorKey: 'CorridorKey green screen',
  colorize: 'Colorize',
  faceRestore: 'Restore faces',
  depthBlur: 'Depth blur',
  upscale: 'Upscale',
  composite: 'Background & shadow',
  enhance: 'Enhance',
  geometry: 'Crop, rotate & flip',
  resize: 'Resize',
  export: 'Export',
};

export const STEP_SUMMARIES: Record<StepId, string> = {
  erase: 'MI-GAN inpainting over a painted mask',
  cutout: 'BiRefNet / IS-Net matte with edge controls',
  chromaKey: 'Screen-ratio or CbCr-distance keyer with despill',
  corridorKey: 'CorridorKey v1 neural keyer: straight foreground + linear alpha',
  colorize: 'DDColor Lab a/b prediction',
  faceRestore: 'SCRFD detection + GFPGAN restoration',
  depthBlur: 'Depth Anything V2 depth of field',
  upscale: 'Real-ESRGAN tiled super-resolution',
  composite: 'Background, sticker outline, drop shadow',
  enhance: 'Tone, colour, unsharp mask, vignette',
  geometry: 'Rotation, flips, crop presets, numeric crop',
  resize: 'Dimensions, percentage, long edge, megapixels',
  export: 'Format, quality, target size, transparency',
};

const ENGINE_OPTIONS: SelectOption[] = [
  { value: 'auto', label: 'Auto', hint: 'Follow the global engine setting on the Engine & models tab.' },
  { value: 'webgpu', label: 'WebGPU', hint: 'GPU inference. Requires a WebGPU browser; falls back to CPU if a session fails.' },
  { value: 'wasm', label: 'WebAssembly (CPU)', hint: 'CPU inference with SIMD, plus threads when the page is cross-origin isolated.' },
];

function bool(key: string, label: string, help: string, opts: Partial<FieldDef> = {}): FieldDef {
  return { key, label, help, kind: 'bool', ...opts };
}

function range(key: string, label: string, help: string, min: number, max: number, step: number, opts: Partial<FieldDef> = {}): FieldDef {
  return { key, label, help, kind: 'range', min, max, step, ...opts };
}

function num(key: string, label: string, help: string, min: number, max: number, step: number, opts: Partial<FieldDef> = {}): FieldDef {
  return { key, label, help, kind: 'number', min, max, step, ...opts };
}

function select(key: string, label: string, help: string, options: SelectOption[], opts: Partial<FieldDef> = {}): FieldDef {
  return { key, label, help, kind: 'select', options, ...opts };
}

function color(key: string, label: string, help: string, opts: Partial<FieldDef> = {}): FieldDef {
  return { key, label, help, kind: 'color', ...opts };
}

function text(key: string, label: string, help: string, opts: Partial<FieldDef> = {}): FieldDef {
  return { key, label, help, kind: 'text', ...opts };
}

const isFormatLossy = (v: Record<string, unknown>) => v.format !== 'png';
const formatNotJpeg = (v: Record<string, unknown>) => v.format !== 'jpeg';

export const STEP_DEFS: Record<StepId, StepDefinition> = {
  erase: {
    id: 'erase',
    title: STEP_TITLES.erase,
    summary: STEP_SUMMARIES.erase,
    detail:
      'Removes whatever you painted with the Mask brush and lets MI-GAN synthesise plausible content in its place. The painted mask is stored in source-image coordinates and rescaled if earlier steps change the resolution. Paint the mask on the canvas (Mask brush tool), then run.',
    ai: true,
    sections: [
      {
        title: 'Model & engine',
        description: 'MI-GAN is a small generative inpainting network that takes a uint8 RGB image and a keep-mask.',
        fields: [
          select('model', 'Model', 'Inpainting network. MI-GAN pipeline v2 (MIT, 26.8 MB) is the bundled eraser.', [
            { value: 'migan', label: 'MI-GAN pipeline (26.8 MB)', hint: 'Dynamic input size, fast on both CPU and GPU.' },
          ]),
          select('engine', 'Engine', 'Execution provider for this step. Auto follows the global setting. On CPU the 512 px pipeline takes a couple of seconds per region.', ENGINE_OPTIONS),
        ],
      },
      {
        title: 'Mask handling',
        description: 'Controls how the painted mask is expanded and feathered before inpainting and blending.',
        fields: [
          range('maskGrow', 'Mask grow', 'Expands the painted mask outward by this many pixels so the network also covers the anti-aliased fringe around the removed object. 0 keeps the brush stroke exact.', 0, 64, 1, { unit: 'px' }),
          range('maskFeather', 'Blend feather', 'Gaussian sigma used when blending the inpainted patch back into the original. Larger values hide seams better but soften nearby sharp pixels.', 0, 64, 1, { unit: 'px' }),
          bool('preserveAlpha', 'Preserve alpha channel', 'Keep the source alpha channel untouched by the eraser. Disable to blend alpha toward opaque inside the erased region (useful on cutouts with holes).'),
        ],
      },
      {
        title: 'Inpainting region',
        description: 'How much surrounding context is sent to the network and at what working resolution.',
        fields: [
          select('contextMode', 'Context mode', 'Crop sends only the mask bounding box plus context to the network (fast, higher effective resolution). Full sends the entire image resized to the working size (best when the mask touches the whole scene).', [
            { value: 'crop', label: 'Crop around mask', hint: 'Bounding box + padding, then resized to the working size.' },
            { value: 'full', label: 'Whole image', hint: 'The full frame is resized to the working size.' },
          ]),
          range('contextPad', 'Context padding', 'Extra context around the mask bounding box, as a percentage of the box longer side. More context helps the network continue textures and perspective.', 0, 200, 5, {
            unit: '%',
            showIf: (v) => v.contextMode === 'crop',
          }),
          select('workSize', 'Working size', 'Long edge, in pixels, of the tile sent to MI-GAN. Larger keeps more detail but costs memory and time; the model accepts dynamic sizes.', [
            { value: 256, label: '256 px (fastest)' },
            { value: 384, label: '384 px' },
            { value: 512, label: '512 px (default)' },
            { value: 640, label: '640 px' },
            { value: 768, label: '768 px (most detail)' },
          ]),
        ],
      },
    ],
  },

  cutout: {
    id: 'cutout',
    title: STEP_TITLES.cutout,
    summary: STEP_SUMMARIES.cutout,
    detail:
      'Segments the main subject and writes a real alpha channel. The source is resampled to 1024 x 1024 for the network, then the matte is refined at full resolution with levels, edge shift, feather, island removal and edge colour decontamination before being written as the alpha channel. If a GPU model fails at run time, the worker falls back to ORMBG and then IS-Net on WebAssembly and says so in the log.',
    ai: true,
    sections: [
      {
        title: 'Model & engine',
        description: 'Auto picks BiRefNet-Lite on WebGPU and IS-Net INT8 on WebAssembly so the first run is fast on either path.',
        fields: [
          select('model', 'Model family', 'Auto picks BiRefNet-Lite (WebGPU) or ORMBG (WebAssembly). Forcing a family uses its nearest precision variant for the active engine; IS-Net is also available as a classic alternative.', CUTOUT_FAMILIES.map((f) => ({ value: f.value, label: f.label, hint: f.hint }))),
          select('engine', 'Engine', 'Execution provider for this step. Auto follows the global setting.', ENGINE_OPTIONS),
        ],
      },
      {
        title: 'Matte shaping',
        description: 'Applies after the raw 0..1 matte is upscaled to full resolution. Each control can be set to its neutral value to disable it.',
        fields: [
          range('feather', 'Feather', 'Gaussian blur sigma applied to the matte. 0 gives a hard cut; 0.5-2 softens jagged pixels; large values create a glow around the subject.', 0, 64, 0.1, { unit: 'px' }),
          range('shift', 'Edge shift', 'Positive values grow the matte outward (subject gains pixels), negative values pull it inward (removes background halo). Implemented by blurring and re-centring the threshold, so it is approximate to about a pixel.', -64, 64, 1, { unit: 'px' }),
          range('contrast', 'Contrast', 'Expands or compresses alpha around the 0.5 midpoint. Above 1 hardens semi-transparent pixels toward black or white; below 1 keeps more soft transparency.', 0.2, 3, 0.05),
          range('gamma', 'Gamma', 'Gamma applied to the matte. Above 1 lifts faint alpha (subject becomes more opaque), below 1 makes faint alpha more transparent.', 0.2, 3, 0.05, { expert: true }),
          range('blackPoint', 'Black point', 'Matte values at or below this level become fully transparent. Raises the cut threshold to remove faint background haze.', 0, 0.45, 0.01, { expert: true }),
          range('whitePoint', 'White point', 'Matte values at or above this level become fully opaque. Lower it to make the subject solid where the raw matte is only partial.', 0.55, 1, 0.01, { expert: true }),
          bool('invert', 'Invert matte', 'Swaps subject and background in the matte. Use when the model selected the background instead of the product.'),
          bool('preserveAlpha', 'Preserve existing alpha', 'Multiply the new matte by any alpha the image already had. Keep on so transparent pixels stay transparent.'),
          range('minIsland', 'Remove islands under', 'Deletes connected foreground components smaller than this many pixels (for example stray specks the model mistook for subject). 0 disables island removal.', 0, 20000, 50, { unit: 'px^2', expert: true }),
        ],
      },
      {
        title: 'Edge colour decontamination',
        description: 'Semi-transparent edge pixels still contain the old background colour. Decontamination solves F = (C - (1 - a) B) / a using an alpha-weighted estimate of the local background colour B, removing coloured fringes from hair and fur.',
        fields: [
          range('decontaminate', 'Decontamination strength', 'How strongly recovered foreground colours replace the original edge pixels. 0 is off; 0.3-0.6 removes most halos; 1 applies the estimate fully.', 0, 1, 0.05),
          range('decontaminateRadius', 'Background estimate radius', 'Gaussian sigma of the alpha-weighted blur used to estimate the background colour around edges. Larger values smooth the estimate across wider fringes.', 0.5, 32, 0.5, { unit: 'px', expert: true }),
        ],
      },
    ],
  },

  chromaKey: {
    id: 'chromaKey',
    title: STEP_TITLES.chromaKey,
    summary: STEP_SUMMARIES.chromaKey,
    detail:
      'A native, model-free green/blue-screen keyer that runs on the main thread in milliseconds. Two algorithms are available. Screen ratio measures how much the key colour dominates the pixel relative to the key colour itself; it is brightness-invariant, so shadows and uneven lighting on the screen key out along with the lit areas, and it is the default for green and blue screens. Chroma distance measures the CbCr chroma distance to the key colour and works for any flat background colour, including ones with no single dominant channel. The matte can be choked, feathered, despeckled and hole-filled, then the screen-channel spill is removed with a luminance-preserving despill that redistributes the removed energy into the other two channels. Output is straight RGBA with the keyed alpha written into the alpha channel.',
    ai: false,
    sections: [
      {
        title: 'Key colour',
        description: 'Pick the screen colour with the colour swatch or type its hex value. Classic chroma green is #00b140; classic blue is #0047bb.',
        fields: [
          color('keyColor', 'Key colour', 'The background colour to remove. The screen-ratio mode uses its dominant channel and ratio; chroma-distance compares CbCr chroma against it; auto despill uses its dominant channel as the spill channel.'),
          select('algorithm', 'Algorithm', 'Screen ratio is brightness-invariant and keys shadows on green/blue screens cleanly. Chroma distance compares CbCr chroma to the key colour and works for any key colour, including colours with no single dominant channel.', [
            { value: 'ratio', label: 'Screen ratio (green / blue screens)', hint: 'Keyness = how strongly the key channel dominates, normalised by the key colour itself.' },
            { value: 'chroma', label: 'Chroma distance (CbCr, any colour)', hint: 'Alpha ramps with the CbCr distance from the key colour.' },
          ]),
          range('tolerance', 'Tolerance', 'How much of the key colour likeness is treated as fully background. Higher removes more (including spill-tinted areas) and risks eroding foreground; lower keeps more foreground and can leave screen residue.', 0, 0.95, 0.01),
          range('softness', 'Softness', 'Width of the edge transition between transparent background and opaque foreground. Wider gives softer, more forgiving edges but can leave halos; narrower gives a harder cut.', 0.005, 0.95, 0.005),
        ],
      },
      {
        title: 'Spill removal',
        description: 'Luminance-preserving despill, the same redistribution used by CorridorKey: excess energy in the screen channel is moved equally into the other two channels so the overall brightness stays intact.',
        fields: [
          select('spillChannel', 'Spill channel', 'Which RGB channel carries the spill. Auto picks the dominant channel of the key colour, which is green for #00b140 and blue for #0047bb.', [
            { value: 'auto', label: 'Auto (dominant channel of key colour)' },
            { value: 'red', label: 'Red' },
            { value: 'green', label: 'Green' },
            { value: 'blue', label: 'Blue' },
          ]),
          range('despill', 'Despill strength', '0 keeps the original foreground colours; 1 applies the full redistribution; values in between blend linearly.', 0, 1, 0.05),
        ],
      },
      {
        title: 'Matte cleanup',
        description: 'Applied to the keyed alpha after the per-pixel key. All controls are neutral at their defaults.',
        fields: [
          range('choke', 'Choke', 'Positive values erode the matte (remove the mixed fringe around the subject); negative values grow it (recover fine hair tips that were keyed away). Implemented with a blur and threshold re-centring, so it is approximate to about a pixel.', -32, 32, 0.5, { unit: 'px' }),
          range('feather', 'Feather', 'Gaussian sigma applied to the finished alpha. 0 disables it; 0.5-1 px takes the stair-step off the edge.', 0, 32, 0.1, { unit: 'px' }),
          range('despeckle', 'Despeckle', 'Removes connected foreground islands smaller than this many pixels (for example tracking markers or noise specks). 0 disables it.', 0, 20000, 10, { unit: 'px2' }),
          range('fillHoles', 'Fill holes', 'Fills transparent holes inside the foreground smaller than this many pixels (for example a hole left inside a reflective detail). 0 disables it.', 0, 20000, 10, { unit: 'px2' }),
          bool('preserveAlpha', 'Preserve existing alpha', 'Multiply the keyed matte by an alpha channel the image already had. Disable to treat the whole image as opaque input.'),
        ],
      },
    ],
  },

  corridorKey: {
    id: 'corridorKey',
    title: STEP_TITLES.corridorKey,
    summary: STEP_SUMMARIES.corridorKey,
    detail:
      'CorridorKey v1 by Corridor Digital is a neural green-screen keyer. Given an RGB plate plus a coarse alpha hint, the network predicts, for every pixel, a linear alpha matte and the straight (un-premultiplied) sRGB foreground colour with the screen contribution unmixed, including semi-transparent pixels such as hair, motion blur and defocus. The model weights use the Corridor Key Licence 1.0 (CC BY-NC-SA 4.0 with additional terms: free to use including on commercial work, outputs are yours, but no resale or paid inference API and attribution to CorridorKey is required). Weights are not bundled; the ONNX exports are downloaded from Hugging Face into the local cache on first use. This step uses the green-screen checkpoint; it needs WebGPU in practice (the 512 FP16 bucket is the lightest).',
    ai: true,
    sections: [
      {
        title: 'Model & engine',
        description: 'Each bucket is a separate static-shape export. The working resolution is the bucket side; alpha and foreground are upsampled back to the source resolution afterwards.',
        fields: [
          select('model', 'Model bucket', 'ONNX export of the CorridorKey v1 green-screen checkpoint. Buckets 512 and 1024 are FP16; larger buckets keep more edge detail at the source resolution; INT8 buckets are smaller downloads with lower precision.', CORRIDOR_MODEL_OPTIONS.map((o) => ({ value: o.value, label: o.label, hint: o.hint }))),
          select('engine', 'Engine', 'Execution provider for the keyer. Auto uses WebGPU when available. The graph is FP16; WebGPU is the practical path and WebAssembly is a slow fallback for the smaller buckets.', ENGINE_OPTIONS),
        ],
      },
      {
        title: 'Hint',
        description: 'CorridorKey needs a rough black-and-white mask that generally isolates the subject; it does not need to be precise. An all-opaque hint makes the model keep everything.',
        fields: [
          select('hintMode', 'Hint source', 'Chroma derives the coarse hint with the native chroma keyer from the key colour below. Alpha channel uses the raster\'s existing alpha channel, for example from a Cut out subject step placed before CorridorKey; a fully opaque or fully transparent alpha falls back to the chroma hint and logs a warning.', [
            { value: 'chroma', label: 'Chroma key hint (self-contained)', hint: 'Built-in ratio keyer from the screen colour; robust and hands-off.' },
            { value: 'alpha', label: 'Current alpha channel', hint: 'Use a matte produced by an earlier step (for example Cut out subject).' },
          ]),
          color('keyColor', 'Screen colour', 'The green-screen colour of the plate. Used to derive the coarse chroma hint and to choose the despill channel automatically.', { showIf: (v) => v.hintMode === 'chroma' || v.spillChannel === 'auto' }),
          range('hintTolerance', 'Hint tolerance', 'Tolerance of the built-in coarse hint only. The neural keyer tolerates a wide range because it refines the matte; this does not affect the final key directly.', 0.05, 0.95, 0.01, { showIf: (v) => v.hintMode === 'chroma' }),
          range('hintSoftness', 'Hint softness', 'Edge softness of the built-in coarse hint only.', 0.005, 0.95, 0.005, { showIf: (v) => v.hintMode === 'chroma' }),
        ],
      },
      {
        title: 'Spill & cleanup',
        fields: [
          select('spillChannel', 'Spill channel', 'Channel the luminance-preserving despill operates on. Auto uses the dominant channel of the screen colour (green for #00b140).', [
            { value: 'auto', label: 'Auto (dominant channel of screen colour)' },
            { value: 'red', label: 'Red' },
            { value: 'green', label: 'Green' },
            { value: 'blue', label: 'Blue' },
          ]),
          range('despill', 'Despill strength', 'Strength of the luminance-preserving despill on the predicted straight foreground. 1 redistributes the full screen-channel excess; 0 keeps the raw network output.', 0, 1, 0.05),
          range('despeckle', 'Despeckle', 'Removes foreground islands smaller than this many pixels from the predicted alpha (for example tracking markers that slip through). 0 disables it.', 0, 20000, 10, { unit: 'px2' }),
          range('feather', 'Feather', 'Gaussian sigma applied to the predicted alpha at full resolution. 0 keeps the network matte untouched.', 0, 32, 0.1, { unit: 'px' }),
          bool('preserveAlpha', 'Preserve existing alpha', 'Multiply the predicted matte with an alpha channel the input raster already had. Off by default because the network predicts the complete alpha and a hint step may have written a coarse alpha.'),
        ],
      },
    ],
  },

  colorize: {
    id: 'colorize',
    title: STEP_TITLES.colorize,
    summary: STEP_SUMMARIES.colorize,
    detail:
      'Builds a grey image from the source Lab lightness (a = b = 0), runs DDColor Tiny at 512 x 512 to predict Lab a/b, resamples those chroma planes to full resolution and merges them back with the original lightness. Colours are plausible guesses, not historical truth.',
    ai: true,
    sections: [
      {
        title: 'Model & engine',
        fields: [
          select('model', 'Model', 'DDColor Tiny: ConvNeXt-T encoder with a multi-scale colour decoder, 123 MB mixed-precision ONNX export.', [
            { value: 'ddcolor-tiny', label: 'DDColor Tiny (123 MB)', hint: 'Fast, good general colourisation; paper-tiny weights.' },
          ]),
          select('engine', 'Engine', 'Execution provider for this step. Auto follows the global setting; the mixed FP16 graph runs on both CPU and GPU.', ENGINE_OPTIONS),
        ],
      },
      {
        title: 'Colour',
        description: 'Predicted a/b values are in CIE Lab units. These controls scale them before the final merge.',
        fields: [
          range('colorScale', 'Colour scale', 'Multiplier on predicted a/b chroma. The raw model output is 1.0; lower values give muted vintage colour, higher values push saturation.', 0, 2, 0.05),
          range('saturation', 'Saturation', 'Extra multiplier applied after the colour scale. 1 keeps the prediction, 0 turns the result neutral.', 0, 2, 0.05),
          range('blend', 'Blend', 'Mix between the original RGB (0) and the fully colorised RGB (1). Useful for faint tinting rather than full colorisation.', 0, 1, 0.05),
        ],
      },
      {
        title: 'Chroma control',
        description: 'Optional constraints that tame implausible colour in dark, bright or plain areas. All off at 0.',
        fields: [
          range('maxChroma', 'Max chroma', 'Caps chroma to this value at L* = 50, scaled down in dark and bright regions (0 disables the cap). 30-45 keeps predictions plausible for photos.', 0, 100, 1, { unit: 'Lab', expert: true }),
          range('faintThreshold', 'Faint chroma fade', 'Chroma below this value fades toward neutral with a smoothstep; effectively stops soft colour tints from appearing on plain walls and skies. 0 disables the fade.', 0, 40, 1, { unit: 'Lab', expert: true }),
        ],
      },
    ],
  },

  faceRestore: {
    id: 'faceRestore',
    title: STEP_TITLES.faceRestore,
    summary: STEP_SUMMARIES.faceRestore,
    detail:
      'Detects faces with SCRFD 2.5G (five keypoints), fits a least-squares similarity transform from those keypoints to the ArcFace 512 template, warps each face to 512 x 512, runs GFPGAN v1.4, then warps the restored face back into the source with a feathered border and blends it by strength. Works on portraits and group photos.',
    ai: true,
    sections: [
      {
        title: 'Model & engine',
        fields: [
          select('detector', 'Detector', 'SCRFD 2.5G with five facial keypoints (3.3 MB). Used to locate and align each face before restoration.', [
            { value: 'scrfd-2.5g', label: 'SCRFD 2.5G bnkps (3.3 MB)', hint: '640 x 640 input, strides 8/16/32, two anchors per centre.' },
          ]),
          select('model', 'Restorer', 'GFPGAN v1.4 (340 MB fp32). Expects a 512 x 512 aligned face in [-1, 1] and returns RGB in the same range.', [
            { value: 'gfpgan-v1.4', label: 'GFPGAN v1.4 (340 MB)', hint: 'Strong detail recovery on eyes, teeth, skin and glasses.' },
          ]),
          select('engine', 'Engine', 'Execution provider for both models. Auto uses WebAssembly by default for this step because the detector and restorer are small and CPU-friendly; choose WebGPU explicitly to try the GPU path.', ENGINE_OPTIONS),
        ],
      },
      {
        title: 'Detection',
        fields: [
          range('detThreshold', 'Score threshold', 'Minimum SCRFD confidence for a face box. Lower finds more faces but risks false positives; higher is stricter.', 0.1, 0.9, 0.05),
          range('nmsThreshold', 'NMS IoU threshold', 'Boxes overlapping more than this IoU with a higher-scoring box are suppressed. Lower removes duplicates more aggressively.', 0.1, 0.9, 0.05),
          num('maxFaces', 'Max faces', 'Restore at most this many faces per image, highest score first.', 1, 20, 1),
          num('minFacePx', 'Min face size', 'Ignore detections whose bounding box long edge is smaller than this in source pixels. Small faces gain little from GFPGAN but cost inference time.', 0, 1024, 4, { unit: 'px' }),
        ],
      },
      {
        title: 'Restoration',
        fields: [
          range('strength', 'Strength', 'Blend between the original face pixels (0) and the restored face (1). 0.6-0.85 keeps identity and texture without a plastic look.', 0, 1, 0.05),
          range('feather', 'Border feather', 'Width, in pixels at the 512 crop scale, of the soft border that feathers the restored square into the original. Bigger values blend more gradually and avoid visible seams.', 0, 160, 2, { unit: 'px' }),
        ],
      },
    ],
  },

  depthBlur: {
    id: 'depthBlur',
    title: STEP_TITLES.depthBlur,
    summary: STEP_SUMMARIES.depthBlur,
    detail:
      'Estimates a relative depth map with Depth Anything V2 Small, picks the depth under the focus point chosen on the canvas, then blends between 2-8 progressively blurred copies of the RGB image according to each pixel distance from that focus plane. Alpha is preserved.',
    ai: true,
    sections: [
      {
        title: 'Model & engine',
        fields: [
          select('model', 'Model', 'Depth Anything V2 Small (Swin-Tiny DPT head). Auto chooses FP16 on WebGPU with shader-f16 and INT8 on WebAssembly.', [
            { value: 'depth-anything-v2-small', label: 'Depth Anything V2 Small', hint: '518 px default input, relative inverse depth.' },
          ]),
          select('engine', 'Engine', 'Execution provider for this step. Auto follows the global setting.', ENGINE_OPTIONS),
          select('inputSize', 'Depth input size', 'Square side sent to the depth network (rounded down to a multiple of 14). Larger sees finer structures but is slower. 518 is the model native size.', [
            { value: 224, label: '224 px (fastest)' },
            { value: 280, label: '280 px' },
            { value: 336, label: '336 px' },
            { value: 392, label: '392 px' },
            { value: 448, label: '448 px' },
            { value: 518, label: '518 px (default)' },
            { value: 588, label: '588 px' },
            { value: 644, label: '644 px' },
            { value: 700, label: '700 px (slowest)' },
          ]),
          bool('keepDepthMap', 'Keep depth map for preview', 'Store the normalised depth map with the result so the Depth view mode can show it. Disable to save memory.'),
        ],
      },
      {
        title: 'Focus',
        description: 'Use the Focus picker tool on the canvas to click the point that must stay sharp. Coordinates are stored as fractions of image width and height, so they survive later steps.',
        fields: [
          range('focusX', 'Focus X', 'Horizontal focus point, 0 (left edge) to 1 (right edge).', 0, 1, 0.005),
          range('focusY', 'Focus Y', 'Vertical focus point, 0 (top) to 1 (bottom).', 0, 1, 0.005),
          range('focusRange', 'Focus range', 'Depth distance from the focus plane at which blur reaches full strength. Larger values keep more of the scene sharp.', 0.01, 0.6, 0.01, { unit: 'depth' }),
          range('falloff', 'Falloff curve', 'Exponent applied to the blur ramp. 1 is linear; higher values keep more mid-distance detail sharp before blur ramps in.', 0.3, 4, 0.1),
          range('maxBlur', 'Maximum blur', 'Blur radius at full defocus, in pixels per 1000 px of image long edge. A 4000 px image multiplies this by 4.', 0, 60, 0.5, { unit: 'px/1000px' }),
        ],
      },
      {
        title: 'Quality',
        fields: [
          range('layers', 'Blur layers', 'Number of discrete blur strengths blended per pixel. More layers give smoother bokeh ramps but cost proportionally more CPU time (each layer is blurred for three channels).', 2, 8, 1, { expert: true }),
        ],
      },
    ],
  },

  upscale: {
    id: 'upscale',
    title: STEP_TITLES.upscale,
    summary: STEP_SUMMARIES.upscale,
    detail:
      'Runs a Real-ESRGAN model on padded tiles. Each tile is fed with extra context, only the tile core is written back, and the model 4x grid is resampled to the exact output size. Scale 2 and 4 use one pass; 8 uses two passes (4x, then 4x from a reduced intermediate). Alpha is upsampled separately, and transparent colours are bled into transparent pixels first so edges never pick up background colours.',
    ai: true,
    sections: [
      {
        title: 'Model & engine',
        fields: [
          select('model', 'Model family', 'Real-ESRGAN family. Auto precision picks the FP16 build on WebGPU with shader-f16 and the FP32 build on WebAssembly.', UPSCALE_FAMILIES.map((f) => ({ value: f.value, label: f.label, hint: f.hint }))),
          select('engine', 'Engine', 'Execution provider for this step. Auto follows the global setting.', ENGINE_OPTIONS),
          select('scale', 'Scale', 'Output scale factor. 2 and 4 run the 4x model once and resample its output if needed. 8 runs two passes (first to a reduced intermediate, then to the final size).', [
            { value: 2, label: '2x', hint: 'One pass, half of the 4x grid.' },
            { value: 4, label: '4x (native)', hint: 'One pass straight from the 4x grid.' },
            { value: 8, label: '8x (two passes)', hint: 'Two 4x passes, four times the pixels of 2x.' },
          ]),
          range('textureMix', 'Texture mix', 'Blends a plain Lanczos resize of the source back over the model output. A little mix (0.05-0.2) restores natural grain and reduces the waxy look of Real-ESRGAN; 0 uses the model alone.', 0, 0.6, 0.01),
        ],
      },
      {
        title: 'Tiling',
        description: 'Tiling keeps memory bounded and lets the same model handle any input size. Padding supplies the context the convolutions need beyond each tile edge.',
        fields: [
          select('tileSize', 'Tile size', 'Source pixels per tile edge. Auto uses 128 px on WebGPU and 64 px on WebAssembly. Smaller tiles use less memory; larger tiles are faster per pixel because less context is recomputed.', [
            { value: 0, label: 'Auto (128 GPU / 64 CPU)' },
            { value: 64, label: '64 px' },
            { value: 96, label: '96 px' },
            { value: 128, label: '128 px' },
            { value: 192, label: '192 px' },
            { value: 256, label: '256 px' },
          ]),
          range('tilePad', 'Tile context', 'Extra source pixels fed to the model around each tile. The core is written back, the padding is thrown away. Must exceed the model receptive field; 12-24 px is safe for the compact models.', 0, 64, 1, { unit: 'px' }),
          select('alphaUpsample', 'Alpha upsampling', 'Bilinear alpha upsampling keeps smooth transparent edges. Nearest neighbour keeps hard pixel-art edges and skips interpolation.', [
            { value: 'bilinear', label: 'Smooth (bilinear)' },
            { value: 'nearest', label: 'Hard (nearest neighbour)' },
          ]),
          bool('colorBleed', 'Colour bleed', 'Before RGB inference, transparent pixels are filled with nearby opaque colours so the model never sees (or amplifies) stale background pixels behind a cutout. Strongly recommended with transparency.'),
          range('colorBleedPasses', 'Colour bleed passes', 'How many 1-pixel dilation passes fill transparent pixels from their neighbours. Higher spreads colour further into deep transparency.', 1, 16, 1, { expert: true }),
        ],
      },
      {
        title: 'Output limits',
        description: 'Hard limits that keep a browser tab from running out of memory. The plan is computed before any inference starts.',
        fields: [
          select('maxOutputEdge', 'Max long edge', 'Maximum width or height of the upscaled result. 0 removes the edge cap.', [
            { value: 0, label: 'No edge cap' },
            { value: 2048, label: '2048 px' },
            { value: 3072, label: '3072 px' },
            { value: 4096, label: '4096 px (4K)' },
            { value: 6144, label: '6144 px' },
            { value: 8192, label: '8192 px (default)' },
            { value: 12288, label: '12288 px' },
            { value: 16384, label: '16384 px' },
          ]),
          num('maxOutputMegapixels', 'Max output megapixels', 'Maximum output pixel count in millions. 0 removes the cap. The default 36 MP keeps the final RGBA buffer around 144 MB.', 0, 300, 1, { unit: 'MP' }),
          select('oversizePolicy', 'When over the cap', 'Downscale quietly lowers the effective scale to fit the caps (the log reports the real factor). Error stops the step so you can raise the caps yourself.', [
            { value: 'downscale', label: 'Downscale to fit', hint: 'Uses the largest scale allowed by the caps.' },
            { value: 'error', label: 'Raise an error', hint: 'Stops the pipeline with an explanatory message.' },
          ]),
        ],
      },
    ],
  },

  composite: {
    id: 'composite',
    title: STEP_TITLES.composite,
    summary: STEP_SUMMARIES.composite,
    detail:
      'Composes the current image over an optional background and adds an optional sticker outline and drop shadow. Layers are built back to front: background, shadow, outline, image. Padding can grow the canvas so shadow and outline are never clipped.',
    ai: false,
    sections: [
      {
        title: 'Background',
        fields: [
          select('background', 'Background mode', 'Transparent keeps the current alpha. Colour fills with one solid colour. Gradient blends two colours along an angle. Blur blurs the current RGB (which still contains the original scene behind a cutout) and makes it opaque, like a portrait-mode backdrop.', [
            { value: 'transparent', label: 'Transparent', hint: 'Keeps the alpha channel.' },
            { value: 'color', label: 'Solid colour', hint: 'One opaque colour everywhere.' },
            { value: 'gradient', label: 'Linear gradient', hint: 'Two colours along an angle.' },
            { value: 'blur', label: 'Blurred original', hint: 'Blur the image behind the subject.' },
          ]),
          color('color', 'Colour', 'Opaque background colour for solid mode.', { showIf: (v) => v.background === 'color' }),
          color('gradientFrom', 'Gradient from', 'Start colour of the linear gradient.', { showIf: (v) => v.background === 'gradient' }),
          color('gradientTo', 'Gradient to', 'End colour of the linear gradient.', { showIf: (v) => v.background === 'gradient' }),
          range('gradientAngle', 'Gradient angle', 'Direction of the gradient in degrees. 0 runs left to right, 90 top to bottom, 180 right to left.', 0, 360, 1, { unit: 'deg', showIf: (v) => v.background === 'gradient' }),
          range('bgBlur', 'Background blur', 'Gaussian sigma for the blurred backdrop. 0 chooses an automatic value of about 2% of the long edge.', 0, 200, 1, { unit: 'px', showIf: (v) => v.background === 'blur' }),
        ],
      },
      {
        title: 'Drop shadow',
        description: 'The shadow is the alpha silhouette, offset, blurred and drawn with the chosen colour and opacity before the image.',
        fields: [
          bool('shadowEnabled', 'Enable drop shadow', 'Draw a soft drop shadow behind the image using the alpha channel as the silhouette.'),
          color('shadowColor', 'Shadow colour', 'RGB colour of the shadow.', { showIf: (v) => Boolean(v.shadowEnabled) }),
          range('shadowOpacity', 'Shadow opacity', 'Final opacity of the blurred shadow silhouette.', 0, 1, 0.05, { showIf: (v) => Boolean(v.shadowEnabled) }),
          range('shadowBlur', 'Shadow blur', 'Gaussian sigma of the shadow. Larger values spread and soften it; the auto padding grows with it.', 0, 128, 1, { unit: 'px', showIf: (v) => Boolean(v.shadowEnabled) }),
          range('shadowOffsetX', 'Shadow offset X', 'Horizontal shift of the shadow in pixels. Positive moves right.', -200, 200, 1, { unit: 'px', showIf: (v) => Boolean(v.shadowEnabled) }),
          range('shadowOffsetY', 'Shadow offset Y', 'Vertical shift of the shadow in pixels. Positive moves down.', -200, 200, 1, { unit: 'px', showIf: (v) => Boolean(v.shadowEnabled) }),
        ],
      },
      {
        title: 'Sticker outline',
        description: 'An outline is the alpha silhouette blurred and level-shifted outward, filled with a solid colour. Draw it under the image for a die-cut sticker look.',
        fields: [
          bool('outlineEnabled', 'Enable outline', 'Draw a solid outline around the alpha silhouette.'),
          range('outlineWidth', 'Outline width', 'Expansion of the outline in pixels beyond the image edge. Implemented with a blur and threshold, so the contour is smooth and slightly rounded.', 0.5, 48, 0.5, { unit: 'px', showIf: (v) => Boolean(v.outlineEnabled) }),
          color('outlineColor', 'Outline colour', 'Fill colour of the outline.', { showIf: (v) => Boolean(v.outlineEnabled) }),
        ],
      },
      {
        title: 'Canvas',
        fields: [
          bool('autoPad', 'Auto padding', 'Grow the canvas so shadow, outline and extra padding fit without clipping. When off, the canvas stays the input size and anything outside is cut.'),
          range('padExtra', 'Extra padding', 'Additional padding added on every side when auto padding is on.', 0, 400, 1, { unit: 'px', showIf: (v) => Boolean(v.autoPad) }),
          bool('trimTransparent', 'Trim transparent border', 'Crop the image to the bounding box of its non-transparent pixels before composing. Great for removing excess empty space around a cutout.'),
          range('trimMargin', 'Trim margin', 'Pixels kept around the foreground bounds when trimming.', 0, 200, 1, { unit: 'px', showIf: (v) => Boolean(v.trimTransparent) }),
        ],
      },
    ],
  },

  enhance: {
    id: 'enhance',
    title: STEP_TITLES.enhance,
    summary: STEP_SUMMARIES.enhance,
    detail:
      'Classic finishing operations applied to RGB only; the alpha channel is untouched and fully transparent pixels are ignored by the auto modes. Defaults are all neutral.',
    ai: false,
    sections: [
      {
        title: 'Tone',
        fields: [
          bool('autoWhiteBalance', 'Auto white balance', 'Grey-world white balance: scales R, G and B so their averages match. Removes strong colour casts from indoor lighting.'),
          bool('autoContrast', 'Auto contrast', 'Stretches the luminance histogram between its 0.5% and 99.5% percentiles. No-op when the image already spans the range.'),
          range('brightness', 'Brightness', 'Additive brightness shift. 0 keeps the image, positive values lighten, negative darken.', -100, 100, 1),
          range('contrast', 'Contrast', 'Contrast multiplier around mid-grey. 0 keeps the image, positive increases contrast, -100 removes it completely.', -100, 100, 1),
          range('gamma', 'Gamma', 'Tone curve exponent applied after brightness and contrast. Above 1 brightens midtones, below 1 deepens them.', 0.2, 3, 0.05),
          range('temperature', 'Temperature', 'Warm/cool shift. Positive values add red and remove blue; negative values add blue and remove red.', -100, 100, 1),
        ],
      },
      {
        title: 'Colour',
        fields: [range('saturation', 'Saturation', 'Saturation multiplier around luminance. 0 keeps the image, +100 doubles it, -100 produces greyscale.', -100, 100, 1)],
      },
      {
        title: 'Detail',
        fields: [
          range('sharpen', 'Sharpen amount', 'Unsharp mask amount: out = pixel + amount * (pixel - blurred). 0 disables sharpening.', 0, 100, 1),
          range('sharpenRadius', 'Sharpen radius', 'Gaussian sigma of the unsharp mask. Small radii crisp edges; larger radii create local contrast and halos.', 0.5, 10, 0.1, { unit: 'px', showIf: (v) => Number(v.sharpen) > 0 }),
        ],
      },
      {
        title: 'Lens',
        fields: [range('vignette', 'Vignette', 'Darkens the corners with a smooth radial falloff. 0 disables it.', 0, 100, 1)],
      },
    ],
  },

  geometry: {
    id: 'geometry',
    title: STEP_TITLES.geometry,
    summary: STEP_SUMMARIES.geometry,
    detail:
      'Applies transforms in a fixed order: 90-degree clockwise rotation, horizontal/vertical flip, arbitrary rotation around the centre (canvas grows, empty corners become transparent), then crop. Transparent areas created by rotation are preserved.',
    ai: false,
    sections: [
      {
        title: 'Rotate & flip',
        fields: [
          select('rotate', 'Quarter turns', 'Clockwise rotation in 90-degree steps, applied first. Lossless pixel permutation.', [
            { value: 0, label: '0 degrees' },
            { value: 90, label: '90 degrees clockwise' },
            { value: 180, label: '180 degrees' },
            { value: 270, label: '270 degrees clockwise' },
          ]),
          range('angle', 'Fine angle', 'Extra rotation in degrees around the image centre (-45 to 45). Bilinear sampling; the canvas expands to fit and corners become transparent.', -45, 45, 0.5, { unit: 'deg' }),
          bool('flipH', 'Flip horizontally', 'Mirror left to right, after rotation.'),
          bool('flipV', 'Flip vertically', 'Mirror top to bottom, after rotation.'),
        ],
      },
      {
        title: 'Crop',
        description: 'Enable crop to use either an explicit pixel rectangle (cropW and cropH both greater than 0), or an aspect preset with an anchor. Coordinates refer to the rotated image, before the crop itself.',
        fields: [
          bool('cropEnabled', 'Enable crop', 'Turn cropping on for this step.'),
          select('cropAspect', 'Aspect preset', 'Aspect ratio used when no explicit crop size is given. Free keeps the full image.', [
            { value: 'free', label: 'Free (full image)' },
            { value: '1:1', label: '1:1 square' },
            { value: '4:3', label: '4:3 landscape' },
            { value: '3:4', label: '3:4 portrait' },
            { value: '16:9', label: '16:9 wide' },
            { value: '9:16', label: '9:16 vertical' },
            { value: '4:5', label: '4:5 portrait' },
            { value: '5:4', label: '5:4 landscape' },
            { value: '3:2', label: '3:2 photo' },
            { value: '2:3', label: '2:3 portrait' },
          ], { showIf: (v) => Boolean(v.cropEnabled) }),
          select('cropAnchor', 'Aspect anchor', 'Where the aspect-ratio rectangle sits inside the image.', [
            { value: 'center', label: 'Center' },
            { value: 'top-left', label: 'Top left' },
            { value: 'top', label: 'Top' },
            { value: 'top-right', label: 'Top right' },
            { value: 'left', label: 'Left' },
            { value: 'right', label: 'Right' },
            { value: 'bottom-left', label: 'Bottom left' },
            { value: 'bottom', label: 'Bottom' },
            { value: 'bottom-right', label: 'Bottom right' },
          ], { showIf: (v) => Boolean(v.cropEnabled) && v.cropAspect !== 'free' }),
          num('cropX', 'Crop X', 'Left edge of an explicit crop, in pixels from the left of the rotated image. Ignored unless crop width and height are both positive.', 0, 100000, 1, { unit: 'px', showIf: (v) => Boolean(v.cropEnabled), expert: true }),
          num('cropY', 'Crop Y', 'Top edge of an explicit crop, in pixels from the top of the rotated image. Ignored unless crop width and height are both positive.', 0, 100000, 1, { unit: 'px', showIf: (v) => Boolean(v.cropEnabled), expert: true }),
          num('cropW', 'Crop width', 'Explicit crop width in pixels. Set both width and height above 0 to override the aspect preset.', 0, 100000, 1, { unit: 'px', showIf: (v) => Boolean(v.cropEnabled), expert: true }),
          num('cropH', 'Crop height', 'Explicit crop height in pixels. Set both width and height above 0 to override the aspect preset.', 0, 100000, 1, { unit: 'px', showIf: (v) => Boolean(v.cropEnabled), expert: true }),
        ],
      },
    ],
  },

  resize: {
    id: 'resize',
    title: STEP_TITLES.resize,
    summary: STEP_SUMMARIES.resize,
    detail:
      'Resamples the raster with a separable Lanczos-3 filter (high), bilinear (medium) or nearest neighbour (low), always in premultiplied alpha. Modes: exact dimensions with contain/cover/stretch fitting, percentage, long-edge target and megapixel target. Disable Allow upscale to make this a shrink-only step.',
    ai: false,
    sections: [
      {
        title: 'Mode',
        fields: [
          select('mode', 'Resize mode', 'Off leaves the dimensions unchanged. Each other mode computes a scale factor from its own target fields.', [
            { value: 'off', label: 'Off' },
            { value: 'dimensions', label: 'Target dimensions' },
            { value: 'percentage', label: 'Percentage' },
            { value: 'longEdge', label: 'Long edge' },
            { value: 'megapixels', label: 'Megapixels' },
          ]),
          bool('allowUpscale', 'Allow upscaling', 'When off, any scale factor above 1 is clamped to 1 so the image is never enlarged (non-AI interpolation only; use the Upscale step for AI enlargement).'),
          select('smoothing', 'Resampling quality', 'High uses Lanczos-3 (sharpest, slight ringing on hard edges). Medium uses bilinear (softer, faster). Low uses nearest neighbour (pixel art, blocky).', [
            { value: 'high', label: 'High - Lanczos-3' },
            { value: 'medium', label: 'Medium - bilinear' },
            { value: 'low', label: 'Low - nearest neighbour' },
          ]),
        ],
      },
      {
        title: 'Target dimensions',
        description: 'Set one side to 0 to derive it from the other side. Fit decides how a width x height box is filled.',
        fields: [
          num('width', 'Width', 'Target width in pixels. 0 derives it from the height.', 0, 20000, 1, { unit: 'px', showIf: (v) => v.mode === 'dimensions' }),
          num('height', 'Height', 'Target height in pixels. 0 derives it from the width.', 0, 20000, 1, { unit: 'px', showIf: (v) => v.mode === 'dimensions' }),
          select('fit', 'Fit', 'Contain scales the image to sit inside the box (result may be smaller on one side). Cover scales to fill the box then centre-crops the overflow. Stretch forces the exact box, distorting the aspect ratio.', [
            { value: 'contain', label: 'Contain (keep aspect)' },
            { value: 'cover', label: 'Cover (fill and crop)' },
            { value: 'stretch', label: 'Stretch (force exact)' },
          ], { showIf: (v) => v.mode === 'dimensions' }),
        ],
      },
      {
        title: 'Percentage',
        fields: [range('percentage', 'Percentage', 'Scale factor as a percentage of the current dimensions. 50 halves both sides; 200 doubles them.', 1, 800, 1, { unit: '%', showIf: (v) => v.mode === 'percentage' })],
      },
      {
        title: 'Long edge',
        fields: [num('longEdge', 'Long edge', 'Target length of the longer side in pixels; the other side follows to keep the aspect ratio.', 16, 20000, 1, { unit: 'px', showIf: (v) => v.mode === 'longEdge' })],
      },
      {
        title: 'Megapixels',
        fields: [range('megapixels', 'Megapixels', 'Target total pixel count in millions, keeping the aspect ratio. Handy for marketplace and upload limits.', 0.05, 200, 0.05, { unit: 'MP', showIf: (v) => v.mode === 'megapixels' })],
      },
    ],
  },

  export: {
    id: 'export',
    title: STEP_TITLES.export,
    summary: STEP_SUMMARIES.export,
    detail:
      'Final encoding. PNG, JPEG and WebP use the browser canvas encoders; AVIF uses an embedded libavif WebAssembly encoder. Output buffers are freshly encoded, so EXIF, GPS and other source metadata are never carried over. Quality applies to lossy formats and is binary-searched when a target KB is set.',
    ai: false,
    sections: [
      {
        title: 'Format',
        fields: [
          select('format', 'Format', 'PNG: lossless, alpha. JPEG: lossy, no alpha (always flattened). WebP: lossy with alpha. AVIF: modern lossy with alpha via WebAssembly encoder.', [
            { value: 'png', label: 'PNG - lossless, alpha' },
            { value: 'jpeg', label: 'JPEG - lossy, no alpha' },
            { value: 'webp', label: 'WebP - lossy, alpha' },
            { value: 'avif', label: 'AVIF - lossy, alpha (WASM encoder)' },
          ]),
          range('quality', 'Quality', 'Lossy quality 1-100. Ignored for PNG. 90-95 is visually clean, 75-85 is good for web delivery.', 1, 100, 1, { showIf: isFormatLossy }),
          num('targetSizeKB', 'Target size', 'If above 0, the encoder binary-searches the highest quality (at or below the Quality value) that fits under this many kilobytes. For PNG it is informational only because PNG is lossless. 0 disables the target.', 0, 50000, 10, { unit: 'KB' }),
          select('maxDimension', 'Max dimension', 'Downscale the export so the longer side does not exceed this value. Applied after all pipeline steps, immediately before encoding. 0 disables it.', [
            { value: 0, label: 'No limit' },
            { value: 512, label: '512 px' },
            { value: 768, label: '768 px' },
            { value: 1024, label: '1024 px' },
            { value: 1280, label: '1280 px' },
            { value: 1600, label: '1600 px' },
            { value: 1920, label: '1920 px' },
            { value: 2048, label: '2048 px' },
            { value: 2560, label: '2560 px' },
            { value: 3072, label: '3072 px' },
            { value: 4096, label: '4096 px' },
            { value: 8192, label: '8192 px' },
          ]),
        ],
      },
      {
        title: 'Transparency',
        fields: [
          select('flatten', 'Flatten alpha', 'Auto keeps transparency in formats that support it. Never also keeps it. Always flattens over the colour below. JPEG has no alpha channel, so it is always flattened regardless of this setting.', [
            { value: 'auto', label: 'Auto (keep alpha where supported)' },
            { value: 'never', label: 'Never flatten' },
            { value: 'always', label: 'Always flatten over colour' },
          ], { showIf: formatNotJpeg }),
          color('flattenColor', 'Flatten colour', 'Background colour used when transparent pixels are flattened.', { showIf: (v) => v.format !== 'png' }),
        ],
      },
      {
        title: 'File naming',
        fields: [
          text('filenameSuffix', 'Filename suffix', 'Text appended to the source filename stem before the extension, e.g. photo-cutscale.png. Leave empty to keep the original name.', { placeholder: '-cutscale' }),
        ],
      },
    ],
  },
};

export const RUNTIME_FIELDS: FieldSection[] = [
  {
    title: 'Inference engine',
    description: 'Global defaults. Each AI step can override the provider with its own Engine select.',
    fields: [
      select('provider', 'Default provider', 'Auto uses WebGPU when the browser exposes a usable adapter, otherwise WebAssembly. WebGPU runs supported models on the GPU; WebAssembly always works but is slower.', [
        { value: 'auto', label: 'Auto (WebGPU when available)' },
        { value: 'webgpu', label: 'WebGPU' },
        { value: 'wasm', label: 'WebAssembly' },
      ]),
      range('wasmThreads', 'WASM threads', 'Worker threads for WebAssembly inference. 0 = auto (cores minus one, capped at 4). Threads require cross-origin isolation; without it this stays at 1.', 0, 16, 1),
      num('maxSourceMegapixels', 'Max source megapixels', 'Refuse to decode images larger than this many megapixels. 0 removes the limit. Protects a tab from running out of memory on giant camera files.', 0, 500, 1, { unit: 'MP' }),
    ],
  },
  {
    title: 'Workflow',
    fields: [
      bool('expertMode', 'Expert mode', 'Reveal advanced fields marked as expert across every step (black/white points, gamma, island removal, decontamination radius, layer counts, bleed passes, explicit crop coordinates and more).'),
      bool('autoRun', 'Auto-run', 'Re-run the whole pipeline automatically shortly after any option or image change. Leave off for AI pipelines so model inference only starts when you press Run.'),
      bool('debugLogs', 'Debug logging', 'Enable verbose ONNX Runtime and worker logs in the log drawer.'),
    ],
  },
];

export function fieldVisible(f: FieldDef, values: Record<string, unknown>): boolean {
  return !f.showIf || f.showIf(values);
}

