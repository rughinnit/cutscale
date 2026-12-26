import { clamp, gaussianBlurChannel } from './raster';
import type { MaskRaster, Raster } from './types';

export interface MatteRefineOptions {
  feather: number;
  shift: number;
  contrast: number;
  gamma: number;
  blackPoint: number;
  whitePoint: number;
  invert: boolean;
  preserveAlpha: boolean;
  minIsland: number;
  decontaminate: number;
  decontaminateRadius: number;
}

/**
 * Refine a raw 0..1 matte and write it into a copy of the raster's alpha.
 *
 * Order of operations (each option is applied only when it has an effect):
 *   invert -> levels (black/white) -> gamma -> edge shift -> feather ->
 *   contrast -> island removal -> preserve existing alpha -> edge colour
 *   decontamination.
 */
export function refineMatte(
  source: Raster,
  rawMask: Float32Array,
  opts: MatteRefineOptions,
): { raster: Raster; alpha: Uint8Array } {
  const w = source.width;
  const h = source.height;
  const n = w * h;
  let a: Float32Array = new Float32Array(n);
  const inv = opts.invert;
  for (let i = 0; i < n; i++) {
    const v = clamp(rawMask[i] ?? 0, 0, 1);
    a[i] = inv ? 1 - v : v;
  }

  // Levels + gamma.
  const black = clamp(opts.blackPoint, 0, 0.45);
  const white = Math.max(opts.whitePoint, black + 0.05);
  const range = white - black;
  const gamma = clamp(opts.gamma, 0.05, 8);
  if (black > 0 || white < 1 || Math.abs(gamma - 1) > 1e-4) {
    for (let i = 0; i < n; i++) {
      const v = clamp((a[i] - black) / range, 0, 1);
      a[i] = Math.abs(gamma - 1) > 1e-4 ? Math.pow(v, 1 / gamma) : v;
    }
  }

  // Edge shift: gaussian blur followed by re-centering the threshold.
  const shift = clamp(opts.shift, -128, 128);
  if (Math.abs(shift) > 0.01) {
    const sigma = Math.max(1, Math.abs(shift));
    const blurred = gaussianBlurChannel(a, w, h, sigma);
    const t = shift > 0 ? 0.158655 : 0.841345;
    const lo = t - 0.12;
    const hi = t + 0.12;
    for (let i = 0; i < n; i++) a[i] = clamp((blurred[i] - lo) / (hi - lo), 0, 1);
  }

  // Feather.
  const feather = clamp(opts.feather, 0, 128);
  if (feather > 0.01) a = gaussianBlurChannel(a, w, h, feather);

  // Contrast around 0.5.
  const contrast = clamp(opts.contrast, 0.1, 4);
  if (Math.abs(contrast - 1) > 1e-4) {
    for (let i = 0; i < n; i++) a[i] = clamp((a[i] - 0.5) * contrast + 0.5, 0, 1);
  }

  // Remove tiny foreground islands.
  const minIsland = Math.max(0, Math.round(opts.minIsland));
  if (minIsland > 0) removeSmallIslands(a, w, h, minIsland);

  // Preserve the source's own alpha.
  if (opts.preserveAlpha) {
    for (let i = 0; i < n; i++) a[i] *= source.data[i * 4 + 3] / 255;
  }

  const raster: Raster = {
    width: w,
    height: h,
    data: new Uint8ClampedArray(source.data),
  };
  const alpha = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const v = Math.round(clamp(a[i], 0, 1) * 255);
    alpha[i] = v;
    raster.data[i * 4 + 3] = v;
  }

  // Edge colour decontamination: recover foreground colour on semi-transparent
  // edge pixels using an alpha-weighted blur of the local background colour.
  const decon = clamp(opts.decontaminate, 0, 1);
  if (decon > 0.001) {
    const radius = clamp(opts.decontaminateRadius, 0.5, 32);
    const wr = new Float32Array(n);
    const wg = new Float32Array(n);
    const wb = new Float32Array(n);
    const ww = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const bg = 1 - alpha[i] / 255;
      ww[i] = bg;
      wr[i] = source.data[i * 4] * bg;
      wg[i] = source.data[i * 4 + 1] * bg;
      wb[i] = source.data[i * 4 + 2] * bg;
    }
    const bwr = gaussianBlurChannel(wr, w, h, radius);
    const bwg = gaussianBlurChannel(wg, w, h, radius);
    const bwb = gaussianBlurChannel(wb, w, h, radius);
    const bww = gaussianBlurChannel(ww, w, h, radius);
    for (let i = 0; i < n; i++) {
      const af = alpha[i] / 255;
      if (af <= 0.004 || af >= 0.996) continue;
      const wsum = Math.max(bww[i], 1e-5);
      const br = bwr[i] / wsum;
      const bg = bwg[i] / wsum;
      const bb = bwb[i] / wsum;
      const denom = Math.max(af, 0.05);
      const fr = clamp((source.data[i * 4] - (1 - af) * br) / denom, 0, 255);
      const fg = clamp((source.data[i * 4 + 1] - (1 - af) * bg) / denom, 0, 255);
      const fb = clamp((source.data[i * 4 + 2] - (1 - af) * bb) / denom, 0, 255);
      raster.data[i * 4] = Math.round(source.data[i * 4] + (fr - source.data[i * 4]) * decon);
      raster.data[i * 4 + 1] = Math.round(source.data[i * 4 + 1] + (fg - source.data[i * 4 + 1]) * decon);
      raster.data[i * 4 + 2] = Math.round(source.data[i * 4 + 2] + (fb - source.data[i * 4 + 2]) * decon);
    }
  }

  return { raster, alpha };
}

