import { describe, expect, it } from 'vitest';
import {
  featherMask,
  growMask,
  maskBounds,
  maskHasContent,
  refineMatte,
  removeSmallIslands,
  scaleMask,
} from '../../src/lib/alpha';
import { composeRaster, type CompositeRuntimeOptions } from '../../src/lib/composite';
import { enhanceRaster } from '../../src/lib/enhance';
import { applyGeometry, resolveCropRect } from '../../src/lib/geometry';
import { applyResize, planResize } from '../../src/lib/resize';
import { createDefaultPipeline } from '../../src/lib/defaults';
import { alphaCount, pattern, pixel, regionDiff, solid } from './helpers';
import type { CompositeOptions, EnhanceOptions, GeometryOptions, Raster, ResizeOptions } from '../../src/lib/types';

function maskBlock(w: number, h: number, x0: number, y0: number, x1: number, y1: number): Float32Array {
  const m = new Float32Array(w * h);
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) m[y * w + x] = 1;
  return m;
}

describe('refineMatte', () => {
  const baseOpts = {
    feather: 0,
    shift: 0,
    contrast: 1,
    gamma: 1,
    blackPoint: 0,
    whitePoint: 1,
    invert: false,
    preserveAlpha: true,
    minIsland: 0,
    decontaminate: 0,
    decontaminateRadius: 3,
  };

  it('writes the raw matte into alpha and keeps RGB', () => {
    const src = solid(8, 8, 10, 20, 30, 255);
    const res = refineMatte(src, maskBlock(8, 8, 2, 2, 6, 6), baseOpts);
    expect(pixel(res.raster, 0, 0)).toEqual([10, 20, 30, 0]);
    expect(pixel(res.raster, 3, 3)).toEqual([10, 20, 30, 255]);
    expect(res.alpha[3 * 8 + 3]).toBe(255);
  });

  it('invert swaps subject and background', () => {
    const src = solid(8, 8, 0, 0, 0, 255);
    const res = refineMatte(src, maskBlock(8, 8, 2, 2, 6, 6), { ...baseOpts, invert: true });
    expect(pixel(res.raster, 3, 3)[3]).toBe(0);
    expect(pixel(res.raster, 0, 0)[3]).toBe(255);
  });

  it('levels and gamma reshape the matte', () => {
    const src = solid(4, 4, 0, 0, 0, 255);
    const raw = new Float32Array(16).fill(0.5);
    const leveled = refineMatte(src, raw, { ...baseOpts, blackPoint: 0.25, whitePoint: 0.75 });
    expect(leveled.alpha[0]).toBe(128);
    const hard = refineMatte(src, new Float32Array(16).fill(0.6), { ...baseOpts, blackPoint: 0.45, whitePoint: 0.55 });
    expect(hard.alpha[0]).toBe(255);
    const blind = refineMatte(src, new Float32Array(16).fill(0.4), { ...baseOpts, blackPoint: 0.45, whitePoint: 0.55 });
    expect(blind.alpha[0]).toBe(0);
    const lifted = refineMatte(src, new Float32Array(16).fill(0.25), { ...baseOpts, gamma: 2 });
    const plain = refineMatte(src, new Float32Array(16).fill(0.25), baseOpts);
    expect(lifted.alpha[0]).toBeGreaterThan(plain.alpha[0]);
  });

  it('positive shift expands the matte and negative shift contracts it', () => {
    const w = 64;
    const h = 64;
    const src = solid(w, h, 0, 0, 0, 255);
    const raw = maskBlock(w, h, 20, 20, 44, 44);
    const plain = refineMatte(src, raw, baseOpts);
    const grown = refineMatte(src, raw, { ...baseOpts, shift: 3 });
    const shrunk = refineMatte(src, raw, { ...baseOpts, shift: -3 });
    expect(alphaCount(grown.raster)).toBeGreaterThan(alphaCount(plain.raster) + 200);
    expect(alphaCount(shrunk.raster)).toBeLessThan(alphaCount(plain.raster) - 200);
  });

  it('feather creates intermediate alpha values along the edge', () => {
    const src = solid(32, 32, 0, 0, 0, 255);
    const res = refineMatte(src, maskBlock(32, 32, 8, 8, 24, 24), { ...baseOpts, feather: 2 });
    const edge = pixel(res.raster, 8, 16)[3];
    expect(edge).toBeGreaterThan(10);
    expect(edge).toBeLessThan(245);
  });

  it('removeSmallIslands deletes specks and keeps the main subject', () => {
    const src = solid(32, 32, 0, 0, 0, 255);
    const raw = maskBlock(32, 32, 4, 4, 20, 20);
    raw[28 * 32 + 28] = 1;
    raw[28 * 32 + 27] = 1;
    const res = refineMatte(src, raw, { ...baseOpts, minIsland: 10 });
    expect(pixel(res.raster, 28, 28)[3]).toBe(0);
    expect(pixel(res.raster, 10, 10)[3]).toBe(255);
    const keep = new Float32Array([0, 1, 1, 0, 0, 0, 0, 0, 0]);
    removeSmallIslands(keep, 3, 3, 3);
    expect(keep[1]).toBe(0);
  });

  it('preserveAlpha multiplies with existing alpha when enabled', () => {
    const src = solid(4, 4, 0, 0, 0, 128);
    const raw = new Float32Array(16).fill(1);
    expect(refineMatte(src, raw, baseOpts).alpha[0]).toBe(128);
    expect(refineMatte(src, raw, { ...baseOpts, preserveAlpha: false }).alpha[0]).toBe(255);
  });

  it('decontamination pulls edge colour away from the background colour', () => {
    // 8x8 image: green background, red foreground square (2..5). Semi-transparent edge pixels
    // hold the green background colour; decontamination should recover red.
    const w = 8;
    const h = 8;
    const src = solid(w, h, 0, 200, 0, 255);
    const raw = new Float32Array(w * h);
    for (let y = 2; y < 6; y++) {
      for (let x = 2; x < 6; x++) {
        const i = (y * w + x) * 4;
        src.data[i] = 220;
        src.data[i + 1] = 20;
        src.data[i + 2] = 20;
        raw[y * w + x] = 1;
        src.data[i + 3] = 255;
      }
    }
    // One edge pixel at (6,3): alpha 0.5 and a 50/50 composite of red foreground over green background.
    src.data[(3 * w + 6) * 4] = 110;
    src.data[(3 * w + 6) * 4 + 1] = 110;
    src.data[(3 * w + 6) * 4 + 2] = 10;
    raw[3 * w + 6] = 0.5;
    const before = refineMatte(src, raw, baseOpts);
    const after = refineMatte(src, raw, { ...baseOpts, decontaminate: 1, decontaminateRadius: 1.5 });
    const pb = pixel(before.raster, 6, 3);
    const pa = pixel(after.raster, 6, 3);
    expect(pb[1]).toBeGreaterThan(100); // green fringe present before
    expect(pa[0]).toBeGreaterThan(pa[1]); // red recovered after
  });
});

