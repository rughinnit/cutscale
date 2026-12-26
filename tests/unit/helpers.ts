import type { Raster } from '../../src/lib/types';
import { createRaster } from '../../src/lib/raster';

export function solid(w: number, h: number, r: number, g: number, b: number, a = 255): Raster {
  return createRaster(w, h, [r, g, b, a]);
}

/** Quadrant / checker pattern with known per-pixel values. */
export function pattern(w: number, h: number): Raster {
  const out = createRaster(w, h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      out.data[i] = (x * 37 + y * 11) % 256;
      out.data[i + 1] = (x * 13 + y * 53) % 256;
      out.data[i + 2] = (x * 7 + y * 29 + 40) % 256;
      out.data[i + 3] = (x + y) % 5 === 0 ? 0 : (x * 19 + y * 3) % 256 || 255;
    }
  }
  return out;
}

export function pixel(r: Raster, x: number, y: number): [number, number, number, number] {
  const i = (y * r.width + x) * 4;
  return [r.data[i], r.data[i + 1], r.data[i + 2], r.data[i + 3]];
}

export function alphaCount(r: Raster, threshold = 127): number {
  let n = 0;
  for (let i = 3; i < r.data.length; i += 4) if (r.data[i] >= threshold) n++;
  return n;
}

/** Sum of absolute RGB differences inside a rectangle. */
export function regionDiff(a: Raster, b: Raster, x0: number, y0: number, x1: number, y1: number): number {
  let s = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * a.width + x) * 4;
      s += Math.abs(a.data[i] - b.data[i]) + Math.abs(a.data[i + 1] - b.data[i + 1]) + Math.abs(a.data[i + 2] - b.data[i + 2]);
    }
  }
  return s;
}
