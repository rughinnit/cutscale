import { describe, expect, it } from 'vitest';
import { bleedTransparentColors, createRaster, resizeRaster } from '../../src/lib/raster';
import { applyDepthBlur } from '../../src/lib/depthBlur';
import { applyColorization, buildColorizeGreyInput, labToRgb, rgbToLab } from '../../src/lib/colorize';
import {
  alignFace,
  buildScrfdInput,
  decodeScrfd,
  estimateSimilarity,
  invertAffine,
  mapDetections,
  pasteRestoredFace,
  warpAffineRaster,
  type Affine,
} from '../../src/lib/faces';
import { blendEraseOutput, buildEraseInputs, eraseWorkSize, planEraseRegion, prepareEraseMask } from '../../src/lib/inpaint';
import { planUpscale, upscaleRaster } from '../../src/lib/upscaleCore';
import { applyPreset, BUILTIN_PRESETS } from '../../src/lib/presets';
import { createDefaultPipeline, DEFAULT_RUNTIME, hasAiSteps, restorePipeline, restoreRuntime } from '../../src/lib/defaults';
import { STEP_IDS } from '../../src/lib/defaults';
import { pixel, solid, pattern } from './helpers';
import type { MaskRaster, Raster, UpscaleOptions } from '../../src/lib/types';

const upDefaults = (): UpscaleOptions => createDefaultPipeline().upscale;

describe('planUpscale', () => {
  it('plans 2x, 4x and two-pass 8x', () => {
    const o = upDefaults();
    const p2 = planUpscale(100, 80, { ...o, scale: 2 });
    expect(p2).toMatchObject({ passes: 1, outW: 200, outH: 160, capped: false });
    const p4 = planUpscale(100, 80, { ...o, scale: 4 });
    expect(p4).toMatchObject({ passes: 1, outW: 400, outH: 320 });
    const p8 = planUpscale(100, 80, { ...o, scale: 8, maxOutputEdge: 0, maxOutputMegapixels: 0 });
    expect(p8).toMatchObject({ passes: 2, outW: 800, outH: 640, midW: 200, midH: 160 });
  });

  it('applies edge and megapixel caps, or raises when policy is error', () => {
    const o = upDefaults();
    const capped = planUpscale(1000, 500, { ...o, scale: 4, maxOutputEdge: 2000, maxOutputMegapixels: 0 });
    expect(capped.capped).toBe(true);
    expect(capped.outW).toBe(2000);
    expect(capped.outH).toBe(1000);
    expect(capped.effectiveScale).toBeCloseTo(2, 5);
    expect(capped.message).toContain('capped');
    expect(() => planUpscale(1000, 500, { ...o, scale: 4, maxOutputEdge: 2000, oversizePolicy: 'error' })).toThrow(/exceeds the cap/);
    const mp = planUpscale(1000, 1000, { ...o, scale: 4, maxOutputEdge: 0, maxOutputMegapixels: 4 });
    expect(mp.outW).toBe(2000);
    expect(mp.effectiveScale).toBeCloseTo(2, 5);
  });
});

function nearest4xRunner(): (planes: Float32Array, w: number, h: number) => Promise<Float32Array> {
  return async (planes, w, h) => {
    const out = new Float32Array(3 * 16 * w * h);
    const ow = w * 4;
    const plane = w * h;
    for (let c = 0; c < 3; c++) {
      for (let y = 0; y < h * 4; y++) {
        const sy = Math.floor(y / 4);
        for (let x = 0; x < w * 4; x++) {
          const sx = Math.floor(x / 4);
          out[c * 16 * plane + y * ow + x] = planes[c * plane + sy * w + sx];
        }
      }
    }
    return out;
  };
}

