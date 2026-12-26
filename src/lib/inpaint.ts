import { featherMask, growMask, maskBounds, scaleMask } from './alpha';
import { clamp, cloneRaster, cropRaster, createRaster, resizeRaster } from './raster';
import type { EraseOptions, MaskRaster, Raster } from './types';

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export function cropMaskRegion(mask: MaskRaster, x: number, y: number, w: number, h: number): MaskRaster {
  const data = new Uint8Array(w * h);
  for (let dy = 0; dy < h; dy++) {
    const sy = y + dy;
    if (sy < 0 || sy >= mask.height) continue;
    for (let dx = 0; dx < w; dx++) {
      const sx = x + dx;
      if (sx < 0 || sx >= mask.width) continue;
      data[dy * w + dx] = mask.data[sy * mask.width + sx];
    }
  }
  return { width: w, height: h, data };
}

/**
 * Region of the image sent to the inpainting network.
 *  - crop mode: mask bounds expanded by contextPad percent of their longer side
 *  - full mode: the whole image
 */
export function planEraseRegion(
  rasterW: number,
  rasterH: number,
  eraseMask: MaskRaster,
  opts: Pick<EraseOptions, 'contextMode' | 'contextPad'>,
): Rect | null {
  if (opts.contextMode === 'full') return { x: 0, y: 0, width: rasterW, height: rasterH };
  const b = maskBounds(eraseMask, 0);
  if (b.width === 0 || b.height === 0) return null;
  const pad = Math.ceil((clamp(opts.contextPad, 0, 200) / 100) * Math.max(b.width, b.height));
  const x0 = Math.max(0, b.x - pad);
  const y0 = Math.max(0, b.y - pad);
  const x1 = Math.min(rasterW, b.x + b.width + pad);
  const y1 = Math.min(rasterH, b.y + b.height + pad);
  // Enforce a minimum region so tiny brush strokes still get context.
  let w = x1 - x0;
  let h = y1 - y0;
  const min = Math.min(96, rasterW, rasterH);
  if (w < min) {
    const grow = Math.ceil((min - w) / 2);
    w = Math.min(rasterW, w + grow * 2);
  }
  if (h < min) {
    const grow = Math.ceil((min - h) / 2);
    h = Math.min(rasterH, h + grow * 2);
  }
  const rx = clamp(b.x - (w - b.width > 0 ? Math.floor((w - b.width) / 2) : 0), 0, rasterW - w);
  const ry = clamp(b.y - (h - b.height > 0 ? Math.floor((h - b.height) / 2) : 0), 0, rasterH - h);
  return { x: rx, y: ry, width: w, height: h };
}

export interface EraseWorkInputs {
  /** NCHW uint8 RGB tensor data for MI-GAN's `image` input. */
  image: Uint8Array;
  /** NHW uint8 keep mask for MI-GAN's `mask` input (255 = keep, 0 = fill). */
  keep: Uint8Array;
  workW: number;
  workH: number;
}

/** Resize the masked region to the working size and build uint8 model inputs. */
export function buildEraseInputs(
  raster: Raster,
  eraseMask: MaskRaster,
  region: Rect,
  workW: number,
  workH: number,
): EraseWorkInputs {
  // Work on an opaque copy so premultiplied resampling never darkens RGB.
  const crop = cropRaster(raster, region.x, region.y, region.width, region.height);
  for (let i = 0; i < crop.width * crop.height; i++) crop.data[i * 4 + 3] = 255;
  const resized = resizeRaster(crop, workW, workH, 'bilinear');
  const image = new Uint8Array(3 * workW * workH);
  const plane = workW * workH;
  for (let i = 0; i < plane; i++) {
    image[i] = resized.data[i * 4];
    image[plane + i] = resized.data[i * 4 + 1];
    image[2 * plane + i] = resized.data[i * 4 + 2];
  }
  const regionMask = cropMaskRegion(eraseMask, region.x, region.y, region.width, region.height);
  const maskResized = scaleMask(regionMask, workW, workH);
  const keep = new Uint8Array(plane);
  for (let i = 0; i < plane; i++) {
    // Pipeline convention: painted mask marks what to erase (255 = erase).
    // MI-GAN convention (measured): mask 255 = keep, 0 = inpaint.
    keep[i] = maskResized.data[i] > 24 ? 0 : 255;
  }
  return { image, keep, workW, workH };
}

export function eraseWorkSize(region: Rect, requested: number): { w: number; h: number } {
  const long = clamp(Math.round(requested), 64, 1024);
  const scale = long / Math.max(region.width, region.height);
  const w = Math.max(64, Math.round((region.width * scale) / 8) * 8);
  const h = Math.max(64, Math.round((region.height * scale) / 8) * 8);
  return { w: Math.min(w, 2048), h: Math.min(h, 2048) };
}

/**
 * Blend the MI-GAN output (uint8 CHW at workW x workH) back into the raster.
 * The erased area is feathered by maskFeather pixels. Alpha is preserved when
 * opts.preserveAlpha is set, otherwise it blends toward opaque in the region.
 */
export function blendEraseOutput(
  raster: Raster,
  resultChw: Uint8Array,
  workW: number,
  workH: number,
  region: Rect,
  eraseMask: MaskRaster,
  opts: Pick<EraseOptions, 'maskFeather' | 'preserveAlpha'>,
): Raster {
  const plane = workW * workH;
  const work = createRaster(workW, workH);
  for (let i = 0; i < plane; i++) {
    work.data[i * 4] = resultChw[i];
    work.data[i * 4 + 1] = resultChw[plane + i];
    work.data[i * 4 + 2] = resultChw[2 * plane + i];
    work.data[i * 4 + 3] = 255;
  }
  const regionResult = resizeRaster(work, region.width, region.height, 'bilinear');
  const regionMask = cropMaskRegion(eraseMask, region.x, region.y, region.width, region.height);
  const coverage = featherMask(regionMask, clamp(opts.maskFeather, 0, 128));
  const out = cloneRaster(raster);
  const rw = region.width;
  for (let y = 0; y < region.height; y++) {
    const ty = region.y + y;
    if (ty < 0 || ty >= out.height) continue;
    for (let x = 0; x < rw; x++) {
      const tx = region.x + x;
      if (tx < 0 || tx >= out.width) continue;
      const w = clamp(coverage[y * rw + x], 0, 1);
      if (w <= 0.001) continue;
      const si = (y * rw + x) * 4;
      const di = (ty * out.width + tx) * 4;
      out.data[di] = out.data[di] + (regionResult.data[si] - out.data[di]) * w;
      out.data[di + 1] = out.data[di + 1] + (regionResult.data[si + 1] - out.data[di + 1]) * w;
      out.data[di + 2] = out.data[di + 2] + (regionResult.data[si + 2] - out.data[di + 2]) * w;
      if (!opts.preserveAlpha) {
        out.data[di + 3] = out.data[di + 3] + (255 - out.data[di + 3]) * w;
      }
    }
  }
  return out;
}

/** Prepare the grown mask used by the eraser from the user-painted mask. */
export function prepareEraseMask(painted: MaskRaster, rasterW: number, rasterH: number, maskGrow: number): MaskRaster {
  const fitted = scaleMask(painted, rasterW, rasterH);
  return growMask(fitted, clamp(maskGrow, 0, 128));
}
