import { alphaBounds, clamp, cropRaster, createRaster, gaussianBlurChannel, parseHexColor } from './raster';
import type { Raster } from './types';

export interface CompositeRuntimeOptions {
  background: 'transparent' | 'color' | 'gradient' | 'blur';
  color: string;
  gradientFrom: string;
  gradientTo: string;
  gradientAngle: number;
  bgBlur: number;
  shadowEnabled: boolean;
  shadowColor: string;
  shadowOpacity: number;
  shadowBlur: number;
  shadowOffsetX: number;
  shadowOffsetY: number;
  outlineEnabled: boolean;
  outlineWidth: number;
  outlineColor: string;
  autoPad: boolean;
  padExtra: number;
  trimTransparent: boolean;
  trimMargin: number;
}

/**
 * Compose the cutout over a background, with optional sticker outline and
 * drop shadow. Layer order: background -> shadow -> outline -> image.
 */
export function composeRaster(input: Raster, opts: CompositeRuntimeOptions): Raster {
  let src = input;
  if (opts.trimTransparent) {
    const b = alphaBounds(src, 1, Math.max(0, Math.round(opts.trimMargin)));
    if (b.width < src.width || b.height < src.height) {
      src = cropRaster(src, b.x, b.y, b.width, b.height);
    }
  }
  const sw = src.width;
  const sh = src.height;
  const shadowOn = opts.shadowEnabled;
  const outlineOn = opts.outlineEnabled && opts.outlineWidth > 0.01;
  let pad = 0;
  if (opts.autoPad) {
    pad += Math.max(0, Math.round(opts.padExtra));
    if (shadowOn) {
      pad += Math.ceil(opts.shadowBlur * 2.5 + Math.max(Math.abs(opts.shadowOffsetX), Math.abs(opts.shadowOffsetY)) + 2);
    }
    if (outlineOn) pad += Math.ceil(opts.outlineWidth + 2);
  }
  const W = sw + pad * 2;
  const H = sh + pad * 2;
  const n = W * H;
  const outR = new Float32Array(n);
  const outG = new Float32Array(n);
  const outB = new Float32Array(n);
  const outA = new Float32Array(n);

  // --- Background layer -----------------------------------------------------
  if (opts.background === 'color') {
    const [r, g, b, a] = parseHexColor(opts.color);
    const af = a / 255;
    for (let i = 0; i < n; i++) {
      outR[i] = r;
      outG[i] = g;
      outB[i] = b;
      outA[i] = af;
    }
  } else if (opts.background === 'gradient') {
    const [r1, g1, b1] = parseHexColor(opts.gradientFrom);
    const [r2, g2, b2] = parseHexColor(opts.gradientTo);
    const rad = (opts.gradientAngle * Math.PI) / 180;
    const dx = Math.cos(rad);
    const dy = Math.sin(rad);
    // Project each pixel on the direction vector over the full diagonal range.
    const half = (Math.abs(dx) * (W - 1) + Math.abs(dy) * (H - 1)) / 2 || 1;
    const cx = (W - 1) / 2;
    const cy = (H - 1) / 2;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const t = clamp(0.5 + ((x - cx) * dx + (y - cy) * dy) / (2 * half), 0, 1);
        const i = y * W + x;
        outR[i] = r1 + (r2 - r1) * t;
        outG[i] = g1 + (g2 - g1) * t;
        outB[i] = b1 + (b2 - b1) * t;
        outA[i] = 1;
      }
    }
  } else if (opts.background === 'blur') {
    const sigma = opts.bgBlur > 0.01 ? opts.bgBlur : Math.max(4, Math.max(sw, sh) * 0.02) * (W / Math.max(1, sw));
    const pr = new Float32Array(sw * sh);
    const pg = new Float32Array(sw * sh);
    const pb = new Float32Array(sw * sh);
    for (let i = 0; i < sw * sh; i++) {
      pr[i] = src.data[i * 4];
      pg[i] = src.data[i * 4 + 1];
      pb[i] = src.data[i * 4 + 2];
    }
    const br = gaussianBlurChannel(pr, sw, sh, sigma);
    const bg = gaussianBlurChannel(pg, sw, sh, sigma);
    const bb = gaussianBlurChannel(pb, sw, sh, sigma);
    for (let y = 0; y < sh; y++) {
      for (let x = 0; x < sw; x++) {
        const si = y * sw + x;
        const di = (y + pad) * W + (x + pad);
        outR[di] = br[si];
        outG[di] = bg[si];
        outB[di] = bb[si];
        outA[di] = 1;
      }
    }
  }

  // Float silhouette on the output canvas (used by shadow and outline).
  const needSilhouette = shadowOn || outlineOn;
  let sil: Float32Array | null = null;
  if (needSilhouette) {
    sil = new Float32Array(n);
    for (let y = 0; y < sh; y++) {
      for (let x = 0; x < sw; x++) {
        sil[(y + pad) * W + (x + pad)] = src.data[(y * sw + x) * 4 + 3] / 255;
      }
    }
  }

  // --- Shadow ---------------------------------------------------------------
  if (shadowOn && sil) {
    const ox = Math.round(opts.shadowOffsetX);
    const oy = Math.round(opts.shadowOffsetY);
    const shifted = new Float32Array(n);
    for (let y = 0; y < H; y++) {
      const sy = y - oy;
      if (sy < 0 || sy >= H) continue;
      for (let x = 0; x < W; x++) {
        const sx = x - ox;
        if (sx < 0 || sx >= W) continue;
        shifted[y * W + x] = sil[sy * W + sx];
      }
    }
    const blurred = gaussianBlurChannel(shifted, W, H, Math.max(0, opts.shadowBlur));
    const [sr, sg, sb] = parseHexColor(opts.shadowColor);
    const op = clamp(opts.shadowOpacity, 0, 1);
    for (let i = 0; i < n; i++) {
      const a = clamp(blurred[i], 0, 1) * op;
      if (a <= 0.0005) continue;
      const da = outA[i];
      const oa = a + da * (1 - a);
      if (oa <= 0) continue;
      const k = (da * (1 - a)) / oa;
      const own = a / oa;
      outR[i] = sr * own + outR[i] * k;
      outG[i] = sg * own + outG[i] * k;
      outB[i] = sb * own + outB[i] * k;
      outA[i] = oa;
    }
  }

  // --- Outline --------------------------------------------------------------
  if (outlineOn && sil) {
    const sigma = Math.max(0.6, opts.outlineWidth);
    const blurred = gaussianBlurChannel(sil, W, H, sigma);
    const t = 0.158655;
    const lo = t - 0.08;
    const hi = t + 0.08;
    const [or, og, ob] = parseHexColor(opts.outlineColor);
    for (let i = 0; i < n; i++) {
      const a = clamp((blurred[i] - lo) / (hi - lo), 0, 1);
      if (a <= 0.0005) continue;
      const da = outA[i];
      const oa = a + da * (1 - a);
      if (oa <= 0) continue;
      const k = (da * (1 - a)) / oa;
      const own = a / oa;
      outR[i] = or * own + outR[i] * k;
      outG[i] = og * own + outG[i] * k;
      outB[i] = ob * own + outB[i] * k;
      outA[i] = oa;
    }
  }

  // --- Main image -----------------------------------------------------------
  for (let y = 0; y < sh; y++) {
    for (let x = 0; x < sw; x++) {
      const si = (y * sw + x) * 4;
      const a = src.data[si + 3] / 255;
      if (a <= 0) continue;
      const i = (y + pad) * W + (x + pad);
      const da = outA[i];
      const oa = a + da * (1 - a);
      if (oa <= 0) continue;
      const own = a / oa;
      const k = (da * (1 - a)) / oa;
      outR[i] = src.data[si] * own + outR[i] * k;
      outG[i] = src.data[si + 1] * own + outG[i] * k;
      outB[i] = src.data[si + 2] * own + outB[i] * k;
      outA[i] = oa;
    }
  }

  const out = createRaster(W, H);
  for (let i = 0; i < n; i++) {
    out.data[i * 4] = clamp(outR[i], 0, 255);
    out.data[i * 4 + 1] = clamp(outG[i], 0, 255);
    out.data[i * 4 + 2] = clamp(outB[i], 0, 255);
    out.data[i * 4 + 3] = clamp(outA[i] * 255, 0, 255);
  }
  return out;
}
