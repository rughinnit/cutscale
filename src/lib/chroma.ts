// Native chroma keyer: screen-ratio or CbCr-distance key, luminance-preserving
// despill, matte cleanup. Runs on the main thread and supplies coarse hints
// to the CorridorKey neural keyer.

import { removeSmallIslands } from './alpha';
import { clamp, gaussianBlurChannel, parseHexColor } from './raster';
import type { ChromaAlgorithm, ChromaKeyOptions, Raster, SpillChannelPref } from './types';

export type Rgb255 = [number, number, number];

export function keyRgb(hex: string): Rgb255 {
  const [r, g, b] = parseHexColor(hex);
  return [r, g, b];
}

export function dominantChannel(key: Rgb255): 0 | 1 | 2 {
  if (key[1] >= key[0] && key[1] >= key[2]) return 1;
  if (key[0] >= key[2]) return 0;
  return 2;
}

export function resolveSpillChannel(pref: SpillChannelPref, key: Rgb255): 0 | 1 | 2 {
  if (pref === 'red') return 0;
  if (pref === 'green') return 1;
  if (pref === 'blue') return 2;
  return dominantChannel(key);
}

function smoothstep(e0: number, e1: number, x: number): number {
  const d = e1 - e0;
  if (d <= 1e-9) return x >= e1 ? 1 : 0;
  const t = clamp((x - e0) / d, 0, 1);
  return t * t * (3 - 2 * t);
}

export interface ChromaAlphaParams {
  key: Rgb255;
  algorithm: ChromaAlgorithm;
  tolerance: number;
  softness: number;
}

const CHROMA_DIST_SCALE = 0.5;

/**
 * Compute a 0..1 foreground alpha for every pixel.
 *
 * ratio: key-channel dominance relative to the other two channels, divided by
 *   the same ratio measured on the key colour. Brightness-invariant, so shadows
 *   on the screen key out as well as lit areas.
 * chroma: CbCr distance from the key colour. Works for any key colour,
 *   including ones without a single dominant channel.
 */
export function computeChromaAlpha(rgba: Uint8ClampedArray, n: number, params: ChromaAlphaParams): Float32Array {
  const alpha = new Float32Array(n);
  const tol = clamp(params.tolerance, 0, 0.95);
  const soft = clamp(params.softness, 0.005, 0.95);
  const key = params.key;
  const keyMax = Math.max(key[0], key[1], key[2]);

  if (params.algorithm === 'ratio') {
    const d = dominantChannel(key);
    const o1 = (d + 1) % 3;
    const o2 = (d + 2) % 3;
    const keyRatio = (key[d] - Math.max(key[o1], key[o2])) / Math.max(keyMax, 1);
    if (keyRatio > 0.02) {
      const t1 = 1 - tol;
      const t0 = Math.max(0, t1 - soft);
      for (let i = 0; i < n; i++) {
        const pd = rgba[i * 4 + d];
        const pm = Math.max(rgba[i * 4 + o1], rgba[i * 4 + o2]);
        // Dominance ratio of this pixel divided by the key colour's own ratio:
        // 1 means "as dominated by the key channel as the screen itself".
        const keyness = pd <= 1e-3 ? 0 : clamp((pd - pm) / pd / keyRatio, 0, 1);
        alpha[i] = 1 - smoothstep(t0, t1, keyness);
      }
      return alpha;
    }
  }

  // chroma-distance (also the fallback when the key colour has no dominant channel)
  const kr = key[0] / 255;
  const kg = key[1] / 255;
  const kb = key[2] / 255;
  const kCb = -0.114572 * kr - 0.385428 * kg + 0.5 * kb;
  const kCr = 0.5 * kr - 0.454153 * kg - 0.045847 * kb;
  const tolD = tol * CHROMA_DIST_SCALE;
  const softD = soft * CHROMA_DIST_SCALE;
  for (let i = 0; i < n; i++) {
    const r = rgba[i * 4] / 255;
    const g = rgba[i * 4 + 1] / 255;
    const b = rgba[i * 4 + 2] / 255;
    const cb = -0.114572 * r - 0.385428 * g + 0.5 * b;
    const cr = 0.5 * r - 0.454153 * g - 0.045847 * b;
    const dist = Math.hypot(cb - kCb, cr - kCr);
    alpha[i] = smoothstep(tolD, tolD + softD, dist);
  }
  return alpha;
}

