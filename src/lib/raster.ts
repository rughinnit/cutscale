// Pure typed-array image primitives. No DOM APIs so the same code runs in the
// page, in workers and in Node (Vitest).

import type { Raster } from './types';

export function createRaster(width: number, height: number, fill?: readonly [number, number, number, number]): Raster {
  const data = new Uint8ClampedArray(Math.max(0, width * height * 4));
  if (fill) {
    for (let i = 0; i < data.length; i += 4) {
      data[i] = fill[0];
      data[i + 1] = fill[1];
      data[i + 2] = fill[2];
      data[i + 3] = fill[3];
    }
  }
  return { width, height, data };
}

export function cloneRaster(src: Raster): Raster {
  return { width: src.width, height: src.height, data: new Uint8ClampedArray(src.data) };
}

export function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export function clamp255(v: number): number {
  return v < 0 ? 0 : v > 255 ? 255 : v;
}

/** Parse #rgb or #rrggbb (alpha optional). Returns 0..255 channels. */
export function parseHexColor(hex: string, alpha = 1): [number, number, number, number] {
  let h = hex.trim().replace(/^#/, '');
  if (h.length === 3 || h.length === 4) {
    h = h
      .split('')
      .map((c) => c + c)
      .join('');
  }
  if (h.length === 6 || h.length === 8) {
    const r = parseInt(h.slice(0, 2), 16);
    const g = parseInt(h.slice(2, 4), 16);
    const b = parseInt(h.slice(4, 6), 16);
    if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) {
      const a = h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1;
      return [r, g, b, clamp(a * alpha, 0, 1) * 255];
    }
  }
  return [0, 0, 0, clamp(alpha, 0, 1) * 255];
}