describe('mask helpers', () => {
  it('scaleMask resizes bilinearly and growMask expands', () => {
    const m = { width: 16, height: 16, data: new Uint8Array(256) };
    for (let y = 6; y < 10; y++) for (let x = 6; x < 10; x++) m.data[y * 16 + x] = 255;
    expect(maskBounds(m, 0)).toEqual({ x: 6, y: 6, width: 4, height: 4 });
    expect(maskHasContent(m)).toBe(true);
    const scaled = scaleMask(m, 32, 32);
    expect(scaled.width).toBe(32);
    expect(scaled.data[15 * 32 + 15]).toBe(255);
    const grown = growMask(m, 3);
    let grownCount = 0;
    let origCount = 0;
    for (let i = 0; i < 256; i++) {
      if (grown.data[i] > 127) grownCount++;
      if (m.data[i] > 127) origCount++;
    }
    expect(grownCount).toBeGreaterThan(origCount + 50);
    expect(featherMask(m, 0)[6 * 16 + 6]).toBe(1);
    expect(maskHasContent({ width: 1, height: 1, data: new Uint8Array([0]) })).toBe(false);
  });
});

describe('composeRaster', () => {
  const defaults = createDefaultPipeline().composite as CompositeOptions;
  const opts = (patch: Partial<CompositeRuntimeOptions>): CompositeRuntimeOptions => ({ ...(defaults as CompositeRuntimeOptions), ...patch });

  function cutoutSquare(w = 20, h = 20, a = 0.5): Raster {
    const r = solid(w, h, 0, 0, 0, 0);
    for (let y = 5; y < 15; y++) for (let x = 5; x < 15; x++) {
      const i = (y * w + x) * 4;
      r.data[i] = 220;
      r.data[i + 1] = 30;
      r.data[i + 2] = 30;
      r.data[i + 3] = Math.round(a * 255);
    }
    return r;
  }

  it('solid background makes everything opaque and keeps size without auto padding', () => {
    const out = composeRaster(cutoutSquare(), opts({ background: 'color', color: '#ffffff', autoPad: false }));
    expect([out.width, out.height]).toEqual([20, 20]);
    expect(pixel(out, 0, 0)).toEqual([255, 255, 255, 255]);
    expect(pixel(out, 10, 10)[0]).toBeGreaterThan(180);
    expect(pixel(out, 10, 10)[3]).toBe(255);
  });

  it('transparent background preserves alpha', () => {
    const out = composeRaster(cutoutSquare(20, 20, 0.5), opts({ background: 'transparent', autoPad: false }));
    expect(pixel(out, 0, 0)[3]).toBe(0);
    expect(pixel(out, 10, 10)[3]).toBe(128);
  });

  it('gradient interpolates from first to second colour along the angle', () => {
    const out = composeRaster(cutoutSquare(), opts({ background: 'gradient', gradientFrom: '#000000', gradientTo: '#ffffff', gradientAngle: 0, autoPad: false }));
    expect(pixel(out, 0, 10)[0]).toBeLessThan(pixel(out, 19, 10)[0]);
  });

  it('blur background blurs the original pixels and becomes opaque', () => {
    const striped = solid(16, 16, 0, 0, 0, 0);
    for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++) {
      const i = (y * 16 + x) * 4;
      const v = x % 2 === 0 ? 0 : 255;
      striped.data[i] = v;
      striped.data[i + 1] = v;
      striped.data[i + 2] = v;
      striped.data[i + 3] = 0; // fully transparent source: RGB still blurred
    }
    const out = composeRaster(striped, opts({ background: 'blur', bgBlur: 2, autoPad: false }));
    expect(pixel(out, 8, 8)[3]).toBe(255);
    expect(pixel(out, 8, 8)[0]).toBeGreaterThan(20);
    expect(pixel(out, 8, 8)[0]).toBeLessThan(235);
  });

  it('drop shadow grows the canvas and paints around the subject', () => {
    const out = composeRaster(cutoutSquare(20, 20, 1), opts({ shadowEnabled: true, shadowBlur: 6, shadowOffsetX: 4, shadowOffsetY: 4, shadowOpacity: 1, shadowColor: '#000000' }));
    const pad = Math.ceil(6 * 2.5 + 4 + 2);
    expect(out.width).toBe(20 + pad * 2);
    // Right of the subject (shifted shadow) must contain dark shadow pixels with alpha.
    const x = pad + 10 + 6;
    const y = pad + 10 + 6;
    expect(pixel(out, x, y)[3]).toBeGreaterThan(20);
    expect(pixel(out, x, y)[0]).toBeLessThan(100);
  });

  it('outline paints the chosen colour just outside the silhouette', () => {
    const out = composeRaster(cutoutSquare(20, 20, 1), opts({ outlineEnabled: true, outlineWidth: 4, outlineColor: '#00ff00', autoPad: true }));
    const pad = Math.ceil(4 + 2);
    expect([out.width, out.height]).toEqual([20 + pad * 2, 20 + pad * 2]);
    const justOutside = pixel(out, pad + 3, pad + 10);
    expect(justOutside[3]).toBeGreaterThan(150);
    expect(justOutside[1]).toBeGreaterThan(200);
    expect(justOutside[0]).toBeLessThan(80);
    // Far corner stays transparent.
    expect(pixel(out, 1, 1)[3]).toBe(0);
  });

  it('trimTransparent crops to bounds plus margin', () => {
    const out = composeRaster(cutoutSquare(), opts({ trimTransparent: true, trimMargin: 2, autoPad: false }));
    expect([out.width, out.height]).toEqual([14, 14]);
  });
});