/** Luminance-preserving despill: redistributes the screen-channel excess to the other channels. */
export function despillInPlace(data: Uint8ClampedArray, n: number, channel: 0 | 1 | 2, strength: number): void {
  const s = clamp(strength, 0, 1);
  if (s <= 0.001) return;
  const o1 = (channel + 1) % 3;
  const o2 = (channel + 2) % 3;
  const add = 0.5 * s;
  for (let i = 0; i < n; i++) {
    const base = i * 4;
    const sv = data[base + channel];
    const a = data[base + o1];
    const b = data[base + o2];
    const spill = sv - (a + b) / 2;
    if (spill <= 0) continue;
    data[base + channel] = sv - spill * s;
    data[base + o1] = a + spill * add;
    data[base + o2] = b + spill * add;
  }
}

export interface KeyAlphaPostOptions {
  /** Positive erodes the matte, negative grows it (approximate, px). */
  choke?: number;
  /** Gaussian sigma applied to the alpha (px). */
  feather?: number;
  /** Remove foreground islands smaller than this many pixels. */
  despeckle?: number;
  /** Fill background holes smaller than this many pixels. */
  fillHoles?: number;
  /** Multiply with an existing alpha channel. */
  preserveAlpha?: boolean;
  /** Existing RGBA data, required when preserveAlpha is true. */
  sourceRgba?: Uint8ClampedArray;
}

/** Shared matte cleanup for the chroma keyers (erode/grow, feather, islands, holes). */
export function postProcessKeyAlpha(alpha: Float32Array, w: number, h: number, opts: KeyAlphaPostOptions): Float32Array {
  const n = w * h;
  let a: Float32Array = new Float32Array(alpha);

  const choke = clamp(opts.choke ?? 0, -32, 32);
  if (Math.abs(choke) > 0.01) {
    const sigma = Math.max(0.8, Math.abs(choke));
    const blurred = gaussianBlurChannel(a, w, h, sigma);
    // Positive choke erodes the foreground: keep only pixels that are solidly
    // above the mid-line; negative choke grows it: keep faint coverage.
    const t = choke > 0 ? 0.841345 : 0.158655;
    const lo = t - 0.12;
    const hi = t + 0.12;
    for (let i = 0; i < n; i++) a[i] = clamp((blurred[i] - lo) / (hi - lo), 0, 1);
  }

  const feather = clamp(opts.feather ?? 0, 0, 128);
  if (feather > 0.01) a = gaussianBlurChannel(a, w, h, feather);

  const despeckle = Math.round(opts.despeckle ?? 0);
  if (despeckle > 0) removeSmallIslands(a, w, h, despeckle);

  const fillHoles = Math.round(opts.fillHoles ?? 0);
  if (fillHoles > 0) {
    const holes = new Float32Array(n);
    for (let i = 0; i < n; i++) holes[i] = a[i] < 0.5 ? 1 : 0;
    removeSmallIslands(holes, w, h, fillHoles);
    for (let i = 0; i < n; i++) if (holes[i] === 0 && a[i] < 0.5) a[i] = 1;
  }

  if (opts.preserveAlpha && opts.sourceRgba) {
    const src = opts.sourceRgba;
    for (let i = 0; i < n; i++) a[i] *= src[i * 4 + 3] / 255;
  }
  return a;
}

/** Full native chroma-key step: key, clean the matte, despill, write alpha. */
export function chromaKeyRaster(source: Raster, opts: ChromaKeyOptions): Raster {
  const w = source.width;
  const h = source.height;
  const n = w * h;
  const key = keyRgb(opts.keyColor);
  const raw = computeChromaAlpha(source.data, n, {
    key,
    algorithm: opts.algorithm,
    tolerance: opts.tolerance,
    softness: opts.softness,
  });
  const alpha = postProcessKeyAlpha(raw, w, h, {
    choke: opts.choke,
    feather: opts.feather,
    despeckle: opts.despeckle,
    fillHoles: opts.fillHoles,
    preserveAlpha: opts.preserveAlpha,
    sourceRgba: source.data,
  });
  const data = new Uint8ClampedArray(source.data);
  despillInPlace(data, n, resolveSpillChannel(opts.spillChannel, key), opts.despill);
  for (let i = 0; i < n; i++) data[i * 4 + 3] = Math.round(clamp(alpha[i], 0, 1) * 255);
  return { width: w, height: h, data };
}

/** Coarse 0..1 hint matte for the CorridorKey step, using the ratio keyer. */
export function chromaHintAlpha(raster: Raster, key: Rgb255, tolerance: number, softness: number): Float32Array {
  return computeChromaAlpha(raster.data, raster.width * raster.height, {
    key,
    algorithm: 'ratio',
    tolerance,
    softness,
  });
}