/** Zero out 4-connected foreground components smaller than minPixels. */
export function removeSmallIslands(alpha: Float32Array, w: number, h: number, minPixels: number): void {
  const n = w * h;
  const visited = new Uint8Array(n);
  const stack = new Int32Array(n);
  const members = new Int32Array(n);
  for (let start = 0; start < n; start++) {
    if (visited[start] || alpha[start] < 0.5) continue;
    let top = 0;
    let count = 0;
    stack[top++] = start;
    visited[start] = 1;
    while (top > 0) {
      const i = stack[--top];
      members[count++] = i;
      const x = i % w;
      const y = (i - x) / w;
      if (x > 0) {
        const j = i - 1;
        if (!visited[j] && alpha[j] >= 0.5) {
          visited[j] = 1;
          stack[top++] = j;
        }
      }
      if (x < w - 1) {
        const j = i + 1;
        if (!visited[j] && alpha[j] >= 0.5) {
          visited[j] = 1;
          stack[top++] = j;
        }
      }
      if (y > 0) {
        const j = i - w;
        if (!visited[j] && alpha[j] >= 0.5) {
          visited[j] = 1;
          stack[top++] = j;
        }
      }
      if (y < h - 1) {
        const j = i + w;
        if (!visited[j] && alpha[j] >= 0.5) {
          visited[j] = 1;
          stack[top++] = j;
        }
      }
    }
    if (count < minPixels) {
      for (let k = 0; k < count; k++) alpha[members[k]] = 0;
    }
  }
}

/** Resize an 8-bit mask (bilinear) to a new raster size. */
export function scaleMask(mask: MaskRaster, width: number, height: number): MaskRaster {
  if (mask.width === width && mask.height === height) {
    return { width, height, data: new Uint8Array(mask.data) };
  }
  const out = new Uint8Array(Math.max(1, width) * Math.max(1, height));
  const sw = mask.width;
  const sh = mask.height;
  const sxScale = sw / width;
  const syScale = sh / height;
  for (let y = 0; y < height; y++) {
    const fy = clamp((y + 0.5) * syScale - 0.5, 0, sh - 1);
    const y0 = Math.floor(fy);
    const y1 = Math.min(sh - 1, y0 + 1);
    const wy = fy - y0;
    for (let x = 0; x < width; x++) {
      const fx = clamp((x + 0.5) * sxScale - 0.5, 0, sw - 1);
      const x0 = Math.floor(fx);
      const x1 = Math.min(sw - 1, x0 + 1);
      const wx = fx - x0;
      const top = mask.data[y0 * sw + x0] * (1 - wx) + mask.data[y0 * sw + x1] * wx;
      const bot = mask.data[y1 * sw + x0] * (1 - wx) + mask.data[y1 * sw + x1] * wx;
      out[y * width + x] = Math.round(top * (1 - wy) + bot * wy);
    }
  }
  return { width, height, data: out };
}

