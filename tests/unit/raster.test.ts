import { describe, expect, it } from 'vitest';
import {
  alphaBounds,
  bleedTransparentColors,
  cropRaster,
  flipRaster,
  gaussianBlurChannel,
  parseHexColor,
  resizeRaster,
  rotate90Raster,
  rotateArbitraryRaster,
} from '../../src/lib/raster';
import { pattern, pixel, solid } from './helpers';

describe('parseHexColor', () => {
  it('parses 3, 6 and 8 digit hex colours', () => {
    expect(parseHexColor('#fff')).toEqual([255, 255, 255, 255]);
    expect(parseHexColor('#ff0000')).toEqual([255, 0, 0, 255]);
    expect(parseHexColor('00ff0080')).toEqual([0, 255, 0, 128]);
    expect(parseHexColor('nonsense')).toEqual([0, 0, 0, 255]);
  });
});

describe('resizeRaster', () => {
  it('keeps a solid colour and alpha through Lanczos upscaling', () => {
    const src = solid(7, 5, 200, 100, 50, 180);
    const up = resizeRaster(src, 28, 20, 'lanczos');
    expect([up.width, up.height]).toEqual([28, 20]);
    for (const p of [pixel(up, 0, 0), pixel(up, 13, 9), pixel(up, 27, 19)]) {
      expect(Math.abs(p[0] - 200)).toBeLessThanOrEqual(1);
      expect(Math.abs(p[1] - 100)).toBeLessThanOrEqual(1);
      expect(Math.abs(p[2] - 50)).toBeLessThanOrEqual(1);
      expect(Math.abs(p[3] - 180)).toBeLessThanOrEqual(1);
    }
  });

  it('premultiplies alpha so transparent pixels do not tint opaque neighbours', () => {
    // Left half opaque red, right half transparent green. Resizing must not mix green into red.
    const src = solid(8, 8, 0, 0, 0, 0);
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 4; x++) {
        const i = (y * 8 + x) * 4;
        src.data[i] = 255;
        src.data[i + 1] = 0;
        src.data[i + 2] = 0;
        src.data[i + 3] = 255;
      }
      for (let x = 4; x < 8; x++) {
        const i = (y * 8 + x) * 4;
        src.data[i + 1] = 255; // transparent green
      }
    }
    const down = resizeRaster(src, 4, 4, 'lanczos');
    expect(pixel(down, 0, 0)[3]).toBe(255);
    expect(pixel(down, 0, 0)[0]).toBe(255);
    for (let i = 0; i < down.data.length; i += 4) {
      if (down.data[i + 3] > 0) {
        expect(down.data[i]).toBe(255);
        expect(down.data[i + 1]).toBe(0);
        expect(down.data[i + 2]).toBe(0);
      }
    }
  });

  it('nearest keeps exact pixels and bilinear averages', () => {
    const src = solid(2, 2, 0, 0, 0, 255);
    src.data[0] = 200;
    const nn = resizeRaster(src, 4, 4, 'nearest');
    expect(pixel(nn, 0, 0)[0]).toBe(200);
    expect(pixel(nn, 1, 0)[0]).toBe(200);
    expect(pixel(nn, 2, 0)[0]).toBe(0);
    const bl = resizeRaster(solid(2, 2, 100, 100, 100, 255), 3, 3, 'bilinear');
    expect(pixel(bl, 1, 1)).toEqual([100, 100, 100, 255]);
  });
});

describe('geometry helpers', () => {
  it('rotate90 is a clockwise permutation and reversible', () => {
    const src = pattern(5, 3);
    const r = rotate90Raster(src, 90);
    expect([r.width, r.height]).toEqual([3, 5]);
    // Top-left source pixel becomes top-right.
    expect(pixel(r, 2, 0)).toEqual(pixel(src, 0, 0));
    expect(pixel(r, 0, 0)).toEqual(pixel(src, 0, 2));
    const back = rotate90Raster(r, 270);
    expect(back.data).toEqual(src.data);
  });

  it('rotate180 equals two 90 turns', () => {
    const src = pattern(6, 4);
    expect(rotate90Raster(src, 180).data).toEqual(rotate90Raster(rotate90Raster(src, 90), 90).data);
  });

  it('flips horizontally and vertically', () => {
    const src = pattern(4, 2);
    expect(pixel(flipRaster(src, true, false), 0, 0)).toEqual(pixel(src, 3, 0));
    expect(pixel(flipRaster(src, false, true), 0, 0)).toEqual(pixel(src, 0, 1));
  });

  it('arbitrary rotation expands the canvas and keeps the centre', () => {
    const src = solid(10, 10, 20, 40, 60, 255);
    const rot = rotateArbitraryRaster(src, 45);
    expect(rot.width).toBe(Math.ceil(Math.cos(Math.PI / 4) * 10 + Math.sin(Math.PI / 4) * 10));
    expect(pixel(rot, 7, 7)).toEqual([20, 40, 60, 255]);
    expect(rotateArbitraryRaster(src, 0).data).toEqual(src.data);
  });

  it('crop out of bounds fills transparent', () => {
    const src = solid(4, 4, 10, 20, 30, 255);
    const c = cropRaster(src, 3, 3, 4, 4);
    expect(pixel(c, 0, 0)).toEqual([10, 20, 30, 255]);
    expect(pixel(c, 1, 1)).toEqual([0, 0, 0, 0]);
  });

  it('alphaBounds finds the opaque rectangle with padding', () => {
    const src = solid(10, 8, 0, 0, 0, 0);
    for (let y = 2; y <= 4; y++) for (let x = 3; x <= 6; x++) src.data[(y * 10 + x) * 4 + 3] = 255;
    expect(alphaBounds(src, 1, 0)).toEqual({ x: 3, y: 2, width: 4, height: 3 });
    expect(alphaBounds(src, 1, 2)).toEqual({ x: 1, y: 0, width: 8, height: 7 });
    expect(alphaBounds(solid(4, 4, 0, 0, 0, 0), 1, 0)).toEqual({ x: 0, y: 0, width: 4, height: 4 });
  });
});

describe('gaussianBlurChannel', () => {
  it('preserves the mean of a constant field and spreads an impulse', () => {
    const w = 21;
    const h = 21;
    const flat = new Float32Array(w * h).fill(0.7);
    const blurred = gaussianBlurChannel(flat, w, h, 3);
    for (const v of blurred) expect(Math.abs(v - 0.7)).toBeLessThan(1e-4);

    const impulse = new Float32Array(w * h);
    impulse[10 * w + 10] = 1;
    const b = gaussianBlurChannel(impulse, w, h, 2);
    expect(b[10 * w + 10]).toBeGreaterThan(b[10 * w + 11]);
    expect(b[10 * w + 11]).toBeGreaterThan(0);
    expect(b[0]).toBeLessThan(0.001);
  });
});

describe('bleedTransparentColors', () => {
  it('fills transparent pixels from neighbours without touching alpha', () => {
    const src = solid(5, 5, 0, 0, 0, 0);
    const i = (2 * 5 + 2) * 4;
    src.data[i] = 220;
    src.data[i + 1] = 40;
    src.data[i + 2] = 10;
    src.data[i + 3] = 255;
    bleedTransparentColors(src, 3);
    const adj = (2 * 5 + 3) * 4;
    expect(src.data[adj]).toBe(220);
    expect(src.data[adj + 1]).toBe(40);
    expect(src.data[adj + 2]).toBe(10);
    expect(src.data[adj + 3]).toBe(0);
    const far = 0;
    expect(src.data[far + 3]).toBe(0);
  });
});