export function luminance(r: number, g: number, b: number): number {
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

// ---------------------------------------------------------------------------
// Resampling
// ---------------------------------------------------------------------------

export type ResampleFilter = 'lanczos' | 'bilinear' | 'nearest';

interface AxisWeights {
  start: Int32Array;
  offsets: Int32Array;
  weights: Float32Array;
}

function kernel(x: number, filter: 'lanczos' | 'bilinear'): number {
  if (filter === 'bilinear') {
    const ax = Math.abs(x);
    return ax < 1 ? 1 - ax : 0;
  }
  const ax = Math.abs(x);
  if (ax === 0) return 1;
  if (ax >= 3) return 0;
  const px = Math.PI * x;
  return (Math.sin(px) / px) * ((Math.sin(px / 3) / (px / 3)) as number);
}

function buildAxisWeights(srcLen: number, dstLen: number, filter: 'lanczos' | 'bilinear'): AxisWeights {
  const scale = srcLen / dstLen;
  const support = filter === 'lanczos' ? 3 : 1;
  const radius = Math.max(1, support * Math.max(1, scale));
  const start = new Int32Array(dstLen);
  const offsets = new Int32Array(dstLen + 1);
  // Two passes: first count taps, then fill weights.
  let total = 0;
  const counts = new Int32Array(dstLen);
  const firsts = new Int32Array(dstLen);
  for (let i = 0; i < dstLen; i++) {
    const center = (i + 0.5) * scale - 0.5;
    const left = Math.ceil(center - radius);
    const right = Math.floor(center + radius);
    firsts[i] = left;
    counts[i] = Math.max(1, right - left + 1);
    total += counts[i];
  }
  const weights = new Float32Array(total);
  let cursor = 0;
  for (let i = 0; i < dstLen; i++) {
    const center = (i + 0.5) * scale - 0.5;
    start[i] = firsts[i];
    offsets[i] = cursor;
    let sum = 0;
    for (let t = 0; t < counts[i]; t++) {
      const w = kernel((firsts[i] + t - center) / Math.max(1, scale), filter);
      weights[cursor + t] = w;
      sum += w;
    }
    if (sum === 0) {
      // Degenerate case: fall back to nearest sample.
      const nearest = clamp(Math.round(center), 0, srcLen - 1);
      start[i] = nearest;
      counts[i] = 1;
      weights[cursor] = 1;
      sum = 1;
    }
    for (let t = 0; t < counts[i]; t++) weights[cursor + t] /= sum;
    cursor += counts[i];
    offsets[i + 1] = cursor;
  }
  return { start, offsets, weights };
}

/**
 * High quality separable resampler with premultiplied alpha and strip
 * processing (keeps peak memory bounded when upscaling large rasters).
 */
export function resizeRaster(src: Raster, dstW: number, dstH: number, filter: ResampleFilter = 'lanczos'): Raster {
  const sw = src.width;
  const sh = src.height;
  const w = Math.max(1, Math.round(dstW));
  const h = Math.max(1, Math.round(dstH));
  if (w === sw && h === sh) return cloneRaster(src);
  if (filter === 'nearest') {
    const out = createRaster(w, h);
    for (let y = 0; y < h; y++) {
      const sy = clamp(Math.floor(((y + 0.5) * sh) / h), 0, sh - 1);
      for (let x = 0; x < w; x++) {
        const sx = clamp(Math.floor(((x + 0.5) * sw) / w), 0, sw - 1);
        const si = (sy * sw + sx) * 4;
        const di = (y * w + x) * 4;
        out.data[di] = src.data[si];
        out.data[di + 1] = src.data[si + 1];
        out.data[di + 2] = src.data[si + 2];
        out.data[di + 3] = src.data[si + 3];
      }
    }
    return out;
  }

  const normFilter = filter === 'bilinear' ? 'bilinear' : 'lanczos';
  const wx = buildAxisWeights(sw, w, normFilter);
  const wy = buildAxisWeights(sh, h, normFilter);
  const out = createRaster(w, h);
  const strip = 16;

  // Precompute horizontal tap arrays (inverted for speed).
  const xTaps: number[][] = new Array(w);
  for (let x = 0; x < w; x++) {
    const a = wx.offsets[x];
    const b = wx.offsets[x + 1];
    const taps: number[] = [];
    for (let k = a; k < b; k++) {
      taps.push(wx.start[x] + (k - a), wx.weights[k]);
    }
    xTaps[x] = taps;
  }

  for (let dy0 = 0; dy0 < h; dy0 += strip) {
    const dy1 = Math.min(h, dy0 + strip);
    // Source rows needed for this output strip.
    let syMin = sh;
    let syMax = -1;
    for (let y = dy0; y < dy1; y++) {
      const a = wy.offsets[y];
      const n = wy.offsets[y + 1] - a;
      syMin = Math.min(syMin, wy.start[y]);
      syMax = Math.max(syMax, wy.start[y] + n - 1);
    }
    syMin = clamp(syMin, 0, sh - 1);
    syMax = clamp(syMax, 0, sh - 1);
    const rows = syMax - syMin + 1;
    // Horizontal pass on the source rows: premultiplied RGBA floats.
    const temp = new Float32Array(w * rows * 4);
    for (let ry = 0; ry < rows; ry++) {
      const sy = syMin + ry;
      const rowBase = sy * sw * 4;
      const tmpRow = ry * w * 4;
      for (let x = 0; x < w; x++) {
        const taps = xTaps[x];
        let r = 0;
        let g = 0;
        let b = 0;
        let a = 0;
        for (let t = 0; t < taps.length; t += 2) {
          const sx = clamp(taps[t], 0, sw - 1);
          const wt = taps[t + 1];
          const si = rowBase + sx * 4;
          const al = src.data[si + 3] * wt;
          r += src.data[si] * al;
          g += src.data[si + 1] * al;
          b += src.data[si + 2] * al;
          a += al;
        }
        const ti = tmpRow + x * 4;
        temp[ti] = r;
        temp[ti + 1] = g;
        temp[ti + 2] = b;
        temp[ti + 3] = a;
      }
    }
    // Vertical pass for the strip.
    for (let y = dy0; y < dy1; y++) {
      const aOff = wy.offsets[y];
      const n = wy.offsets[y + 1] - aOff;
      const sy0 = wy.start[y];
      for (let x = 0; x < w; x++) {
        let r = 0;
        let g = 0;
        let b = 0;
        let a = 0;
        for (let k = 0; k < n; k++) {
          const sy = clamp(sy0 + k, 0, sh - 1);
          const wt = wy.weights[aOff + k];
          const ti = ((sy - syMin) * w + x) * 4;
          r += temp[ti] * wt;
          g += temp[ti + 1] * wt;
          b += temp[ti + 2] * wt;
          a += temp[ti + 3] * wt;
        }
        const di = (y * w + x) * 4;
        if (a > 0.0001) {
          out.data[di] = clamp255(r / a);
          out.data[di + 1] = clamp255(g / a);
          out.data[di + 2] = clamp255(b / a);
          out.data[di + 3] = clamp255(a);
        }
      }
    }
  }
  return out;
}

export function bilinearSample(src: Raster, x: number, y: number, out: [number, number, number, number]): void {
  const sw = src.width;
  const sh = src.height;
  const cx = clamp(x, 0, sw - 1);
  const cy = clamp(y, 0, sh - 1);
  const x0 = Math.floor(cx);
  const y0 = Math.floor(cy);
  const x1 = Math.min(sw - 1, x0 + 1);
  const y1 = Math.min(sh - 1, y0 + 1);
  const fx = cx - x0;
  const fy = cy - y0;
  const d = src.data;
  const i00 = (y0 * sw + x0) * 4;
  const i10 = (y0 * sw + x1) * 4;
  const i01 = (y1 * sw + x0) * 4;
  const i11 = (y1 * sw + x1) * 4;
  for (let c = 0; c < 4; c++) {
    const top = d[i00 + c] * (1 - fx) + d[i10 + c] * fx;
    const bot = d[i01 + c] * (1 - fx) + d[i11 + c] * fx;
    out[c] = top * (1 - fy) + bot * fy;
  }
}

// ---------------------------------------------------------------------------
// Geometry
// ---------------------------------------------------------------------------

export function cropRaster(src: Raster, x: number, y: number, w: number, h: number): Raster {
  const out = createRaster(Math.max(1, Math.round(w)), Math.max(1, Math.round(h)));
  const ox = Math.round(x);
  const oy = Math.round(y);
  for (let dy = 0; dy < out.height; dy++) {
    const sy = oy + dy;
    if (sy < 0 || sy >= src.height) continue;
    for (let dx = 0; dx < out.width; dx++) {
      const sx = ox + dx;
      if (sx < 0 || sx >= src.width) continue;
      const si = (sy * src.width + sx) * 4;
      const di = (dy * out.width + dx) * 4;
      out.data[di] = src.data[si];
      out.data[di + 1] = src.data[si + 1];
      out.data[di + 2] = src.data[si + 2];
      out.data[di + 3] = src.data[si + 3];
    }
  }
  return out;
}

/** Rotate clockwise by 90, 180 or 270 degrees. */
export function rotate90Raster(src: Raster, degrees: 0 | 90 | 180 | 270): Raster {
  const { width: w, height: h, data } = src;
  if (degrees === 0) return cloneRaster(src);
  if (degrees === 180) {
    const out = createRaster(w, h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const si = (y * w + x) * 4;
        const di = ((h - 1 - y) * w + (w - 1 - x)) * 4;
        out.data[di] = data[si];
        out.data[di + 1] = data[si + 1];
        out.data[di + 2] = data[si + 2];
        out.data[di + 3] = data[si + 3];
      }
    }
    return out;
  }
  if (degrees === 90) {
    const out = createRaster(h, w);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const si = (y * w + x) * 4;
        const nx = h - 1 - y;
        const ny = x;
        const di = (ny * h + nx) * 4;
        out.data[di] = data[si];
        out.data[di + 1] = data[si + 1];
        out.data[di + 2] = data[si + 2];
        out.data[di + 3] = data[si + 3];
      }
    }
    return out;
  }
  // 270 clockwise = 90 counter-clockwise.
  const out = createRaster(h, w);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const si = (y * w + x) * 4;
      const nx = y;
      const ny = w - 1 - x;
      const di = (ny * h + nx) * 4;
      out.data[di] = data[si];
      out.data[di + 1] = data[si + 1];
      out.data[di + 2] = data[si + 2];
      out.data[di + 3] = data[si + 3];
    }
  }
  return out;
}

