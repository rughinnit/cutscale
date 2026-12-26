import { clamp, cropRaster, resizeRaster, type ResampleFilter } from './raster';
import type { Raster, ResizeOptions } from './types';

export interface ResizePlan {
  width: number;
  height: number;
  /** When cover-cropping, the pre-crop size to resize to. */
  preWidth: number;
  preHeight: number;
  cropX: number;
  cropY: number;
}

/**
 * Resolve the output size for a resize step. Returns null when the step is
 * off or produces no size change target.
 */
export function planResize(srcW: number, srcH: number, o: ResizeOptions): ResizePlan | null {
  if (o.mode === 'off') return null;
  let scale = 1;
  let exactW = 0;
  let exactH = 0;
  let coverW = 0;
  let coverH = 0;

  if (o.mode === 'dimensions') {
    const tw = Math.max(0, Math.round(o.width));
    const th = Math.max(0, Math.round(o.height));
    if (tw === 0 && th === 0) return null;
    if (o.fit === 'stretch' || tw === 0 || th === 0) {
      if (tw > 0 && th > 0) {
        exactW = tw;
        exactH = th;
      } else if (tw > 0) {
        scale = tw / srcW;
      } else {
        scale = th / srcH;
      }
    } else if (o.fit === 'contain') {
      scale = Math.min(tw / srcW, th / srcH);
    } else {
      // cover: fill the frame then centre-crop.
      const s = Math.max(tw / srcW, th / srcH);
      coverW = tw;
      coverH = th;
      const preW = Math.max(tw, Math.round(srcW * s));
      const preH = Math.max(th, Math.round(srcH * s));
      const plan: ResizePlan = {
        width: tw,
        height: th,
        preWidth: preW,
        preHeight: preH,
        cropX: Math.round((preW - tw) / 2),
        cropY: Math.round((preH - th) / 2),
      };
      if (!o.allowUpscale && s > 1) {
        // Never enlarge: clamp the scale to 1 and crop what fits.
        plan.preWidth = srcW;
        plan.preHeight = srcH;
        plan.width = Math.min(tw, srcW);
        plan.height = Math.min(th, srcH);
        plan.cropX = Math.round((srcW - plan.width) / 2);
        plan.cropY = Math.round((srcH - plan.height) / 2);
      }
      return plan;
    }
  } else if (o.mode === 'percentage') {
    scale = clamp(o.percentage, 1, 800) / 100;
  } else if (o.mode === 'longEdge') {
    const target = Math.max(1, Math.round(o.longEdge));
    scale = target / Math.max(srcW, srcH);
  } else if (o.mode === 'megapixels') {
    const targetPx = Math.max(0.01, o.megapixels) * 1_000_000;
    scale = Math.sqrt(targetPx / (srcW * srcH));
  }

  if (!o.allowUpscale) scale = Math.min(1, scale);
  const width = exactW > 0 ? exactW : Math.max(1, Math.round(srcW * scale));
  const height = exactH > 0 ? exactH : Math.max(1, Math.round(srcH * scale));
  if (coverW > 0 && coverH > 0) {
    return { width: coverW, height: coverH, preWidth: width, preHeight: height, cropX: 0, cropY: 0 };
  }
  return { width, height, preWidth: width, preHeight: height, cropX: 0, cropY: 0 };
}

export function filterForSmoothing(s: ResizeOptions['smoothing']): ResampleFilter {
  return s === 'high' ? 'lanczos' : s === 'medium' ? 'bilinear' : 'nearest';
}

export function applyResize(src: Raster, o: ResizeOptions): Raster {
  if (o.mode === 'off') return src;
  const plan = planResize(src.width, src.height, o);
  if (!plan) return src;
  const filter = filterForSmoothing(o.smoothing);
  if (plan.preWidth === src.width && plan.preHeight === src.height && plan.width === src.width && plan.height === src.height) {
    return src;
  }
  let out = resizeRaster(src, plan.preWidth, plan.preHeight, filter);
  if (plan.preWidth !== plan.width || plan.preHeight !== plan.height) {
    out = cropRaster(out, plan.cropX, plan.cropY, plan.width, plan.height);
  }
  return out;
}
