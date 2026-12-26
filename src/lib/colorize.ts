import { clamp, createRaster, resizeRaster } from './raster';
import { resizeFloatPlane } from './depthBlur';
import type { Raster } from './types';

// --- Colour space helpers (sRGB, D65) ---------------------------------------

export const SRGB_TO_LIN = (() => {
  const lut = new Float32Array(256);
  for (let i = 0; i < 256; i++) {
    const c = i / 255;
    lut[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  }
  return lut;
})();

export function linearToSrgb(c: number): number {
  const v = clamp(c, 0, 1);
  return v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055;
}

const XN = 0.95047;
const YN = 1.0;
const ZN = 1.08883;
const F_EPS = 216 / 24389;
const F_OFF = 16 / 116;

/** sRGB (0..255) to CIE Lab (D65). L in 0..100, a/b roughly -128..127. */
export function rgbToLab(r8: number, g8: number, b8: number): [number, number, number] {
  const rl = SRGB_TO_LIN[clamp(Math.round(r8), 0, 255)];
  const gl = SRGB_TO_LIN[clamp(Math.round(g8), 0, 255)];
  const bl = SRGB_TO_LIN[clamp(Math.round(b8), 0, 255)];
  const x = (0.4124564 * rl + 0.3575761 * gl + 0.1804375 * bl) / XN;
  const y = (0.2126729 * rl + 0.7151522 * gl + 0.072175 * bl) / YN;
  const z = (0.0193339 * rl + 0.119192 * gl + 0.9503041 * bl) / ZN;
  const fx = x > F_EPS ? Math.cbrt(x) : (24389 / 27) * x / 116 + F_OFF;
  const fy = y > F_EPS ? Math.cbrt(y) : (24389 / 27) * y / 116 + F_OFF;
  const fz = z > F_EPS ? Math.cbrt(z) : (24389 / 27) * z / 116 + F_OFF;
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

/** CIE Lab (D65) to sRGB floats 0..255. */
export function labToRgb(L: number, a: number, b: number): [number, number, number] {
  const fy = (L + 16) / 116;
  const fx = fy + a / 500;
  const fz = fy - b / 200;
  const x = (fx * fx * fx > F_EPS ? fx * fx * fx : (116 * fx - 16) / (24389 / 27)) * XN;
  const y = (L > 8 ? Math.pow((L + 16) / 116, 3) : L / (24389 / 27)) * YN;
  const z = (fz * fz * fz > F_EPS ? fz * fz * fz : (116 * fz - 16) / (24389 / 27)) * ZN;
  const rl = 3.2404542 * x - 1.5371385 * y - 0.4985314 * z;
  const gl = -0.969266 * x + 1.8760108 * y + 0.041556 * z;
  const bl = 0.0556434 * x - 0.2040259 * y + 1.0572252 * z;
  return [linearToSrgb(rl) * 255, linearToSrgb(gl) * 255, linearToSrgb(bl) * 255];
}

/** Lightness (CIE L*) of an sRGB pixel. */
export function lightnessOf(r8: number, g8: number, b8: number): number {
  const rl = SRGB_TO_LIN[clamp(Math.round(r8), 0, 255)];
  const gl = SRGB_TO_LIN[clamp(Math.round(g8), 0, 255)];
  const bl = SRGB_TO_LIN[clamp(Math.round(b8), 0, 255)];
  const y = 0.2126729 * rl + 0.7151522 * gl + 0.072175 * bl;
  const fy = y > F_EPS ? Math.cbrt(y) : (24389 / 27) * y / 116 + F_OFF;
  return 116 * fy - 16;
}

function smoothstep(e0: number, e1: number, x: number): number {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
}

/**
 * Build the 512x512 grey RGB image DDColor expects: the image's CIE L channel
 * with a = b = 0 converted back to sRGB, resampled to 512x512.
 */
export function buildColorizeGreyInput(raster: Raster, size = 512): { grey: Uint8ClampedArray; width: number; height: number } {
  const w = raster.width;
  const h = raster.height;
  const greyFull = createRaster(w, h);
  for (let i = 0; i < w * h; i++) {
    const L = lightnessOf(raster.data[i * 4], raster.data[i * 4 + 1], raster.data[i * 4 + 2]);
    const [r, g, b] = labToRgb(L, 0, 0);
    greyFull.data[i * 4] = r;
    greyFull.data[i * 4 + 1] = g;
    greyFull.data[i * 4 + 2] = b;
    greyFull.data[i * 4 + 3] = 255;
  }
  const resized = resizeRaster(greyFull, size, size, 'bilinear');
  return { grey: resized.data, width: resized.width, height: resized.height };
}

export interface ColorizeRuntimeOptions {
  colorScale: number;
  maxChroma: number;
  faintThreshold: number;
  saturation: number;
  blend: number;
}

/**
 * Merge predicted Lab a/b planes with the source image's lightness.
 * `ab` is interleaved [a0,b0,a1,b1,...] at abW x abH (normally 512x512).
 */
export function applyColorization(
  source: Raster,
  ab: Float32Array,
  abW: number,
  abH: number,
  opts: ColorizeRuntimeOptions,
): Raster {
  const w = source.width;
  const h = source.height;
  const n = w * h;
  const planeA = new Float32Array(abW * abH);
  const planeB = new Float32Array(abW * abH);
  for (let i = 0; i < abW * abH; i++) {
    planeA[i] = ab[i * 2];
    planeB[i] = ab[i * 2 + 1];
  }
  const aFull = resizeFloatPlane(planeA, abW, abH, w, h);
  const bFull = resizeFloatPlane(planeB, abW, abH, w, h);
  const scale = clamp(opts.colorScale, 0, 4) * clamp(opts.saturation, 0, 4);
  const maxChroma = Math.max(0, opts.maxChroma);
  const faint = Math.max(0, opts.faintThreshold);
  const blend = clamp(opts.blend, 0, 1);
  const out = createRaster(w, h);

  for (let i = 0; i < n; i++) {
    const sr = source.data[i * 4];
    const sg = source.data[i * 4 + 1];
    const sb = source.data[i * 4 + 2];
    const L = lightnessOf(sr, sg, sb);
    let a = aFull[i] * scale;
    let b = bFull[i] * scale;
    let chroma = Math.sqrt(a * a + b * b);
    if (maxChroma > 0 && chroma > 1e-4) {
      // Dark and very bright areas get a tighter chroma budget so they stay plausible.
      const cap = maxChroma * clamp(L / 50, 0.3, 1);
      if (chroma > cap) {
        const k = cap / chroma;
        a *= k;
        b *= k;
        chroma = cap;
      }
    }
    if (faint > 0 && chroma > 1e-4) {
      const fade = smoothstep(faint, faint * 2, chroma);
      a *= fade;
      b *= fade;
    }
    const [cr, cg, cb] = labToRgb(L, a, b);
    out.data[i * 4] = sr + (cr - sr) * blend;
    out.data[i * 4 + 1] = sg + (cg - sg) * blend;
    out.data[i * 4 + 2] = sb + (cb - sb) * blend;
    out.data[i * 4 + 3] = source.data[i * 4 + 3];
  }
  return out;
}
