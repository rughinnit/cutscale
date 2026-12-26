import { clamp, gaussianBlurChannel, bleedTransparentColors, createRaster, cloneRaster } from './raster';
import type { Raster } from './types';

export interface DepthBlurRuntimeOptions {
  focusX: number;
  focusY: number;
  focusRange: number;
  falloff: number;
  maxBlur: number;
  layers: number;
}

function smoothRamp(x: number): number {
  const t = clamp(x, 0, 1);
  return t;
}

/**
 * Variable depth-of-field blur driven by a normalised 0..1 depth map
 * (1 = nearest). Blur layers are computed one channel at a time and blended
 * per pixel by the pixel's distance from the focus depth, so memory stays at
 * three float planes regardless of the number of layers.
 */
export function applyDepthBlur(
  source: Raster,
  depthInput: Float32Array,
  opts: DepthBlurRuntimeOptions,
  onProgress?: (fraction: number) => void,
): Raster {
  const w = source.width;
  const h = source.height;
  const n = w * h;
  const depth = new Float32Array(n);
  for (let i = 0; i < n; i++) depth[i] = clamp(depthInput[i] ?? 0, 0, 1);

  // Focus depth: 5x5 average around the picked point (stabilises the estimate).
  const fx = clamp(opts.focusX, 0, 1) * (w - 1);
  const fy = clamp(opts.focusY, 0, 1) * (h - 1);
  const ix = Math.round(fx);
  const iy = Math.round(fy);
  let fsum = 0;
  let fcnt = 0;
  for (let dy = -2; dy <= 2; dy++) {
    const yy = clamp(iy + dy, 0, h - 1);
    for (let dx = -2; dx <= 2; dx++) {
      const xx = clamp(ix + dx, 0, w - 1);
      fsum += depth[yy * w + xx];
      fcnt++;
    }
  }
  const focusDepth = fsum / Math.max(1, fcnt);

  const maxSigma = Math.max(0, opts.maxBlur) * (Math.max(w, h) / 1000);
  if (maxSigma < 0.05) return cloneRaster(source);
  const layerCount = clamp(Math.round(opts.layers), 2, 8);
  const range = Math.max(1e-4, opts.focusRange);
  const falloff = clamp(opts.falloff, 0.1, 8);

  // Per-pixel position along the blur ramp: pos in [0, layerCount].
  const pos = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const d = Math.abs(depth[i] - focusDepth);
    const t = smoothRamp(d / range);
    pos[i] = Math.pow(t, falloff) * layerCount;
  }

  // Bleed edge colours into transparent pixels so blurring RGB does not pull
  // stale background colours into semi-transparent edges.
  const rgbSource = {
    width: w,
    height: h,
    data: new Uint8ClampedArray(source.data),
  };
  bleedTransparentColors(rgbSource, 6);

  const outR = new Float32Array(n);
  const outG = new Float32Array(n);
  const outB = new Float32Array(n);
  const channels: [Float32Array, Float32Array][] = [
    [outR, new Float32Array(n)],
    [outG, new Float32Array(n)],
    [outB, new Float32Array(n)],
  ];

  for (let c = 0; c < 3; c++) {
    const orig = new Float32Array(n);
    for (let i = 0; i < n; i++) orig[i] = rgbSource.data[i * 4 + c];
    const [acc] = channels[c];
    for (let k = 0; k < layerCount; k++) {
      const sigma = k === 0 ? 0 : (maxSigma * k) / (layerCount - 1);
      const layer = sigma > 0.05 ? gaussianBlurChannel(orig, w, h, sigma) : orig;
      for (let i = 0; i < n; i++) {
        const p = pos[i];
        let weight: number;
        if (p >= layerCount - 1e-4) {
          weight = k === layerCount - 1 ? 1 : 0;
        } else {
          const k0 = Math.floor(p);
          const frac = p - k0;
          weight = k === k0 ? 1 - frac : k === k0 + 1 ? frac : 0;
        }
        if (weight > 0) acc[i] += layer[i] * weight;
      }
      onProgress?.((c * layerCount + k + 1) / (3 * layerCount));
    }
  }

  const out = createRaster(w, h);
  for (let i = 0; i < n; i++) {
    out.data[i * 4] = clamp(outR[i], 0, 255);
    out.data[i * 4 + 1] = clamp(outG[i], 0, 255);
    out.data[i * 4 + 2] = clamp(outB[i], 0, 255);
    out.data[i * 4 + 3] = source.data[i * 4 + 3];
  }
  return out;
}

/** Bilinear resize of a float plane (used for depth maps). */
export function resizeFloatPlane(src: Float32Array, sw: number, sh: number, dw: number, dh: number): Float32Array {
  const out = new Float32Array(dw * dh);
  if (dw === sw && dh === sh) {
    out.set(src);
    return out;
  }
  for (let y = 0; y < dh; y++) {
    const fy = clamp(((y + 0.5) * sh) / dh - 0.5, 0, sh - 1);
    const y0 = Math.floor(fy);
    const y1 = Math.min(sh - 1, y0 + 1);
    const wy = fy - y0;
    for (let x = 0; x < dw; x++) {
      const fx = clamp(((x + 0.5) * sw) / dw - 0.5, 0, sw - 1);
      const x0 = Math.floor(fx);
      const x1 = Math.min(sw - 1, x0 + 1);
      const wx = fx - x0;
      const top = src[y0 * sw + x0] * (1 - wx) + src[y0 * sw + x1] * wx;
      const bot = src[y1 * sw + x0] * (1 - wx) + src[y1 * sw + x1] * wx;
      out[y * dw + x] = top * (1 - wy) + bot * wy;
    }
  }
  return out;
}