describe('upscaleRaster', () => {
  const base = (): UpscaleOptions => ({
    ...upDefaults(),
    tileSize: 16,
    tilePad: 4,
    textureMix: 0,
    alphaUpsample: 'nearest',
    colorBleed: false,
    maxOutputEdge: 0,
    maxOutputMegapixels: 0,
  });

  it('4x with a fake model reproduces the exact source pixels per 4x block', async () => {
    const src = pattern(20, 12);
    const { raster: out, plan } = await upscaleRaster(src, { ...base(), scale: 4 }, nearest4xRunner());
    expect(plan.passes).toBe(1);
    expect([out.width, out.height]).toEqual([80, 48]);
    for (const [sx, sy] of [[0, 0], [3, 2], [15, 7], [16, 0], [19, 11], [8, 5]] as const) {
      const expected = pixel(src, sx, sy);
      for (const [k, j] of [[0, 0], [2, 1], [3, 3]] as const) {
        const got = pixel(out, sx * 4 + k, sy * 4 + j);
        expect(got).toEqual(expected);
      }
    }
  });

  it('2x downsamples the model grid to pairs of identical pixels', async () => {
    const src = pattern(10, 6);
    const { raster: out } = await upscaleRaster(src, { ...base(), scale: 2 }, nearest4xRunner());
    expect([out.width, out.height]).toEqual([20, 12]);
    for (const [tx, ty] of [[0, 0], [1, 0], [2, 1], [9, 5], [19, 11]] as const) {
      expect(pixel(out, tx, ty)).toEqual(pixel(src, Math.floor(tx / 2), Math.floor(ty / 2)));
    }
  });

  it('8x runs two passes and lands on the right pixels', async () => {
    const src = pattern(6, 4);
    const { raster: out, plan } = await upscaleRaster(src, { ...base(), scale: 8 }, nearest4xRunner());
    expect(plan.passes).toBe(2);
    expect([out.width, out.height]).toEqual([48, 32]);
    for (const [tx, ty] of [[0, 0], [7, 7], [8, 0], [47, 31], [23, 15]] as const) {
      expect(pixel(out, tx, ty)).toEqual(pixel(src, Math.floor(tx / 8), Math.floor(ty / 8)));
    }
  });

  it('textureMix blends toward a plain resample', async () => {
    const grad = createRaster(8, 8);
    for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) {
      const i = (y * 8 + x) * 4;
      grad.data[i] = x * 30;
      grad.data[i + 1] = y * 30;
      grad.data[i + 2] = 100;
      grad.data[i + 3] = 255;
    }
    const pure = await upscaleRaster(grad, { ...base(), scale: 4, textureMix: 0 }, nearest4xRunner());
    const mixed = await upscaleRaster(grad, { ...base(), scale: 4, textureMix: 1 }, nearest4xRunner());
    // With full texture mix the result is a bilinear resize of the gradient.
    const plain = resizeRaster(grad, 32, 32, 'bilinear');
    for (const [x, y] of [[10, 10], [17, 25]] as const) {
      const m = pixel(mixed.raster, x, y);
      const p = pixel(plain, x, y);
      expect(Math.abs(m[0] - p[0])).toBeLessThanOrEqual(1);
      expect(Math.abs(m[1] - p[1])).toBeLessThanOrEqual(1);
      expect(m[2]).toBe(p[2]);
    }
    expect(pixel(pure.raster, 17, 25)).not.toEqual(pixel(mixed.raster, 17, 25));
  });

  it('bleeds colours into transparent pixels before inference', async () => {
    const src = solid(4, 4, 240, 10, 10, 255);
    const i = (1 * 4 + 1) * 4;
    src.data[i + 3] = 0;
    src.data[i] = 0;
    src.data[i + 1] = 0;
    src.data[i + 2] = 0;
    const bled = { ...src, data: new Uint8ClampedArray(src.data) };
    bleedTransparentColors(bled, 2);
    expect(pixel(bled, 1, 1)[0]).toBe(240);
    expect(pixel(bled, 1, 1)[3]).toBe(0);
  });

  it('skips the model when the effective scale is at or below 1', async () => {
    let called = 0;
    const src = pattern(8, 8);
    const { raster } = await upscaleRaster(src, { ...base(), scale: 4, maxOutputEdge: 8, maxOutputMegapixels: 0 }, async (p, w, h) => {
      called++;
      return nearest4xRunner()(p, w, h);
    });
    expect(called).toBe(0);
    expect([raster.width, raster.height]).toEqual([8, 8]);
  });
});