export function flipRaster(src: Raster, flipH: boolean, flipV: boolean): Raster {
  if (!flipH && !flipV) return cloneRaster(src);
  const { width: w, height: h, data } = src;
  const out = createRaster(w, h);
  for (let y = 0; y < h; y++) {
    const sy = flipV ? h - 1 - y : y;
    for (let x = 0; x < w; x++) {
      const sx = flipH ? w - 1 - x : x;
      const si = (sy * w + sx) * 4;
      const di = (y * w + x) * 4;
      out.data[di] = data[si];
      out.data[di + 1] = data[si + 1];
      out.data[di + 2] = data[si + 2];
      out.data[di + 3] = data[si + 3];
    }
  }
  return out;
}

/** Rotate by an arbitrary angle (clockwise), expanding the canvas. */
export function rotateArbitraryRaster(src: Raster, angleDeg: number): Raster {
  if (Math.abs(angleDeg) < 1e-6) return cloneRaster(src);
  const rad = (angleDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const w = src.width;
  const h = src.height;
  const outW = Math.max(1, Math.ceil(Math.abs(cos) * w + Math.abs(sin) * h));
  const outH = Math.max(1, Math.ceil(Math.abs(sin) * w + Math.abs(cos) * h));
  const out = createRaster(outW, outH);
  const cx = (w - 1) / 2;
  const cy = (h - 1) / 2;
  const ocx = (outW - 1) / 2;
  const ocy = (outH - 1) / 2;
  const sample: [number, number, number, number] = [0, 0, 0, 0];
  for (let y = 0; y < outH; y++) {
    for (let x = 0; x < outW; x++) {
      const dx = x - ocx;
      const dy = y - ocy;
      // Inverse rotation (canvas y points down, positive angle is clockwise).
      const sx = cos * dx + sin * dy + cx;
      const sy = -sin * dx + cos * dy + cy;
      if (sx < -1 || sy < -1 || sx > w || sy > h) continue;
      bilinearSample(src, sx, sy, sample);
      const di = (y * outW + x) * 4;
      out.data[di] = clamp255(sample[0]);
      out.data[di + 1] = clamp255(sample[1]);
      out.data[di + 2] = clamp255(sample[2]);
      out.data[di + 3] = clamp255(sample[3]);
    }
  }
  return out;
}

export interface Bounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Bounding box of pixels with alpha above the threshold, padded and clamped. */
export function alphaBounds(raster: Raster, threshold = 1, pad = 0): Bounds {
  let minX = raster.width;
  let minY = raster.height;
  let maxX = -1;
  let maxY = -1;
  const { width: w, height: h, data } = raster;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (data[(y * w + x) * 4 + 3] >= threshold) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) return { x: 0, y: 0, width: w, height: h };
  const x = clamp(minX - pad, 0, w - 1);
  const y = clamp(minY - pad, 0, h - 1);
  const x2 = clamp(maxX + pad + 1, 1, w);
  const y2 = clamp(maxY + pad + 1, 1, h);
  return { x, y, width: x2 - x, height: y2 - y };
}