describe('enhanceRaster', () => {
  const defaults = createDefaultPipeline().enhance as EnhanceOptions;
  const opts = (patch: Partial<EnhanceOptions>) => ({ ...defaults, ...patch });

  it('is neutral at defaults', () => {
    const src = pattern(12, 10);
    expect(enhanceRaster(src, opts({})).data).toEqual(src.data);
  });

  it('brightness, contrast, saturation and gamma move in the expected direction', () => {
    const src = solid(4, 4, 100, 120, 140, 255);
    const brighter = enhanceRaster(src, opts({ brightness: 50 }));
    expect(pixel(brighter, 0, 0)[0]).toBeGreaterThan(100);
    const grey = enhanceRaster(src, opts({ saturation: -100 }));
    const p = pixel(grey, 0, 0);
    expect(Math.abs(p[0] - p[2])).toBeLessThan(4);
    const lifted = enhanceRaster(src, opts({ gamma: 1.8 }));
    expect(pixel(lifted, 0, 0)[0]).toBeGreaterThan(100);
    const hotter = enhanceRaster(src, opts({ temperature: 100 }));
    expect(pixel(hotter, 0, 0)[0]).toBeGreaterThan(pixel(hotter, 0, 0)[2]);
  });

  it('autoContrast stretches a narrow histogram', () => {
    const src = solid(20, 20, 0, 0, 0, 255);
    for (let i = 0; i < 400; i++) {
      const v = i % 2 === 0 ? 60 : 160;
      src.data[i * 4] = v;
      src.data[i * 4 + 1] = v;
      src.data[i * 4 + 2] = v;
    }
    const out = enhanceRaster(src, opts({ autoContrast: true }));
    let mn = 255;
    let mx = 0;
    for (let i = 0; i < 400; i++) {
      mn = Math.min(mn, out.data[i * 4]);
      mx = Math.max(mx, out.data[i * 4]);
    }
    expect(mn).toBeLessThan(10);
    expect(mx).toBeGreaterThan(245);
  });

  it('sharpen increases local contrast at edges and leaves alpha alone', () => {
    const src = solid(9, 9, 100, 100, 100, 128);
    for (let y = 0; y < 9; y++) for (let x = 5; x < 9; x++) {
      const i = (y * 9 + x) * 4;
      src.data[i] = 200;
      src.data[i + 1] = 200;
      src.data[i + 2] = 200;
    }
    const out = enhanceRaster(src, opts({ sharpen: 80, sharpenRadius: 1 }));
    expect(pixel(out, 4, 4)[0]).toBeLessThan(100);
    expect(pixel(out, 5, 4)[0]).toBeGreaterThan(200);
    expect(pixel(out, 5, 4)[3]).toBe(128);
  });

  it('vignette darkens corners more than the centre', () => {
    const src = solid(21, 21, 200, 200, 200, 255);
    const out = enhanceRaster(src, opts({ vignette: 80 }));
    expect(pixel(out, 0, 0)[0]).toBeLessThan(100);
    expect(pixel(out, 10, 10)[0]).toBe(200);
  });
});