function makeMask(w: number, h: number, rect: [number, number, number, number]): MaskRaster {
  const data = new Uint8Array(w * h);
  for (let y = rect[1]; y < rect[3]; y++) for (let x = rect[0]; x < rect[2]; x++) data[y * w + x] = 255;
  return { width: w, height: h, data };
}

describe('inpaint helpers', () => {
  const eraseOpts = { maskGrow: 0, maskFeather: 0, contextMode: 'full' as const, contextPad: 25, workSize: 64, preserveAlpha: true };

  it('prepareEraseMask scales and grows the painted mask', () => {
    const painted = makeMask(16, 16, [6, 6, 10, 10]);
    const prepared = prepareEraseMask(painted, 32, 32, 2);
    expect([prepared.width, prepared.height]).toEqual([32, 32]);
    let count = 0;
    for (const v of prepared.data) if (v > 127) count++;
    // The painted 4x4 block scales to 8x8 = 64 px and grows by about 2 px per side.
    expect(count).toBeGreaterThan(64 + 100);
    const unscaled = prepareEraseMask(painted, 32, 32, 0);
    let base = 0;
    for (const v of unscaled.data) if (v > 127) base++;
    expect(count).toBeGreaterThan(base + 60);
  });

  it('planEraseRegion returns the whole image or a padded crop', () => {
    const mask = makeMask(200, 100, [50, 40, 70, 60]);
    expect(planEraseRegion(200, 100, mask, { ...eraseOpts, contextMode: 'full' })).toEqual({ x: 0, y: 0, width: 200, height: 100 });
    const region = planEraseRegion(200, 100, mask, { ...eraseOpts, contextMode: 'crop', contextPad: 50 });
    expect(region).not.toBeNull();
    const r = region!;
    expect(r.width).toBeGreaterThanOrEqual(96);
    expect(r.height).toBeGreaterThanOrEqual(96);
    expect(r.x).toBeLessThanOrEqual(50);
    expect(r.y).toBeLessThanOrEqual(40);
    expect(r.x + r.width).toBeGreaterThanOrEqual(70);
    expect(r.y + r.height).toBeGreaterThanOrEqual(60);
    expect(planEraseRegion(50, 50, makeMask(50, 50, [0, 0, 0, 0]), { ...eraseOpts, contextMode: 'crop' })).toBeNull();
  });

  it('buildEraseInputs emits inverted keep-mask (255 keep, 0 erase) and RGB planes', () => {
    const raster = solid(32, 32, 200, 100, 50, 255);
    const region = { x: 0, y: 0, width: 32, height: 32 };
    const mask = makeMask(32, 32, [0, 0, 16, 32]); // left half painted = erase
    const size = eraseWorkSize(region, 64);
    expect(size).toEqual({ w: 64, h: 64 });
    const inputs = buildEraseInputs(raster, mask, region, size.w, size.h);
    const plane = 64 * 64;
    expect(inputs.keep.length).toBe(plane);
    expect(inputs.keep[10 * 64 + 5]).toBe(0); // painted -> inpaint
    expect(inputs.keep[10 * 64 + 55]).toBe(255); // untouched -> keep
    expect(inputs.image.length).toBe(3 * plane);
    expect(inputs.image[10 * 64 + 55]).toBe(200);
    expect(inputs.image[plane + 10 * 64 + 55]).toBe(100);
    expect(inputs.image[2 * plane + 10 * 64 + 55]).toBe(50);
  });

  it('blendEraseOutput replaces only the painted half (with zero feather)', () => {
    const raster = solid(32, 32, 200, 0, 0, 255);
    const mask = makeMask(32, 32, [0, 0, 16, 32]);
    const region = { x: 0, y: 0, width: 32, height: 32 };
    const workW = 64;
    const workH = 64;
    const plane = workW * workH;
    const result = new Uint8Array(3 * plane);
    for (let i = 0; i < plane; i++) {
      result[i] = 0;
      result[plane + i] = 255;
      result[2 * plane + i] = 0;
    }
    const out = blendEraseOutput(raster, result, workW, workH, region, mask, { maskFeather: 0, preserveAlpha: true });
    expect(pixel(out, 4, 16)).toEqual([0, 255, 0, 255]);
    expect(pixel(out, 28, 16)).toEqual([200, 0, 0, 255]);
    // Source raster untouched.
    expect(pixel(raster, 4, 16)).toEqual([200, 0, 0, 255]);
  });
});