function edt1d(f: Float32Array, n: number, d: Float32Array, v: Int32Array, z: Float32Array): void {
  let k = 0;
  v[0] = 0;
  z[0] = -Infinity;
  z[1] = Infinity;
  for (let q = 1; q < n; q++) {
    let s = (f[q] + q * q - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
    while (s <= z[k]) {
      k--;
      s = (f[q] + q * q - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
    }
    k++;
    v[k] = q;
    z[k] = s;
    z[k + 1] = Infinity;
  }
  k = 0;
  for (let q = 0; q < n; q++) {
    while (z[k + 1] < q) k++;
    const dq = q - v[k];
    d[q] = dq * dq + f[v[k]];
  }
}

/** Squared Euclidean distance from every pixel to the nearest seed pixel. */
export function distanceTransformSquared(seed: Uint8Array, w: number, h: number): Float32Array {
  const INF = 1e9;
  const f = new Float32Array(Math.max(w, h));
  const d = new Float32Array(Math.max(w, h));
  const v = new Int32Array(Math.max(w, h));
  const z = new Float32Array(Math.max(w, h) + 1);
  const tmp = new Float32Array(w * h);
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) f[y] = seed[y * w + x] ? 0 : INF;
    edt1d(f, h, d, v, z);
    for (let y = 0; y < h; y++) tmp[y * w + x] = d[y];
  }
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) f[x] = tmp[y * w + x];
    edt1d(f, w, d, v, z);
    for (let x = 0; x < w; x++) out[y * w + x] = d[x];
  }
  return out;
}

/**
 * Grow a mask by `px` pixels using an exact Euclidean distance transform.
 * Painted pixels (value above 32) are the seed. The new border gets a 1 px
 * anti-aliased edge; the interior is solid 255. Returns a copy for px <= 0.
 */
export function growMask(mask: MaskRaster, px: number): MaskRaster {
  const { width: w, height: h, data } = mask;
  if (px <= 0.01) return { width: w, height: h, data: new Uint8Array(data) };
  const n = w * h;
  const seed = new Uint8Array(n);
  for (let i = 0; i < n; i++) seed[i] = data[i] > 32 ? 1 : 0;
  const dist2 = distanceTransformSquared(seed, w, h);
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const v = clamp(px + 0.5 - Math.sqrt(dist2[i]), 0, 1);
    out[i] = Math.round(v * 255);
  }
  return { width: w, height: h, data: out };
}

/** Gaussian feather of an 8-bit mask: returns a float coverage map 0..1. */
export function featherMask(mask: MaskRaster, sigma: number): Float32Array {
  const n = mask.width * mask.height;
  const f = new Float32Array(n);
  for (let i = 0; i < n; i++) f[i] = mask.data[i] / 255;
  if (sigma <= 0.01) return f;
  return gaussianBlurChannel(f, mask.width, mask.height, sigma);
}

/** Bounding box of non-zero mask pixels, expanded by pad and clamped. */
export function maskBounds(mask: MaskRaster, pad = 0): { x: number; y: number; width: number; height: number } {
  let minX = mask.width;
  let minY = mask.height;
  let maxX = -1;
  let maxY = -1;
  const { width: w, height: h, data } = mask;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (data[y * w + x] > 8) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) return { x: 0, y: 0, width: 0, height: 0 };
  const x = clamp(minX - pad, 0, w - 1);
  const y = clamp(minY - pad, 0, h - 1);
  const x2 = clamp(maxX + pad + 1, 1, w);
  const y2 = clamp(maxY + pad + 1, 1, h);
  return { x, y, width: x2 - x, height: y2 - y };
}

export function maskHasContent(mask: MaskRaster | null | undefined): boolean {
  if (!mask) return false;
  for (let i = 0; i < mask.data.length; i += 7) {
    if (mask.data[i] > 8) return true;
  }
  return false;
}
