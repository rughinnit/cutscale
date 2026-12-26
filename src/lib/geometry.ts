import {
  clamp,
  cropRaster,
  flipRaster,
  rotate90Raster,
  rotateArbitraryRaster,
} from './raster';
import type { CropAspect, CropAnchor, GeometryOptions, Raster } from './types';

export interface CropRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export const ASPECT_RATIOS: Record<Exclude<CropAspect, 'free'>, number> = {
  '1:1': 1,
  '4:3': 4 / 3,
  '3:4': 3 / 4,
  '16:9': 16 / 9,
  '9:16': 9 / 16,
  '4:5': 4 / 5,
  '5:4': 5 / 4,
  '3:2': 3 / 2,
  '2:3': 2 / 3,
};

/**
 * Compute the crop rectangle in pixels for a w x h image.
 * Explicit cropW/cropH win when both are > 0. Otherwise the rectangle is
 * derived from cropAspect (max fit) and placed according to cropAnchor.
 */
export function resolveCropRect(w: number, h: number, opts: GeometryOptions): CropRect | null {
  if (!opts.cropEnabled) return null;
  if (opts.cropW > 0 && opts.cropH > 0) {
    const cw = clamp(Math.round(opts.cropW), 1, w);
    const ch = clamp(Math.round(opts.cropH), 1, h);
    const x = clamp(Math.round(opts.cropX), 0, w - cw);
    const y = clamp(Math.round(opts.cropY), 0, h - ch);
    return { x, y, width: cw, height: ch };
  }
  if (opts.cropAspect === 'free') {
    return { x: 0, y: 0, width: w, height: h };
  }
  const ratio = ASPECT_RATIOS[opts.cropAspect];
  let cw: number;
  let ch: number;
  if (w / h >= ratio) {
    ch = h;
    cw = Math.max(1, Math.round(h * ratio));
  } else {
    cw = w;
    ch = Math.max(1, Math.round(w / ratio));
  }
  const anchor: CropAnchor = opts.cropAnchor;
  let x = 0;
  let y = 0;
  if (anchor === 'center' || anchor === 'top' || anchor === 'bottom') x = Math.round((w - cw) / 2);
  else if (anchor === 'right' || anchor === 'top-right' || anchor === 'bottom-right') x = w - cw;
  if (anchor === 'center' || anchor === 'left' || anchor === 'right') y = Math.round((h - ch) / 2);
  else if (anchor === 'bottom' || anchor === 'bottom-left' || anchor === 'bottom-right') y = h - ch;
  return { x, y, width: cw, height: ch };
}

/**
 * Apply geometry in this order: quarter-turn rotate -> flip -> arbitrary
 * rotation (expands canvas) -> crop.
 */
export function applyGeometry(src: Raster, opts: GeometryOptions): Raster {
  let r = src;
  if (opts.rotate !== 0) r = rotate90Raster(r, opts.rotate);
  if (opts.flipH || opts.flipV) r = flipRaster(r, opts.flipH, opts.flipV);
  if (Math.abs(opts.angle) > 0.01) r = rotateArbitraryRaster(r, clamp(opts.angle, -45, 45));
  const rect = resolveCropRect(r.width, r.height, opts);
  if (rect && (rect.x !== 0 || rect.y !== 0 || rect.width !== r.width || rect.height !== r.height)) {
    r = cropRaster(r, rect.x, rect.y, rect.width, rect.height);
  }
  return r;
}