describe('applyDepthBlur', () => {
  it('leaves the focus plane sharp, blurs the far plane and keeps alpha', () => {
    const w = 256;
    const h = 64;
    const src = createRaster(w, h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        const v = x % 2 === 0 ? 0 : 255;
        src.data[i] = v;
        src.data[i + 1] = v;
        src.data[i + 2] = v;
        src.data[i + 3] = 180;
      }
    }
    const depth = new Float32Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) depth[y * w + x] = x < 100 ? 1 : 0;
    const out = applyDepthBlur(src, depth, { focusX: 20 / w, focusY: 0.5, focusRange: 0.1, falloff: 1, maxBlur: 20, layers: 3 });
    // Near the focus point: pixel-identical.
    for (const x of [10, 20, 30, 60, 90]) {
      expect(pixel(out, x, 32)).toEqual(pixel(src, x, 32));
    }
    // Far region: alternating stripes averaged to mid grey.
    const far = pixel(out, 200, 32);
    expect(far[0]).toBeGreaterThan(60);
    expect(far[0]).toBeLessThan(195);
    expect(far[3]).toBe(180);
    expect(pixel(out, 200, 32)).not.toEqual(pixel(src, 200, 32));
  });

  it('a higher falloff exponent keeps more mid-distance detail, and tiny blur is a no-op', () => {
    const w = 256;
    const h = 32;
    const src = createRaster(w, h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        const v = x % 2 === 0 ? 0 : 255;
        src.data[i] = v;
        src.data[i + 1] = v;
        src.data[i + 2] = v;
        src.data[i + 3] = 255;
      }
    }
    // Focus plane depth = 1 (left quarter). The right side sits 0.6 away from focus.
    const depth = new Float32Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) depth[y * w + x] = x < 64 ? 1 : 0.4;
    const base = { focusX: 0.05, focusY: 0.5, focusRange: 1.0, maxBlur: 20, layers: 3 };
    const low = applyDepthBlur(src, depth, { ...base, falloff: 0.5 });
    const high = applyDepthBlur(src, depth, { ...base, falloff: 2 });
    const dev = (r: Raster) => {
      let s = 0;
      for (let x = 180; x < 250; x++) s += Math.abs(pixel(r, x, 10)[0] - pixel(src, x, 10)[0]);
      return s;
    };
    expect(dev(low)).toBeGreaterThan(dev(high));
    expect(dev(high)).toBeGreaterThan(0);
    expect(pixel(low, 10, 10)).toEqual(pixel(src, 10, 10));
    const noop = applyDepthBlur(src, depth, { ...base, falloff: 1, maxBlur: 0, layers: 2 });
    expect(noop.data).toEqual(src.data);
  });
});

