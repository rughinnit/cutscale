import type { EnhanceOptions, Raster } from './types';
import { clamp, gaussianBlurChannel } from './raster';

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

/**
 * Non-AI finishing step: white balance, auto contrast, tone, colour
 * temperature, saturation, unsharp mask and vignette. Alpha is untouched.
 */
export function enhanceRaster(raster: Raster, o: EnhanceOptions): Raster {
  const w = raster.width;
  const h = raster.height;
  const n = w * h;
  const r = new Float32Array(n);
  const g = new Float32Array(n);
  const b = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    r[i] = raster.data[i * 4];
    g[i] = raster.data[i * 4 + 1];
    b[i] = raster.data[i * 4 + 2];
  }

  // Grey-world auto white balance: scale channels so their means match.
  if (o.autoWhiteBalance) {
    let sr = 0;
    let sg = 0;
    let sb = 0;
    let cnt = 0;
    for (let i = 0; i < n; i++) {
      if (raster.data[i * 4 + 3] === 0) continue;
      sr += r[i];
      sg += g[i];
      sb += b[i];
      cnt++;
    }
    if (cnt > 0) {
      const mr = sr / cnt;
      const mg = sg / cnt;
      const mb = sb / cnt;
      const target = (mr + mg + mb) / 3;
      const kr = clamp(target / Math.max(1, mr), 0.6, 1.6);
      const kg = clamp(target / Math.max(1, mg), 0.6, 1.6);
      const kb = clamp(target / Math.max(1, mb), 0.6, 1.6);
      for (let i = 0; i < n; i++) {
        r[i] *= kr;
        g[i] *= kg;
        b[i] *= kb;
      }
    }
  }

  // Auto contrast: stretch the luminance histogram between the 0.5 and 99.5 percentiles.
  if (o.autoContrast) {
    const hist = new Uint32Array(256);
    let total = 0;
    for (let i = 0; i < n; i++) {
      if (raster.data[i * 4 + 3] === 0) continue;
      const lum = Math.round(0.2126 * r[i] + 0.7152 * g[i] + 0.0722 * b[i]);
      hist[clamp(lum, 0, 255)]++;
      total++;
    }
    if (total > 16) {
      const lowTarget = total * 0.005;
      const highTarget = total * 0.995;
      let acc = 0;
      let lo = 0;
      let hi = 255;
      for (let v = 0; v < 256; v++) {
        acc += hist[v];
        if (acc >= lowTarget) {
          lo = v;
          break;
        }
      }
      acc = 0;
      for (let v = 0; v < 256; v++) {
        acc += hist[v];
        if (acc >= highTarget) {
          hi = v;
          break;
        }
      }
      if (hi - lo >= 8) {
        const scale = 255 / (hi - lo);
        const off = -lo * scale;
        for (let i = 0; i < n; i++) {
          r[i] = r[i] * scale + off;
          g[i] = g[i] * scale + off;
          b[i] = b[i] * scale + off;
        }
      }
    }
  }

  const brightOff = (clamp(o.brightness, -100, 100) / 100) * 127.5;
  const contrastF = 1 + clamp(o.contrast, -100, 100) / 100;
  const gammaInv = 1 / clamp(o.gamma, 0.1, 5);
  const tempK = (clamp(o.temperature, -100, 100) / 100) * 32;
  const satF = 1 + clamp(o.saturation, -100, 100) / 100;
  const needTone =
    Math.abs(brightOff) > 0.01 ||
    Math.abs(contrastF - 1) > 1e-4 ||
    Math.abs(gammaInv - 1) > 1e-4 ||
    Math.abs(tempK) > 0.01 ||
    Math.abs(satF - 1) > 1e-4;

  if (needTone) {
    for (let i = 0; i < n; i++) {
      let rr = r[i] + brightOff + tempK;
      let gg = g[i] + brightOff;
      let bb = b[i] + brightOff - tempK;
      rr = (rr - 127.5) * contrastF + 127.5;
      gg = (gg - 127.5) * contrastF + 127.5;
      bb = (bb - 127.5) * contrastF + 127.5;
      if (Math.abs(gammaInv - 1) > 1e-4) {
        rr = 255 * Math.pow(clamp(rr / 255, 0, 1), gammaInv);
        gg = 255 * Math.pow(clamp(gg / 255, 0, 1), gammaInv);
        bb = 255 * Math.pow(clamp(bb / 255, 0, 1), gammaInv);
      }
      if (Math.abs(satF - 1) > 1e-4) {
        const lum = 0.2126 * rr + 0.7152 * gg + 0.0722 * bb;
        rr = lum + (rr - lum) * satF;
        gg = lum + (gg - lum) * satF;
        bb = lum + (bb - lum) * satF;
      }
      r[i] = rr;
      g[i] = gg;
      b[i] = bb;
    }
  }

  // Unsharp mask.
  const sharpen = clamp(o.sharpen, 0, 100) / 100 * 1.5;
  if (sharpen > 0.001) {
    const sigma = clamp(o.sharpenRadius, 0.3, 20);
    const br = gaussianBlurChannel(r, w, h, sigma);
    const bg = gaussianBlurChannel(g, w, h, sigma);
    const bb = gaussianBlurChannel(b, w, h, sigma);
    for (let i = 0; i < n; i++) {
      r[i] += (r[i] - br[i]) * sharpen;
      g[i] += (g[i] - bg[i]) * sharpen;
      b[i] += (b[i] - bb[i]) * sharpen;
    }
  }

  // Vignette.
  const vig = clamp(o.vignette, 0, 100) / 100;
  if (vig > 0.001) {
    const cx = (w - 1) / 2;
    const cy = (h - 1) / 2;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const nx = (x - cx) / Math.max(1, cx);
        const ny = (y - cy) / Math.max(1, cy);
        const rad = Math.min(1, Math.sqrt(nx * nx + ny * ny) / Math.SQRT2);
        const f = 1 - vig * smoothstep(0.45, 1.0, rad);
        const i = y * w + x;
        r[i] *= f;
        g[i] *= f;
        b[i] *= f;
      }
    }
  }

  const out: Raster = { width: w, height: h, data: new Uint8ClampedArray(raster.data) };
  for (let i = 0; i < n; i++) {
    out.data[i * 4] = clamp(r[i], 0, 255);
    out.data[i * 4 + 1] = clamp(g[i], 0, 255);
    out.data[i * 4 + 2] = clamp(b[i], 0, 255);
  }
  return out;
}