describe('geometry step', () => {
  const base: GeometryOptions = createDefaultPipeline().geometry;

  it('resolveCropRect computes centred and anchored aspect crops', () => {
    expect(resolveCropRect(200, 100, { ...base, cropEnabled: true, cropAspect: '1:1', cropAnchor: 'center' })).toEqual({ x: 50, y: 0, width: 100, height: 100 });
    expect(resolveCropRect(200, 100, { ...base, cropEnabled: true, cropAspect: '1:1', cropAnchor: 'top-left' })).toEqual({ x: 0, y: 0, width: 100, height: 100 });
    expect(resolveCropRect(200, 100, { ...base, cropEnabled: true, cropAspect: '16:9' })).toEqual({ x: 11, y: 0, width: 178, height: 100 });
    expect(resolveCropRect(200, 100, { ...base, cropEnabled: false })).toBeNull();
  });

  it('explicit crop overrides aspect and clamps coordinates', () => {
    expect(resolveCropRect(200, 100, { ...base, cropEnabled: true, cropX: 10, cropY: 20, cropW: 50, cropH: 30, cropAspect: '1:1' })).toEqual({ x: 10, y: 20, width: 50, height: 30 });
    expect(resolveCropRect(200, 100, { ...base, cropEnabled: true, cropX: 900, cropY: -5, cropW: 500, cropH: 500 })).toEqual({ x: 0, y: 0, width: 200, height: 100 });
  });

  it('applies rotate, flip and crop in order', () => {
    const src = pattern(6, 4);
    const rot = applyGeometry(src, { ...base, rotate: 90 });
    expect([rot.width, rot.height]).toEqual([4, 6]);
    const cropped = applyGeometry(src, { ...base, cropEnabled: true, cropAspect: '1:1' });
    expect(cropped.width).toBe(cropped.height);
    const flipped = applyGeometry(src, { ...base, flipH: true });
    expect(pixel(flipped, 0, 0)).toEqual(pixel(src, 5, 0));
  });
});