describe('colorize helpers', () => {
  it('rgbToLab and labToRgb round-trip within a couple of 8-bit levels', () => {
    for (const [r, g, b] of [[255, 0, 0], [0, 128, 255], [128, 128, 128], [10, 200, 30], [240, 220, 190]] as const) {
      const [L, a, bb] = rgbToLab(r, g, b);
      const [rr, gg, b2] = labToRgb(L, a, bb);
      expect(Math.abs(rr - r)).toBeLessThanOrEqual(2);
      expect(Math.abs(gg - g)).toBeLessThanOrEqual(2);
      expect(Math.abs(b2 - b)).toBeLessThanOrEqual(2);
    }
    const [L, a, b] = rgbToLab(128, 128, 128);
    expect(L).toBeCloseTo(53.6, 0);
    expect(Math.abs(a)).toBeLessThan(0.5);
    expect(Math.abs(b)).toBeLessThan(0.5);
  });

  it('buildColorizeGreyInput produces neutral grey 512x512 from lightness', () => {
    const src = solid(8, 8, 200, 60, 30, 255);
    const { grey, width, height } = buildColorizeGreyInput(src, 512);
    expect([width, height]).toEqual([512, 512]);
    expect(grey.length).toBe(512 * 512 * 4);
    let maxDiff = 0;
    for (let i = 0; i < 512 * 512; i += 97) {
      maxDiff = Math.max(maxDiff, Math.abs(grey[i * 4] - grey[i * 4 + 1]), Math.abs(grey[i * 4 + 1] - grey[i * 4 + 2]));
    }
    expect(maxDiff).toBeLessThanOrEqual(1);
  });

  it('applyColorization adds chroma, keeps alpha, and blend 0 is identity', () => {
    const src = solid(4, 4, 128, 128, 128, 200);
    const ab = new Float32Array([25, 30]);
    const out = applyColorization(src, ab, 1, 1, { colorScale: 1, maxChroma: 0, faintThreshold: 0, saturation: 1, blend: 1 });
    const p = pixel(out, 2, 2);
    expect(p[0]).toBeGreaterThan(140);
    expect(p[0]).toBeGreaterThan(p[2]);
    expect(p[1]).toBeGreaterThan(p[2]);
    expect(p[3]).toBe(200);
    const identity = applyColorization(src, ab, 1, 1, { colorScale: 1, maxChroma: 0, faintThreshold: 0, saturation: 1, blend: 0 });
    expect(identity.data).toEqual(src.data);
    const capped = applyColorization(src, new Float32Array([80, 80]), 1, 1, { colorScale: 1, maxChroma: 20, faintThreshold: 0, saturation: 1, blend: 1 });
    const capped2 = applyColorization(src, new Float32Array([30, 30]), 1, 1, { colorScale: 1, maxChroma: 20, faintThreshold: 0, saturation: 1, blend: 1 });
    expect(pixel(capped, 0, 0)).toEqual(pixel(capped2, 0, 0));
    const faded = applyColorization(src, new Float32Array([5, 5]), 1, 1, { colorScale: 1, maxChroma: 0, faintThreshold: 12, saturation: 1, blend: 1 });
    expect(Math.abs(pixel(faded, 0, 0)[0] - 128)).toBeLessThanOrEqual(2);
  });
});