// ---------------------------------------------------------------------------
// Blur primitives (float channels)
// ---------------------------------------------------------------------------

function boxesForGauss(sigma: number, n: number): number[] {
  const wIdeal = Math.sqrt((12 * sigma * sigma) / n + 1);
  let wl = Math.floor(wIdeal);
  if (wl % 2 === 0) wl--;
  const wu = wl + 2;
  const mIdeal = (12 * sigma * sigma - n * wl * wl - 4 * n * wl - 3 * n) / (-4 * wl - 4);
  const m = Math.round(mIdeal);
  const sizes: number[] = [];
  for (let i = 0; i < n; i++) sizes.push(i < m ? wl : wu);
  return sizes;
}

function boxBlurH(src: Float32Array, dst: Float32Array, w: number, h: number, radius: number): void {
  if (radius < 1) {
    dst.set(src);
    return;
  }
  const win = radius * 2 + 1;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let acc = src[row] * (radius + 1);
    for (let x = 1; x <= radius; x++) acc += src[row + clamp(x, 0, w - 1)];
    for (let x = 0; x < w; x++) {
      dst[row + x] = acc / win;
      const add = src[row + clamp(x + radius + 1, 0, w - 1)];
      const sub = src[row + clamp(x - radius, 0, w - 1)];
      acc += add - sub;
    }
  }
}

