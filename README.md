# Cutscale

A private, in-browser image studio. Cut subjects out to transparent PNG, key green and blue
screens (native keyer or the CorridorKey neural keyer), upscale with Real-ESRGAN tiles,
convert JPEG/PNG/WebP/AVIF, compress to a target size, erase objects, restore faces,
colorize old photos, blur by depth and batch-process a whole folder into a zip. Every
pixel operation runs on your own device; the host is only a static file server.

![Cutscale Studio](docs/screenshot-studio.png)

## Contents

- [What it does](#what-it-does)
- [Quick start](#quick-start)
- [Deploying](#deploying-static-hosting)
- [How it works](#how-it-works)
- [Pipeline reference](#pipeline-reference)
- [Presets](#presets)
- [Models and licences](#models-and-licences)
- [Privacy model](#privacy-model)
- [Limits and caveats](#limits-and-caveats)
- [Development](#development)
- [Testing](#testing)
- [Project layout](#project-layout)

## What it does

Cutscale is a pipeline studio. Each of the thirteen steps can be toggled, reordered and
tuned; the export step always runs last. The built-in presets cover common jobs, and any
pipeline can be saved as a local preset or exported as JSON.

| Step | What it does | Engine / model | Typical output |
| --- | --- | --- | --- |
| Cut out subject | Writes a real alpha channel with an edge-refined matte | BiRefNet-Lite (WebGPU), ORMBG (WebGPU/WASM), IS-Net | Transparent PNG or RGBA raster |
| Chroma key (native) | Model-free green/blue-screen keyer: screen-ratio or CbCr-distance key, luminance-preserving despill, choke, feather, despeckle, hole fill | Screen maths on the main thread | Transparent RGBA, in milliseconds |
| CorridorKey green screen | Neural keyer that predicts straight foreground colour and linear alpha from the RGB plate plus a coarse hint | CorridorKey v1 ONNX (FP16/INT8 buckets) | Transparent RGB with despilled foreground |
| Upscale | Tiled 2x / 4x / 8x super-resolution with alpha-aware handling | Real-ESRGAN General, General WDN, Anime 6B, x4plus | Larger raster |
| Erase objects | Generative inpainting over a painted mask | MI-GAN pipeline | Cleaned raster |
| Depth blur | Relative depth estimation plus layered depth-of-field blur | Depth Anything V2 Small | Portrait-mode blur |
| Restore faces | Face detection, 5-point alignment, restoration, feathered paste-back | SCRFD 2.5G + GFPGAN v1.4 | Restored faces |
| Colorize | Predicts Lab a/b chroma at 512 px and merges it with full-resolution lightness | DDColor Tiny | Colorised image |
| Background & shadow | Transparent / solid / gradient / blurred background, sticker outline, drop shadow, auto padding, trimming | Canvas math | Composited image |
| Enhance | White balance, auto contrast, brightness, contrast, gamma, temperature, saturation, unsharp mask, vignette | Canvas math | Tone-corrected image |
| Crop, rotate & flip | Quarter turns, fine rotation with canvas expansion, flips, explicit or aspect-preset crop | Canvas math | Reframed image |
| Resize | Dimensions (contain / cover / stretch), percentage, long edge, megapixels; Lanczos-3 resampling | Canvas math | Resized image |
| Export | PNG, JPEG, WebP, AVIF; quality; target-size search; flattening; max dimension; filename suffix | Canvas encoders + libavif WASM | Encoded file |

Around the pipeline:

- Studio, Batch and Engine & models views. Batch runs the same pipeline over a queue of
  files (folder drops keep their relative paths) and packages everything into a zip with
  an optional manifest.
- Expert mode reveals advanced tuning knobs everywhere (black/white points, gamma, island
  removal, decontamination radius, blur layers, colour-bleed passes, explicit crop
  coordinates, output caps and more).
- Every option has an inline description, a reset link when changed, and is persisted in
  `localStorage`.
- Interactive tools: a mask brush (paint / subtract, adjustable diameter) for the eraser
  and a focus picker for depth blur.
- View modes: Original, Result, draggable Split compare, Alpha, Mask overlay and Depth map.
- Model manager: download, verify, cache and remove weights; inspect browser capabilities.
- JSON import / export for pipelines and presets.
- Installable PWA with a service worker that caches the app shell for offline use.

## Quick start

Requirements: Node.js 20 or newer (developed on Node 24) and a modern browser. Chrome,
Edge and other Chromium browsers get WebGPU; Firefox and Safari use the WebAssembly path.

```sh
npm install
npm run models     # fetch the 17 core weights (~999 MiB) into public/models, SHA-256 verified
npm run dev        # http://localhost:5173
```

`npm run models` is optional in the sense that the app will fall back to downloading each
weight from its upstream URL the first time it is needed, but a local copy makes the first
run instant and works offline. `npm run models:all` also fetches the optional variants
(FP32 BiRefNet-Lite, FP32 Real-ESRGAN x4plus, INT8 ORMBG, q4f16 depth, CorridorKey 1024 /
1536 / 2048 FP16 and 512 / 768 / 1024 INT8; all 28 files total about 2.2 GiB).
`npm run models:check` verifies what is on disk without downloading.

Open the Studio view, drop an image (or click the drop zone, or paste with Ctrl+V) and the
default pipeline cuts it out and offers a transparent PNG. Press Ctrl+Enter to re-run at
any time; Escape cancels a run.

## Deploying (static hosting)

`npm run build` runs the asset preparation, type-checks, and writes `dist/`. Everything in
`dist/` is static files; there is no backend, database or API key.

- **Headers.** Multi-threaded WebAssembly needs `SharedArrayBuffer`, which requires
  cross-origin isolation. `public/_headers` contains the needed `Cross-Origin-Opener-Policy:
  same-origin` and `Cross-Origin-Embedder-Policy: require-corp` rules for Cloudflare Pages
  and Netlify-style hosts. Netlify's `_headers` syntax is identical for these keys. GitHub
  Pages cannot set response headers, so WASM falls back to single-threaded mode there.
- **Weight files.** `npm run build` copies whatever is in `public/models` into `dist/models`.
  If a file is absent, the app requests it from `/models/<file>` first and then falls back to
  the upstream Hugging Face URL (CORS enabled, `Access-Control-Allow-Origin: *`), verifies
  the SHA-256 and stores it locally. This matters on Cloudflare Pages, which rejects static
  assets above 25 MiB: the app shell deploys fine, and the larger weights are fetched from
  Hugging Face at runtime unless you front `/models/*` with a host that allows large files
  (for example an R2 bucket or a small nginx server). Small weights below 25 MiB can be
  bundled as usual.
- **Caching.** Hashed assets are immutable; `/models/*` is served with a 30-day cache.
  Runtime-cached weights live in the Origin Private File System (OPFS) under
  `cutscale-models`, with the Cache API as a fallback for browsers without OPFS.
- **Service worker.** Production builds register `/sw.js`, which caches the shell, hashed
  assets, `/ort/` and `/models/` so the app keeps working offline.

## How it works

Cutscale is a client-only application. There is no request that carries pixels anywhere.

- **Main thread** (`src/state`, `src/components`): UI, reactive store, mask painting, zoom
  and pan, and the orchestration in `src/lib/pipeline.ts`. Pure steps (chroma key,
  composite, enhance, geometry, resize) run on typed arrays in `src/lib`.
- **Seven Web Workers** (`src/workers`): one per AI task (`cutout`, `corridor`, `upscale`,
  `erase`, `depth`, `colorize`, `face`). Each owns its ONNX Runtime Web sessions and is
  created lazily on first use. Calls on a worker are serialised; cancelling a run terminates
  the workers and respawns them on the next run.
- **ONNX Runtime Web 1.31.1** provides both the WebGPU execution provider and the
  WebAssembly provider (SIMD plus threads when cross-origin isolated). `onnxruntime-web/webgpu`
  is imported in every worker; `scripts/prepare-assets.mjs` copies its runtime `.wasm` and
  `.mjs` loaders to `public/ort/` so `ort.env.wasm.wasmPaths` can point at them.
- **Engine choice.** Each AI step has an Engine select (`auto | webgpu | wasm`) and the
  Engine & models view has a global default. `auto` resolves to WebGPU when an adapter is
  available, otherwise WebAssembly. The model registry maps a family plus the resolved
  provider to a concrete weight file:
  - Cutout: WebGPU + shader-f16 -> BiRefNet-Lite FP16 (the graph rebuilt by
    `wonfy/BiRefNet_lite-ONNX-webgpu` so no shader needs more than 7 storage buffers);
    WebGPU without shader-f16 -> BiRefNet-Lite FP32; WebAssembly -> ORMBG FP16.
  - Upscale: FP16 variants on WebGPU with shader-f16, FP32 variants otherwise, for all
    four Real-ESRGAN families.
  - Depth: FP16 on WebGPU with shader-f16, INT8 otherwise. The optional q4f16 file can be
    selected by power users through the model manager after downloading it.
  - CorridorKey: the requested bucket (`fp16-512` and so on) on the selected provider; all
    buckets accept WebGPU and WebAssembly, FP16 is the practical WebGPU path and INT8
    buckets give a lighter CPU fallback.
  - Erase, colorize and face restoration default to WebAssembly because their graphs are
    small and run well on CPU; they accept `webgpu` explicitly and fall back if a session
    cannot be created.
- **Runtime fallback.** The cutout worker catches inference failures (for example a WebGPU
  shader that needs more storage buffers than the adapter exposes) and retries with ORMBG
  and then IS-Net INT8 on WebAssembly, logging each attempt. Session creation failures
  also fall through the model's provider list.
- **Tiled upscaling** (`src/lib/upscaleCore.ts`). Every tile is a fixed `tile + 2*pad`
  square (replicated edges) so WebGPU compiles one set of shaders. Only the tile core is
  written back; the model's 4x grid is bilinearly resampled to the exact target scale
  (2x, 4x, 8x or a capped in-between factor). Scale above 4 uses two passes (4x, a reduced
  intermediate, then 4x again). Alpha is upsampled separately and a configurable mix of a
  plain Lanczos resize is blended back over the RGB output to keep natural grain.
- **Matte refinement** (`src/lib/alpha.ts`). The network outputs a 1024 x 1024 matte;
  Cutscale resizes it to full resolution and applies invert, levels, gamma, edge shift
  (blur plus threshold re-centring, documented as approximate), feather, contrast, island
  removal (flood fill), existing-alpha preservation and edge colour decontamination
  (`F = (C - (1 - a) B) / a` with an alpha-weighted blur estimating `B`).
- **Chroma keying** (`src/lib/chroma.ts`). Screen-ratio keying measures the dominant key
  channel's excess over the other two channels, divided by the key colour's own ratio, so
  screen shadows key out along with lit areas. Chroma-distance keying uses the CbCr
  distance to the key colour and works for any key colour, including ones without a single
  dominant channel (the ratio mode falls back to it). Both feed a shared matte cleanup
  (approximate choke, feather, island removal, hole filling) and a luminance-preserving
  despill that subtracts the excess in the screen channel and splits it equally between
  the other two channels, matching CorridorKey's despill maths.
- **CorridorKey** (`src/workers/corridor.worker.ts`). CorridorKey v1 is a Hiera backbone
  with a convolutional refiner that takes an RGB plate plus a coarse alpha hint and
  predicts linear alpha and straight sRGB foreground. The worker resamples the raster to
  the bucket side (512 to 2048), ImageNet-normalises the RGB, builds the hint (a coarse
  chroma matte from the screen colour, or the raster's existing alpha when it is usable),
  runs `input_rgb_hint` with shape [1, 4, S, S], then upsamples the `alpha` and `fg`
  outputs to source size, optionally despeckles and feathers the matte, applies
  luminance-preserving despill and writes straight RGBA. Only the green-screen checkpoint
  has ONNX buckets in the export set (see Models and licences).
- **Erase** (`src/lib/inpaint.ts`). The painted mask grows by an exact Euclidean distance
  transform dilation. Crop mode sends only the mask bounding box plus context to MI-GAN;
  the pipeline's mask convention (255 = erase) is inverted to MI-GAN's convention (255 =
  keep, 0 = fill), which was measured directly against the exported graph. The result is
  feathered back with the original pixels.
- **Face restoration** (`src/lib/faces.ts`). SCRFD outputs are decoded for strides 8, 16 and
  32 with two anchors per centre, filtered by score and size, and suppressed by NMS. Five
  keypoints feed a least-squares 2D similarity transform to the ArcFace 512 template. The
  aligned crop is normalised to [-1, 1] RGB, restored by GFPGAN v1.4, and pasted back with
  an inverse affine and a feathered border, blended by the strength option.
- **Colorization** (`src/lib/colorize.ts`). The source is converted to CIE Lab, a grey sRGB
  image is built from L with a = b = 0, DDColor predicts a/b at 512 x 512, the chroma planes
  are resampled to full size and merged back with the original lightness. Optional chroma
  cap and faint-chroma fade tame implausible colour.
- **Codecs.** PNG, JPEG and WebP are encoded by the browser's OffscreenCanvas. AVIF is
  encoded by libavif compiled to WebAssembly (`@jsquash/avif` single-threaded build, 3.5 MB,
  loaded on first AVIF export). Decoding uses `createImageBitmap` (EXIF orientation applied)
  with an `<img>` fallback. Re-encoding never carries over EXIF, GPS or other source metadata.
- **Model storage** (`src/lib/modelStore.ts`). Weights are fetched, hashed with SHA-256 and
  compared against `src/lib/models.data.json`, then written to OPFS. Chrome's Cache API
  rejects the 340 MB GFPGAN entry with "Unexpected internal error", which is why OPFS is
  the primary store; the Cache API remains as a fallback for small weights and browsers
  without OPFS. A second run reads the same file from OPFS and re-verifies it.

## Pipeline reference

Defaults shown are from `createDefaultPipeline()`. Options marked expert are hidden until
Expert mode is enabled in the header. The full declarative schema, including the help text
shown in the UI, lives in `src/lib/steps.ts`.

### Cut out subject

| Option | Default | Notes |
| --- | --- | --- |
| model | auto | `auto`, `birefnet-lite`, `ormbg`, `isnet` |
| engine | auto | `auto`, `webgpu`, `wasm` |
| feather | 0.6 px | Gaussian sigma on the matte |
| shift | 0 px | Positive expands the matte, negative contracts it (approx.) |
| contrast | 1 | Contrast around the 0.5 matte midpoint (0.2-3) |
| gamma (expert) | 1 | Above 1 lifts faint alpha, below 1 hardens (0.2-3) |
| blackPoint (expert) | 0 | Matte values at or below become transparent (0-0.45) |
| whitePoint (expert) | 1 | Matte values at or above become opaque (0.55-1) |
| invert | off | Swap subject and background |
| preserveAlpha | on | Multiply the new matte with existing alpha |
| minIsland (expert) | 0 px2 | Remove connected foreground islands smaller than this |
| decontaminate | 0.35 | Edge colour recovery strength (0-1) |
| decontaminateRadius (expert) | 3 px | Background colour estimate sigma (0.5-32) |

### Chroma key (native)

| Option | Default | Notes |
| --- | --- | --- |
| keyColor | #00b140 | Screen colour to remove; classic blue is #0047bb |
| algorithm | ratio | `ratio` screen-channel dominance (brightness-invariant, green/blue screens) or `chroma` CbCr distance (any key colour) |
| tolerance | 0.35 | 0-0.95; how much key-colour likeness counts as background |
| softness | 0.25 | 0.005-0.95; width of the edge transition |
| spillChannel | auto | `auto` = dominant channel of keyColor, or red / green / blue |
| despill | 0.8 | 0-1 luminance-preserving despill strength |
| choke | 0 px | Positive erodes the matte, negative grows it (approximate, -32 to 32) |
| feather | 0.6 px | Gaussian sigma applied to the finished alpha (0-32) |
| despeckle | 0 px2 | Remove foreground islands under this area (0 = off) |
| fillHoles | 0 px2 | Fill transparent holes under this area (0 = off) |
| preserveAlpha | on | Multiply with an existing alpha channel |

The `green-screen-key` preset adds despeckle 80 px2, fillHoles 120 px2 and the `-key`
filename suffix.

### CorridorKey green screen

| Option | Default | Notes |
| --- | --- | --- |
| model | fp16-512 | Buckets: fp16-512 / 1024 / 1536 / 2048, int8-512 / 768 / 1024 |
| engine | auto | Provider override; WebGPU is the practical path, INT8 buckets fall back to WASM |
| hintMode | chroma | `chroma` builds a coarse hint from the screen colour; `alpha` uses the current alpha channel (falls back to chroma with a warning if the alpha is all opaque or all transparent) |
| keyColor | #00b140 | Screen colour for the chroma hint and automatic despill channel |
| hintTolerance | 0.35 | Tolerance of the coarse chroma hint only |
| hintSoftness | 0.25 | Softness of the coarse chroma hint only |
| spillChannel | auto | `auto` = dominant channel of keyColor, or red / green / blue |
| despill | 1 | 0-1 luminance-preserving despill on the predicted foreground |
| despeckle | 0 px2 | Remove foreground islands under this area (0 = off) |
| feather | 0 px | Gaussian sigma on the predicted alpha (0-32) |
| preserveAlpha | off | Multiply the predicted matte with an existing alpha |

The `corridorkey-green` preset uses fp16-512, the chroma hint, despill 1 and the
`-corridorkey` filename suffix.

### Upscale

| Option | Default | Notes |
| --- | --- | --- |
| model | realesr-general | also `realesr-general-wdn`, `realesr-anime`, `realesrgan-x4plus` |
| engine | auto | provider override |
| scale | 4 | 2, 4 or 8 (8 = two passes) |
| tileSize | 0 (auto) | 64-256 px source pixels; auto = 128 WebGPU / 64 WASM |
| tilePad | 16 px | Context border fed to the model and cropped away |
| textureMix | 0.12 | Blend of a plain Lanczos resize over the model output (0-0.6) |
| alphaUpsample | bilinear | `bilinear` or `nearest` |
| colorBleed | on | Fill transparent RGB from neighbouring opaque pixels before RGB inference |
| colorBleedPasses (expert) | 6 | Dilation passes for the bleed (1-16) |
| maxOutputEdge | 8192 | Cap on the long edge; 0 removes it |
| maxOutputMegapixels | 36 | Cap on total output pixels; 0 removes it |
| oversizePolicy | downscale | `downscale` to fit the caps or `error` |

### Erase objects

| Option | Default | Notes |
| --- | --- | --- |
| model | migan | MI-GAN pipeline, 26.8 MB |
| engine | auto | |
| maskGrow | 8 px | Exact dilation of the painted mask |
| maskFeather | 4 px | Blend feather when pasting the inpainted region |
| contextMode | crop | `crop` (mask bounds + context) or `full` |
| contextPad | 25% | Context added around the mask bounds |
| workSize | 512 | Long edge sent to MI-GAN (256-768) |
| preserveAlpha | on | Leave the alpha channel untouched by the eraser |

### Depth blur

| Option | Default | Notes |
| --- | --- | --- |
| model | depth-anything-v2-small | |
| engine | auto | |
| inputSize | 518 | Multiple of 14, 224-700 |
| focusX / focusY | 0.5 / 0.45 | Normalised focus point; pick on the canvas |
| focusRange | 0.12 | Depth distance to full blur |
| falloff | 1.5 | Blur ramp exponent (0.3-4) |
| maxBlur | 14 px per 1000 px | Scaled by the image long edge |
| layers | 5 | Blur layers blended per pixel (2-8) |
| keepDepthMap | on | Keep the normalised depth map for the Depth view |

### Restore faces

| Option | Default | Notes |
| --- | --- | --- |
| model | gfpgan-v1.4 | |
| detector | scrfd-2.5g | |
| engine | auto | |
| strength | 0.8 | Blend between original and restored pixels |
| detThreshold | 0.5 | SCRFD score threshold |
| nmsThreshold | 0.4 | NMS IoU threshold |
| maxFaces | 5 | 1-20 |
| minFacePx | 24 | Ignore smaller detections |
| feather | 24 px | Soft border of the restored crop at 512 scale |

### Colorize

| Option | Default | Notes |
| --- | --- | --- |
| model | ddcolor-tiny | |
| engine | auto | |
| colorScale | 1 | Multiplier on predicted a/b |
| saturation | 1 | Extra chroma multiplier |
| blend | 1 | Mix with the original RGB |
| maxChroma (expert) | 0 (off) | Soft chroma cap, tighter in dark/bright areas |
| faintThreshold (expert) | 0 (off) | Chroma below this fades to neutral |

### Background & shadow

| Option | Default | Notes |
| --- | --- | --- |
| background | transparent | `transparent`, `color`, `gradient`, `blur` |
| color | #ffffff | Solid background colour |
| gradientFrom / gradientTo | #f8fafc / #cbd5e1 | Gradient colours |
| gradientAngle | 180 | Degrees, 0 = left to right |
| bgBlur | 16 px | Blur sigma for the blurred-background mode; 0 = auto |
| shadowEnabled | off | Drop shadow from the alpha silhouette |
| shadowColor / shadowOpacity | #000000 / 0.35 | |
| shadowBlur / shadowOffsetX / shadowOffsetY | 24 / 0 / 12 | |
| outlineEnabled | off | Sticker outline |
| outlineWidth / outlineColor | 6 px / #ffffff | |
| autoPad | on | Grow the canvas so shadow, outline and padding fit |
| padExtra | 0 px | Extra padding on every side |
| trimTransparent | off | Crop to the non-transparent bounds first |
| trimMargin | 0 px | Margin kept when trimming |

### Enhance

| Option | Default | Notes |
| --- | --- | --- |
| autoWhiteBalance | off | Grey-world channel balancing |
| autoContrast | off | Stretch the 0.5-99.5 percentiles of luminance |
| brightness / contrast | 0 / 0 | -100 to 100 each |
| gamma | 1 | 0.2-3 |
| temperature | 0 | Positive warms, negative cools (-100 to 100) |
| saturation | 0 | -100 to 100 |
| sharpen / sharpenRadius | 0 / 1.5 px | Unsharp mask amount 0-100 and sigma 0.5-10 |
| vignette | 0 | 0-100 corner darkening |

### Crop, rotate & flip

| Option | Default | Notes |
| --- | --- | --- |
| rotate | 0 | 0, 90, 180, 270 clockwise |
| angle | 0 | Extra rotation -45 to 45, canvas expands, corners transparent |
| flipH / flipV | off | After rotation |
| cropEnabled | off | |
| cropAspect | free | 1:1, 4:3, 3:4, 16:9, 9:16, 4:5, 5:4, 3:2, 2:3 |
| cropAnchor | center | Nine anchors |
| cropX / cropY / cropW / cropH (expert) | 0 | Explicit pixel rectangle (overrides aspect when W and H are both above 0) |

Order: quarter turns -> flips -> fine angle -> crop.

### Resize

| Option | Default | Notes |
| --- | --- | --- |
| mode | off | `off`, `dimensions`, `percentage`, `longEdge`, `megapixels` |
| allowUpscale | on | When off, scale factors above 1 are clamped to 1 |
| smoothing | high | `high` Lanczos-3, `medium` bilinear, `low` nearest |
| width / height | 1280 / 1280 | 0 derives one side from the other |
| fit | contain | `contain`, `cover` (fill then centre crop), `stretch` |
| percentage | 50 | 1-800 |
| longEdge | 1920 | px |
| megapixels | 2 | MP |

### Export

| Option | Default | Notes |
| --- | --- | --- |
| format | png | `png`, `jpeg`, `webp`, `avif` |
| quality | 90 | 1-100 for lossy formats |
| targetSizeKB | 0 (off) | Binary-search the highest quality under this size for lossy formats; informational for PNG |
| flatten | auto | `auto`, `never`, `always`; JPEG is always flattened |
| flattenColor | #ffffff | Colour used when flattening |
| maxDimension | 0 (off) | Downscale the long edge before encoding |
| filenameSuffix | -cutscale | Appended to the source stem |

### Runtime settings

| Option | Default | Notes |
| --- | --- | --- |
| provider | auto | Global default provider for AI steps (`auto`, `webgpu`, `wasm`) |
| wasmThreads | 0 (auto) | 0 = cores minus one, capped at 4; 1 when not cross-origin isolated |
| maxSourceMegapixels | 64 | Refuse larger source images; 0 removes the limit |
| expertMode | off | Reveal expert fields across all steps |
| autoRun | off | Re-run after every change (cheap non-AI pipelines always auto-run) |
| debugLogs | off | Verbose ONNX Runtime logging in the browser console |

## Presets

Eleven presets ship in `src/lib/presets.ts`: Transparent PNG, Upscaled cutout, Green screen
key (native), CorridorKey green screen, Sticker with outline, Product on white, Depth
portrait, Colorize old photo, Object eraser, Anime / line art upscale and Web optimizer.
Saving the current pipeline as a preset stores it in this browser; Export JSON and Import
JSON move presets and whole pipelines between machines. Applying a preset always leaves
Export last.

## Models and licences

![Model manager](docs/screenshot-models.png)

Weights are not committed to this repository. `scripts/fetch-models.mjs` downloads them
into `public/models` and verifies each file's SHA-256 against `src/lib/models.data.json`.
The same table is used by the in-app model manager. Core set = 17 files, 999 MiB; all 28
files total 2.18 GiB.

| Model | Task | File | Size | Providers | Licence | Upstream |
| --- | --- | --- | --- | --- | --- | --- |
| BiRefNet-Lite WebGPU FP16 | cutout | birefnet_lite_webgpu_fp16.onnx | 117.5 MB | webgpu | MIT | wonfy/BiRefNet_lite-ONNX-webgpu |
| BiRefNet-Lite FP32 (optional) | cutout | birefnet_lite_fp32.onnx | 213.6 MB | webgpu, wasm | MIT | onnx-community/BiRefNet_lite-ONNX |
| ORMBG FP16 | cutout | ormbg_fp16.onnx | 84.0 MB | webgpu, wasm | Apache-2.0 | onnx-community/ormbg-ONNX |
| ORMBG INT8 (optional) | cutout | ormbg_int8.onnx | 42.3 MB | wasm | Apache-2.0 | onnx-community/ormbg-ONNX |
| IS-Net General-Use INT8 | cutout | isnet_int8.onnx | 42.3 MB | wasm | Apache-2.0 (upstream DIS; HF card says AGPL-3.0) | onnx-community/ISNet-ONNX |
| IS-Net General-Use FP16 (optional) | cutout | isnet_fp16.onnx | 84.0 MB | webgpu | Apache-2.0 (same note) | onnx-community/ISNet-ONNX |
| CorridorKey v1 512 FP16 | corridor | corridorkey_fp16_512.onnx | 138.2 MB | webgpu, wasm | Corridor Key Licence 1.0 (CC BY-NC-SA 4.0 + terms) | alexandrealvaro/CorridorKey |
| CorridorKey v1 1024 / 1536 / 2048 FP16 (optional) | corridor | corridorkey_fp16_1024.onnx / _1536.onnx / _2048.onnx | 148.7 / 166.2 / 190.7 MB | webgpu, wasm | Corridor Key Licence 1.0 (same) | alexandrealvaro/CorridorKey |
| CorridorKey v1 512 / 768 / 1024 INT8 (optional) | corridor | corridorkey_int8_512.onnx / _768.onnx / _1024.onnx | 75.6 / 84.4 / 96.6 MB | webgpu, wasm | Corridor Key Licence 1.0 (same) | alexandrealvaro/CorridorKey |
| Real-ESRGAN General x4v3 FP16 / FP32 | upscale | realesr-general-x4v3_fp16.onnx / realesr-general-x4v3.onnx | 2.3 / 4.6 MB | webgpu / wasm, webgpu | BSD-3-Clause | thisismert/real-esrgan-onnx |
| Real-ESRGAN General WDN FP16 / FP32 | upscale | realesr-general-wdn-x4v3_fp16.onnx / realesr-general-wdn-x4v3.onnx | 2.3 / 4.6 MB | webgpu / wasm, webgpu | BSD-3-Clause | thisismert/real-esrgan-onnx |
| Real-ESRGAN Anime 6B FP16 / FP32 | upscale | RealESRGAN_x4plus_anime_6B_fp16.onnx / RealESRGAN_x4plus_anime_6B.onnx | 8.6 / 17.1 MB | webgpu / wasm, webgpu | BSD-3-Clause | thisismert/real-esrgan-onnx |
| Real-ESRGAN x4plus FP16 / FP32 (FP32 optional) | upscale | RealESRGAN_x4plus_fp16.onnx / RealESRGAN_x4plus.onnx | 32.2 / 63.9 MB | webgpu / wasm, webgpu | BSD-3-Clause | thisismert/real-esrgan-onnx |
| MI-GAN pipeline | erase | migan_pipeline.onnx | 26.8 MB | wasm, webgpu | MIT | anyisalin/migan-onnx (Picsart MI-GAN) |
| Depth Anything V2 Small FP16 / INT8 | depth | depth_v2_small_fp16.onnx / depth_v2_small_int8.onnx | 47.3 / 26.0 MB | webgpu / wasm | Apache-2.0 | onnx-community/depth-anything-v2-small |
| Depth Anything V2 Small q4f16 (optional) | depth | depth_v2_small_q4f16.onnx | 18.2 MB | webgpu | Apache-2.0 | onnx-community/depth-anything-v2-small |
| DDColor Tiny mixed FP16 | colorize | ddcolor_tiny.onnx | 117.3 MB | wasm, webgpu | Apache-2.0 | irhamtri/ddcolor-onnx |
| SCRFD 2.5G bnkps | face detect | scrfd_2.5g_bnkps.onnx | 3.1 MB | wasm, webgpu | Apache-2.0 | RuteNL/SCRFD-face-detection-ONNX (InsightFace) |
| GFPGAN v1.4 | face restore | gfpgan_v1.4.onnx | 324.5 MB | wasm, webgpu | Apache-2.0 (TencentARC GFPGAN; third-party notices apply) | Meeperomi/GFPGANv1.4-onnx |

Notes:

- CorridorKey is by Corridor Digital (Niko Pueringer); the CorridorKey v1 engine and neural
  weights are used under the Corridor Key Licence 1.0, a CC BY-NC-SA 4.0 variant with
  additional terms. In short: you may use it for any lawful purpose including commercial
  projects, and the images you produce are yours; you may not repackage, redistribute,
  sublicense or sell the tool or weights as a standalone or competing product; no paid API
  or inference service; integrating it into a commercial software package needs a separate
  written agreement with Corridor Digital; attribution must include the name "CorridorKey";
  forks and derivatives stay under the same terms. The ONNX exports in
  `alexandrealvaro/CorridorKey` are third-party conversions (CC BY-NC-SA 4.0) and are
  fetched from Hugging Face at runtime, not bundled with Cutscale. Blue-screen weights
  (`CorridorKeyBlue_1.0`) have no ONNX buckets in that export set. Review the licence before
  redistributing or selling anything that includes this step.
- The IS-Net conversion's model card on Hugging Face declares AGPL-3.0, while the upstream
  xuebinqin/DIS repository is Apache-2.0. Review this before redistributing the weights.
- GFPGAN's upstream licence is Apache-2.0 except for listed third-party components.
- Model files are downloaded directly from their upstream hosts by the browser; they are
  not redistributed by this project. Check each licence before commercial use.
- See `THIRD_PARTY_NOTICES.md` for attribution and notice text.

## Privacy model

- Images, masks, intermediate rasters and results exist only in page memory (typed arrays
  and canvas buffers). Nothing writes image content to storage, and nothing sends it over
  the network.
- The only network requests are: the static app files, model weights (from the same origin
  or the upstream URLs above), and nothing else. No analytics, telemetry, fonts, or remote
  images are loaded.
- Masks and depth maps live in memory only. Settings, presets and view preferences are in
  `localStorage` under `cutscale.*` keys.
- Model weights are cached in OPFS (or the Cache API) under the origin; Remove deletes
  them individually, Clear cache deletes the whole store.

## Limits and caveats

- Browser support for WebGPU is still uneven (Chrome and Edge desktop, Firefox 141+ on
  Windows only, Safari 26+ on macOS Tahoe and iOS 26). Without WebGPU everything runs on
  WebAssembly with the ORMBG/INT8/FP32 model variants; that is slower but functional.
- WebAssembly multi-threading requires cross-origin isolation. The included dev, preview
  and production header files enable it; hosts that cannot set headers get single-threaded
  WASM.
- First execution of a WebGPU model compiles many shaders; on low-end integrated GPUs that
  dominates the first run. Measured on the development laptop (headless Chrome 141 on an
  Intel Gen9 iGPU, 4 cores): BiRefNet-Lite FP16 first run about 62 s for a 1.27 MP portrait;
  ORMBG FP16 via WASM about 15 s warm (22 s first run including weight load and cache
  write); Real-ESRGAN x4v3 2x on a 320 x 240 image about 10 s; Depth Anything V2 Small FP16
  about 10 s; DDColor Tiny via WASM about 25-31 s; GFPGAN v1.4 on one face about 42 s
  including the 324 MB model load. Recent GPUs and more cores will be much faster.
- The upscale step caps output at 36 MP and 8192 px by default to keep a tab alive. Both
  limits are editable; a 12 MP photo at 8x exceeds any browser tab's memory.
- Decoding is limited to 64 MP by default (`maxSourceMegapixels`).
- Large weights need persistent storage the Cache API may refuse (Chrome rejects the
  340 MB GFPGAN entry). OPFS is used instead. If a browser has neither, large weights are
  downloaded again every session. Private windows may disable either store.
- AVIF encoding uses a 3.5 MB WebAssembly encoder loaded on first use and is single-threaded.
- CorridorKey is integrated through third-party ONNX exports of the green-screen v1
  checkpoint only; the dedicated blue-screen checkpoint has no ONNX buckets in that export
  set, so blue screens should use the native Chroma key step (or a future blue ONNX export).
  The model works at a fixed bucket resolution (512 by default) and upsamples alpha and
  foreground to source size; 1024 and larger buckets cost more VRAM and time (measured here
  on the Intel Gen9 iGPU: fp16-512 about 21 s first run, fp16-1024 about 51 s; int8-512 on
  WebAssembly about 15 s). CorridorKey treats its input as sRGB and outputs 8-bit straight
  RGBA here (no EXR or 16-bit pipeline). Its licence has additional terms; see Models and
  licences.
- The native chroma key step is a colour keyer, not a learned unmixer: thin translucent
  fringes that are mostly green lose their colour information and get keyed out, which is
  exactly where CorridorKey's neural unmixing shines. Use the native keyer as the fast path
  and as CorridorKey's coarse hint.
- `Erase objects` and `Depth blur` rely on canvas coordinates. Masks are stored in source
  image coordinates and rescaled if upstream steps change dimensions; depth focus uses
  normalised coordinates, so a crop or rotation before the depth step shifts what the
  picked point refers to. Keep those steps early, or re-pick after changing geometry.
- Batch reuses the mask painted in Studio for every file. Queue processing is sequential.
- Real-photo probes were performed manually against Pexels reference images (portrait,
  product photo) that are not committed; the committed fixtures are generated.
- Not verified: Firefox, Safari, mobile browsers, AMD/NVIDIA GPUs, real multi-thread scaling
  beyond four cores, and the optional model files that were downloaded but not run
  (BiRefNet-Lite FP32, ORMBG INT8, IS-Net FP16, Real-ESRGAN x4plus FP32, depth q4f16,
  CorridorKey fp16-1536 / fp16-2048 / int8-768 / int8-1024). CorridorKey fp16-512 on WebGPU,
  fp16-1024 on WebGPU and int8-512 on WebAssembly were exercised in the browser during
  development; fp16-512 is part of the committed e2e run.

## Development

| Script | Purpose |
| --- | --- |
| `npm run dev` | Copy ONNX Runtime assets if needed and start Vite with COOP/COEP headers |
| `npm run build` | Prepare assets, type-check, build `dist/` |
| `npm run preview` | Serve the production build with the same headers |
| `npm run typecheck` | `tsc --noEmit` |
| `npm test` | Vitest unit tests (77 tests) |
| `npm run test:e2e` | Playwright smoke test against system Chrome (10 checks, plus a CorridorKey check on WebGPU hosts) |
| `npm run models` | Download and verify the 17 core weights into `public/models` |
| `npm run models:all` | Also download optional variants |
| `npm run models:check` | Verify weights on disk without downloading |

Vite 8 holds a command lock per project; the e2e runner starts its own dev server on port
5179 with `--bypass-lock`, so it can run alongside an existing dev server.

## Testing

- **Unit tests** (`tests/unit`, Vitest, 77 tests): resampling and premultiplied alpha,
  rotate/flip/arbitrary rotation, alpha bounds, blur, colour bleed, matte refinement (levels,
  gamma, shift growth/shrink, feather, island removal, decontamination), mask scaling, exact
  dilation, compositing (backgrounds, shadow, outline, trim, padding), enhance operations,
  geometry crops, resize planning, upscale planning with caps and both passes, tiled
  upscaling against a fake 4x runner (2x/4x/8x pixel checks, texture mix, bleed), inpainting
  input inversion and blending, depth blur ramp and falloff, Lab conversion, colorization
  merge, SCRFD decoding/NMS, similarity alignment and paste-back, warp, chroma key
  primitives (screen ratio on lit and shadowed green, chroma distance, fallback for keys
  without a dominant channel, despill redistribution strengths), chroma key raster output,
  choke/feather/despeckle/fill holes/preserve alpha, CorridorKey registry and hint alpha,
  presets (including green-screen presets) and pipeline sanitisation.
- **End-to-end** (`tests/e2e/run.mjs`, Playwright with system Chrome): boots the app,
  switches provider through the Engine & models form, runs a WASM cutout and validates a
  real RGBA PNG (IHDR colour type 6, alpha histogram), runs 2x upscaling, exports WebP, JPEG
  and AVIF plus a WebP under an 8 KB target, runs the native chroma key preset on a
  generated green-screen fixture and checks the RGBA PNG alpha, runs the CorridorKey 512
  FP16 step on WebGPU and checks the alpha and log note (skipped on hosts without WebGPU),
  runs a two-file batch and inspects the zip and manifest, downloads a model through the
  manager and confirms it survives a reload in OPFS and can be removed. Screenshots are
  written to `tests/e2e/out/`.
- Additional manual browser probes during development (screenshots in `tests/e2e/out/`
  from those sessions, not produced by the committed runner): BiRefNet-Lite FP16 on WebGPU
  with a real portrait, ORMBG WASM versus WebGPU, MI-GAN mask painting, Depth Anything with
  focus picking and Depth view, DDColor on a desaturated image, GFPGAN on a real face with
  Split compare, the Sticker preset with outline and shadow, the Models view, and
  CorridorKey fp16-512 / fp16-1024 on WebGPU and int8-512 on WebAssembly.
- CorridorKey ONNX validation was also done on a green-screen plate built from a real
  portrait: inference at 512 produced mean alpha error 0.005 and foreground error 0.016
  against the constructed plate, and coarse chroma hints (including binary ones) produced
  essentially the same matte as a fine alpha hint (mean alpha difference below 0.001).
- The production build was verified under `vite preview`: cross-origin isolated, WASM
  cutout, AVIF export through the bundled encoder asset, service worker registration, the
  native chroma key step and the CorridorKey 512 FP16 step on WebGPU (the packaged
  `corridor.worker` chunk).

## Project layout

```
cutscale/
  index.html                 app shell
  public/                    _headers, icon, manifest, sw.js, ort/ (generated), models/ (weights, gitignored)
  scripts/
    prepare-assets.mjs       copies ONNX Runtime wasm/mjs loaders into public/ort
    fetch-models.mjs         downloads + SHA-256 verifies weights from src/lib/models.data.json
  src/
    main.tsx, app.tsx        entry, layout, status bar, global paste/key handling
    styles.css               dark studio theme
    components/              TopBar, PipelinePanel, Viewport, Inspector, OptionField, BatchView, ModelsView, LogDrawer, ui
    state/                   reactive store with persistence, controller (actions, runs, batch, models)
    lib/
      types.ts, defaults.ts, steps.ts, presets.ts, format.ts
      models.data.json, modelRegistry.ts, modelStore.ts, engine.ts
    raster.ts, alpha.ts, chroma.ts, composite.ts, enhance.ts, geometry.ts, resize.ts, inpaint.ts
    upscaleCore.ts, depthBlur.ts, colorize.ts, faces.ts, pipeline.ts, workers.ts
    canvas.ts, encode.ts
  workers/                 cutout, corridor, upscale, erase, depth, colorize, face; ortCommon, protocol
    types/jsquash.d.ts       declarations for the @jsquash/avif codec modules
  tests/
    unit/                    Vitest suites and helpers
    e2e/                     run.mjs, generated fixtures, out/ (screenshots, gitignored)
  docs/                      screenshots used in this README
  THIRD_PARTY_NOTICES.md     attribution and licence notices for model weights (CorridorKey and others)
  vite.config.ts, vitest.config.ts, tsconfig.json
```

## Licence

Code: MIT (see `LICENSE`). Model weights: their own licences, listed above.