describe('face pipeline math', () => {
  it('estimateSimilarity recovers a known rotation, scale and translation', () => {
    const truth: Affine = { a: 1.1, b: -0.2, c: 30, d: 0.2, e: 1.1, f: -10 };
    const src: [number, number][] = [[10, 20], [60, 25], [35, 45], [15, 70], [58, 72]];
    const dst: [number, number][] = src.map(([x, y]) => [truth.a * x + truth.b * y + truth.c, truth.d * x + truth.e * y + truth.f]);
    const est = estimateSimilarity(src, dst);
    for (const key of ['a', 'b', 'c', 'd', 'e', 'f'] as const) {
      expect(est[key]).toBeCloseTo(truth[key], 5);
    }
    const inv = invertAffine(truth);
    const x = 42;
    const y = 17;
    const u = truth.a * x + truth.b * y + truth.c;
    const v = truth.d * x + truth.e * y + truth.f;
    expect(inv.a * u + inv.b * v + inv.c).toBeCloseTo(x, 5);
    expect(inv.d * u + inv.e * v + inv.f).toBeCloseTo(y, 5);
  });

  it('decodeScrfd decodes stride-8 anchors and suppresses overlaps', () => {
    const scores8 = new Float32Array(12800);
    const bbox8 = new Float32Array(12800 * 4);
    const kps8 = new Float32Array(12800 * 10);
    const scores16 = new Float32Array(3200);
    const bbox16 = new Float32Array(3200 * 4);
    const kps16 = new Float32Array(3200 * 10);
    const scores32 = new Float32Array(800);
    const bbox32 = new Float32Array(800 * 4);
    const kps32 = new Float32Array(800 * 10);
    // Cell index 81 -> fx=1, fy=1 -> centre (8,8). Anchor 0 of that cell, score 0.9.
    const idx = 81 * 2;
    scores8[idx] = 0.9;
    bbox8.set([0.2, 0.3, 0.4, 0.5], idx * 4);
    kps8.set([0.1, -0.1, 0.2, -0.2, 0, 0, -0.1, 0.1, 0.1, 0.1], idx * 10);
    const outputs = {
      score_8: scores8, bbox_8: bbox8, kps_8: kps8,
      score_16: scores16, bbox_16: bbox16, kps_16: kps16,
      score_32: scores32, bbox_32: bbox32, kps_32: kps32,
    };
    const dets = decodeScrfd(outputs, 0.5, 0.4);
    expect(dets).toHaveLength(1);
    const d = dets[0];
    expect(d.score).toBeCloseTo(0.9, 5);
    expect(d.box[0]).toBeCloseTo(8 - 0.2 * 8, 4);
    expect(d.box[1]).toBeCloseTo(8 - 0.3 * 8, 4);
    expect(d.box[2]).toBeCloseTo(8 + 0.4 * 8, 4);
    expect(d.box[3]).toBeCloseTo(8 + 0.5 * 8, 4);
    expect(d.kps[0]).toBeCloseTo(8 + 0.1 * 8, 4);
    expect(d.kps[1]).toBeCloseTo(8 - 0.1 * 8, 4);
    expect(d.kps[9]).toBeCloseTo(8 + 0.1 * 8, 4);
    // A second, overlapping detection at the same centre must be suppressed by NMS.
    scores8[81 * 2 + 1] = 0.8;
    bbox8.set([0.2, 0.3, 0.4, 0.5], (81 * 2 + 1) * 4);
    const dets2 = decodeScrfd(outputs, 0.5, 0.4);
    expect(dets2).toHaveLength(1);
    expect(dets2[0].score).toBeCloseTo(0.9, 5);
    const mapped = mapDetections(dets, 2, 2, 320, 160);
    expect(mapped[0].box[0]).toBeCloseTo((8 - 1.6) / 2, 4);
  });

  it('buildScrfdInput letterboxes to the top-left and normalises', () => {
    const src = solid(320, 160, 127.5, 255, 0, 255);
    src.data[0] = 127;
    const { data, mapX, mapY } = buildScrfdInput(src);
    expect(mapX).toBe(2);
    expect(mapY).toBe(2);
    expect(data.length).toBe(3 * 640 * 640);
    // Pixel (0,0) is nearly neutral grey -> channel values near 0.
    expect(Math.abs(data[0])).toBeLessThan(0.01);
    // Pixel inside the image: R=128 (rounded from 127.5) -> (128-127.5)/128 = +0.0039, G=255 -> ~1.
    expect(data[100 * 640 + 10]).toBeCloseTo(0.5 / 128, 3);
    expect(data[640 * 640 + 100 * 640 + 10]).toBeCloseTo((255 - 127.5) / 128, 2);
    // Letterbox rows (below 320) are zero.
    expect(data[400 * 640 + 10]).toBe(0);
  });

  it('alignFace returns a 512 crop and pasteRestoredFace blends inside the feathered mask', () => {
    const target = solid(512, 512, 100, 100, 100, 200);
    const det = {
      score: 0.99,
      box: [100, 100, 300, 300] as [number, number, number, number],
      kps: [180, 180, 260, 180, 220, 230, 190, 270, 250, 270],
    };
    const { crop, toFace } = alignFace(target, det, 512);
    expect([crop.width, crop.height]).toEqual([512, 512]);
    const restored = solid(512, 512, 250, 250, 250, 255);
    const withFeather = { width: target.width, height: target.height, data: new Uint8ClampedArray(target.data) };
    pasteRestoredFace(withFeather, restored, toFace, 1, 64);
    let bright = 0;
    for (let i = 0; i < 512 * 512; i++) if (withFeather.data[i * 4] > 240) bright++;
    expect(bright).toBeGreaterThan(1000);
    // Alpha untouched.
    expect(pixel(withFeather, 256, 256)[3]).toBe(200);
    // Identity affine: whole 512 square becomes restored colour at strength 1, feather 0.
    const idTarget = solid(512, 512, 100, 100, 100, 255);
    const id = { a: 1, b: 0, c: 0, d: 0, e: 1, f: 0 };
    pasteRestoredFace(idTarget, restored, id, 0.5, 0);
    expect(pixel(idTarget, 10, 10)[0]).toBe(175);
    const half = solid(512, 512, 100, 100, 100, 255);
    pasteRestoredFace(half, restored, id, 1, 64);
    expect(pixel(half, 512 - 3, 256)[0]).toBeLessThan(250);
    expect(pixel(half, 256, 256)[0]).toBe(250);
  });

  it('warpAffineRaster with identity copies RGB pixels and fills outside with black', () => {
    const src = pattern(8, 6);
    for (let i = 3; i < src.data.length; i += 4) src.data[i] = 255;
    const same = warpAffineRaster(src, { a: 1, b: 0, c: 0, d: 0, e: 1, f: 0 }, 8, 6);
    expect(same.data).toEqual(src.data);
    const shifted = warpAffineRaster(src, { a: 1, b: 0, c: 3, d: 0, e: 1, f: 0 }, 8, 6);
    expect(pixel(shifted, 0, 0)).toEqual(pixel(src, 3, 0));
    expect(pixel(shifted, 4, 2)).toEqual(pixel(src, 7, 2));
    expect(pixel(shifted, 5, 0)).toEqual([0, 0, 0, 255]);
  });
});