function boxBlurV(src: Float32Array, dst: Float32Array, w: number, h: number, radius: number): void {
  if (radius < 1) {
    dst.set(src);
    return;
  }
  const win = radius * 2 + 1;
  for (let x = 0; x < w; x++) {
    let acc = src[x] * (radius + 1);
    for (let y = 1; y <= radius; y++) acc += src[clamp(y, 0, h - 1) * w + x];
    for (let y = 0; y < h; y++) {
      dst[y * w + x] = acc / win;
      const add = src[clamp(y + radius + 1, 0, h - 1) * w + x];
      const sub = src[clamp(y - radius, 0, h - 1) * w + x];
      acc += add - sub;
    }
  }
}

/** Approximate Gaussian blur using three box passes. Returns the input when sigma is tiny. */
export function gaussianBlurChannel(src: Float32Array, w: number, h: number, sigma: number): Float32Array {
  if (sigma < 0.05) return new Float32Array(src);
  const sizes = boxesForGauss(sigma, 3);
  let a = new Float32Array(src);
  let b = new Float32Array(src.length);
  for (const size of sizes) {
    const radius = Math.max(0, Math.floor((size - 1) / 2));
    boxBlurH(a, b, w, h, radius);
    boxBlurV(b, a, w, h, radius);
  }
  b = a;
  return b;
}

/** Sliding-window box blur, exposed for exact morphology helpers. */
export function boxBlurChannel(src: Float32Array, w: number, h: number, radius: number): Float32Array {
  const a = new Float32Array(src);
  const b = new Float32Array(src.length);
  boxBlurH(a, b, w, h, radius);
  boxBlurV(b, a, w, h, radius);
  return a;
}

/** Extract one channel as Float32 (0..255). */
export function extractChannel(raster: Raster, channel: 0 | 1 | 2 | 3): Float32Array {
  const n = raster.width * raster.height;
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = raster.data[i * 4 + channel];
  return out;
}

/**
 * Fill the RGB of fully transparent pixels with the colours of nearby opaque
 * pixels. Prevents background colours from bleeding into edges when a model
 * resamples or blurs RGB without regard for alpha. Alpha is left untouched.
 */
export function bleedTransparentColors(raster: Raster, passes: number): void {
  const { width: w, height: h, data } = raster;
  const n = w * h;
  const filled = new Uint8Array(n);
  const r = new Float32Array(n);
  const g = new Float32Array(n);
  const b = new Float32Array(n);
  let unfilled = 0;
  for (let i = 0; i < n; i++) {
    r[i] = data[i * 4];
    g[i] = data[i * 4 + 1];
    b[i] = data[i * 4 + 2];
    if (data[i * 4 + 3] > 0) filled[i] = 1;
    else unfilled++;
  }
  const maxPasses = Math.max(1, Math.min(16, Math.round(passes)));
  for (let pass = 0; pass < maxPasses && unfilled > 0; pass++) {
    const nr = new Float32Array(r);
    const ng = new Float32Array(g);
    const nb = new Float32Array(b);
    const nf = new Uint8Array(filled);
    let changed = 0;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        if (filled[i]) continue;
        let sr = 0;
        let sg = 0;
        let sb = 0;
        let cnt = 0;
        for (let dy = -1; dy <= 1; dy++) {
          const yy = y + dy;
          if (yy < 0 || yy >= h) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const xx = x + dx;
            if (xx < 0 || xx >= w || (dx === 0 && dy === 0)) continue;
            const j = yy * w + xx;
            if (filled[j]) {
              sr += r[j];
              sg += g[j];
              sb += b[j];
              cnt++;
            }
          }
        }
        if (cnt > 0) {
          nr[i] = sr / cnt;
          ng[i] = sg / cnt;
          nb[i] = sb / cnt;
          nf[i] = 1;
          changed++;
        }
      }
    }
    r.set(nr);
    g.set(ng);
    b.set(nb);
    filled.set(nf);
    unfilled -= changed;
    if (changed === 0) break;
  }
  for (let i = 0; i < n; i++) {
    if (data[i * 4 + 3] === 0 && filled[i]) {
      data[i * 4] = clamp255(r[i]);
      data[i * 4 + 1] = clamp255(g[i]);
      data[i * 4 + 2] = clamp255(b[i]);
    }
  }
}