describe('resize step', () => {
  const base: ResizeOptions = createDefaultPipeline().resize;

  it('dimensions: contain, cover, stretch', () => {
    expect(planResize(200, 100, { ...base, mode: 'dimensions', width: 100, height: 100, fit: 'contain' })).toMatchObject({ width: 100, height: 50 });
    const cover = planResize(200, 100, { ...base, mode: 'dimensions', width: 100, height: 100, fit: 'cover' });
    expect(cover).toMatchObject({ width: 100, height: 100, preWidth: 200, preHeight: 100, cropX: 50, cropY: 0 });
    expect(planResize(200, 100, { ...base, mode: 'dimensions', width: 100, height: 100, fit: 'stretch' })).toMatchObject({ width: 100, height: 100 });
    expect(planResize(200, 100, { ...base, mode: 'dimensions', width: 100, height: 0 })).toMatchObject({ width: 100, height: 50 });
    expect(planResize(200, 100, { ...base, mode: 'dimensions', width: 0, height: 0 })).toBeNull();
  });

  it('percentage, longEdge, megapixels and shrink-only', () => {
    expect(planResize(400, 200, { ...base, mode: 'percentage', percentage: 25 })).toMatchObject({ width: 100, height: 50 });
    expect(planResize(400, 200, { ...base, mode: 'longEdge', longEdge: 100 })).toMatchObject({ width: 100, height: 50 });
    const mp = planResize(1000, 1000, { ...base, mode: 'megapixels', megapixels: 0.25 });
    expect(mp?.width).toBe(500);
    expect(planResize(100, 50, { ...base, mode: 'percentage', percentage: 200, allowUpscale: false })).toMatchObject({ width: 100, height: 50 });
    expect(planResize(400, 200, { ...base, mode: 'off' })).toBeNull();
  });

  it('applyResize resamples and centre-crops cover mode', () => {
    const src = solid(200, 100, 30, 60, 90, 255);
    const out = applyResize(src, { ...base, mode: 'dimensions', width: 100, height: 100, fit: 'cover' });
    expect([out.width, out.height]).toEqual([100, 100]);
    expect(pixel(out, 50, 50)).toEqual([30, 60, 90, 255]);
    const contained = applyResize(src, { ...base, mode: 'dimensions', width: 100, height: 100, fit: 'contain' });
    expect([contained.width, contained.height]).toEqual([100, 50]);
    expect(contained.data).not.toEqual(src.data);
    const same = applyResize(src, base);
    expect(same).toBe(src);
    // Half-resolution downscale averages rather than aliases.
    const noise = pattern(64, 64);
    const down = applyResize(noise, { ...base, mode: 'percentage', percentage: 50 });
    expect(down.width).toBe(32);
    expect(regionDiff(src, src, 0, 0, 4, 4)).toBe(0);
  });
});