describe('presets and pipeline state', () => {
  it('built-in presets have unique ids and apply over a clone', () => {
    const ids = BUILTIN_PRESETS.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(BUILTIN_PRESETS.length).toBeGreaterThanOrEqual(9);
    const base = createDefaultPipeline();
    const sticker = applyPreset(BUILTIN_PRESETS.find((p) => p.id === 'sticker')!);
    expect(sticker.enabled.cutout).toBe(true);
    expect(sticker.enabled.composite).toBe(true);
    expect(sticker.enabled.colorize).toBe(false);
    expect(sticker.composite.outlineEnabled).toBe(true);
    expect(sticker.enabled.export).toBe(true);
    // Base pipeline untouched.
    expect(base.composite.outlineEnabled).toBe(false);
    expect(base.enabled.composite).toBe(false);
    const web = applyPreset(BUILTIN_PRESETS.find((p) => p.id === 'web-optimizer')!);
    expect(hasAiSteps(web)).toBe(false);
    expect(web.export.format).toBe('webp');
    expect(web.export.targetSizeKB).toBe(300);
    // Export must always be the last step, even for presets that request a custom order.
    for (const preset of BUILTIN_PRESETS) {
      const applied = applyPreset(preset);
      expect(applied.order[applied.order.length - 1]).toBe('export');
      expect(new Set(applied.order).size).toBe(STEP_IDS.length);
    }
  });

  it('restorePipeline sanitises stored data', () => {
    const restored = restorePipeline({
      enabled: { cutout: false, export: false, bogus: true },
      cutout: { feather: 7, bogusOption: 1 },
      order: ['export', 'cutout', 'export', 'nonsense', 'upscale'],
      garbage: { x: 1 },
    });
    expect(restored.enabled.export).toBe(true);
    expect(restored.enabled.cutout).toBe(false);
    expect(restored.cutout.feather).toBe(7);
    expect((restored.cutout as unknown as Record<string, unknown>).bogusOption).toBeUndefined();
    expect(Object.keys(restored)).not.toContain('garbage');
    expect(new Set(restored.order)).toEqual(new Set(STEP_IDS));
    expect(restored.order.length).toBe(STEP_IDS.length);
    expect(restored.order[restored.order.length - 1]).toBe('export');
    expect(restorePipeline('nonsense').order).toEqual(createDefaultPipeline().order);
    expect(restoreRuntime(null)).toEqual(DEFAULT_RUNTIME);
    expect(restoreRuntime({ provider: 'wasm', bogus: 1 })).toMatchObject({ provider: 'wasm', autoRun: false });
  });
});
