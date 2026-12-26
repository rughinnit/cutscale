import { bleedTransparentColors, clamp, cloneRaster, createRaster, resizeRaster, bilinearSample } from './raster';
import type { Raster, UpscaleOptions } from './types';

export type UpscaleModelRunner = (planes: Float32Array, width: number, height: number) => Promise<Float32Array>;

export interface UpscalePlan {
  requested: number;
  effectiveScale: number;
  outW: number;
  outH: number;
  passes: 1 | 2;
  midW: number;
  midH: number;
  capped: boolean;
  message?: string;
}

/**
 * Work out the final output size for an upscale request. Caps on the long edge
 * and megapixel count either downscale the effective factor or raise.
 */
export function planUpscale(srcW: number, srcH: number, o: UpscaleOptions): UpscalePlan {
  const requested = clamp(o.scale, 1, 16);
  let eff = requested;
  const maxEdge = o.maxOutputEdge > 0 ? o.maxOutputEdge : Infinity;
  const maxPx = o.maxOutputMegapixels > 0 ? o.maxOutputMegapixels * 1_000_000 : Infinity;
  const edgeScale = maxEdge / Math.max(srcW, srcH);
  const pxScale = Math.sqrt(maxPx / (srcW * srcH));
  eff = Math.min(eff, edgeScale, pxScale);
  const capped = eff < requested - 1e-6;
  if (capped && o.oversizePolicy === 'error') {
    const limit = eff;
    throw new Error(
      `Requested ${requested}x output would be ${Math.round(srcW * requested)}x${Math.round(srcH * requested)} px, ` +
        `which exceeds the cap (max edge ${o.maxOutputEdge || 'none'} px, max ${o.maxOutputMegapixels || 'none'} MP). ` +
        `Largest allowed scale is ${limit.toFixed(3)}x. Raise the caps or switch the oversize policy to downscale.`,
    );
  }
  const outW = Math.max(1, Math.round(srcW * eff));
  const outH = Math.max(1, Math.round(srcH * eff));
  const passes: 1 | 2 = eff > 4.0001 ? 2 : 1;
  const midW = Math.max(1, Math.round((srcW * eff) / 4));
  const midH = Math.max(1, Math.round((srcH * eff) / 4));
  return {
    requested,
    effectiveScale: eff,
    outW,
    outH,
    passes,
    midW,
    midH,
    capped,
    message: capped
      ? `Output capped: requested ${requested}x, using ${eff.toFixed(2)}x (${outW}x${outH}).`
      : undefined,
  };
}

function sampleAlpha(data: Uint8ClampedArray, w: number, h: number, x: number, y: number, nearest: boolean): number {
  if (nearest) {
    const nx = clamp(Math.round(x), 0, w - 1);
    const ny = clamp(Math.round(y), 0, h - 1);
    return data[(ny * w + nx) * 4 + 3];
  }
  const cx = clamp(x, 0, w - 1);
  const cy = clamp(y, 0, h - 1);
  const x0 = Math.floor(cx);
  const y0 = Math.floor(cy);
  const x1 = Math.min(w - 1, x0 + 1);
  const y1 = Math.min(h - 1, y0 + 1);
  const fx = cx - x0;
  const fy = cy - y0;
  const top = data[(y0 * w + x0) * 4 + 3] * (1 - fx) + data[(y0 * w + x1) * 4 + 3] * fx;
  const bot = data[(y1 * w + x0) * 4 + 3] * (1 - fx) + data[(y1 * w + x1) * 4 + 3] * fx;
  return top * (1 - fy) + bot * fy;
}

interface PassOptions {
  tileSize: number;
  pad: number;
  textureMix: number;
  alphaUpsample: 'bilinear' | 'nearest';
}

async function upscalePass(
  input: Raster,
  colorSrc: Raster,
  targetW: number,
  targetH: number,
  o: PassOptions,
  run: UpscaleModelRunner,
  onTile: () => void,
): Promise<Raster> {
  const T = o.tileSize;
  const pad = o.pad;
  const TW = T + 2 * pad;
  const out = createRaster(targetW, targetH);
  const tilesX = Math.ceil(input.width / T);
  const tilesY = Math.ceil(input.height / T);
  const planes = new Float32Array(3 * TW * TW);
  const planeIn = TW * TW;
  const OW = TW * 4;
  const OH = TW * 4;
  const planeOut = OW * OH;
  const mix = clamp(o.textureMix, 0, 1);
  const nearestAlpha = o.alphaUpsample === 'nearest';
  const plain: [number, number, number, number] = [0, 0, 0, 0];
  const iw = input.width;
  const ih = input.height;
  const cw = colorSrc.data;

  for (let ty = 0; ty < tilesY; ty++) {
    for (let tx = 0; tx < tilesX; tx++) {
      const x0 = tx * T;
      const y0 = ty * T;
      const coreW = Math.min(T, iw - x0);
      const coreH = Math.min(T, ih - y0);

      // Gather a fixed-size padded tile (replicated borders) so the model sees
      // one consistent input shape on every tile (avoids WebGPU shader rebuilds).
      for (let iy = 0; iy < TW; iy++) {
        const sy = clamp(y0 - pad + iy, 0, ih - 1);
        const row = sy * iw;
        for (let ix = 0; ix < TW; ix++) {
          const sx = clamp(x0 - pad + ix, 0, iw - 1);
          const si = (row + sx) * 4;
          const di = iy * TW + ix;
          planes[di] = cw[si] / 255;
          planes[planeIn + di] = cw[si + 1] / 255;
          planes[2 * planeIn + di] = cw[si + 2] / 255;
        }
      }

      const res = await run(planes, TW, TW);
      if (res.length < 3 * planeOut) {
        throw new Error(`Upscaler returned ${res.length} floats, expected ${3 * planeOut}`);
      }

      // Write the tile core into the final raster, resampling from the model's
      // 4x grid when the effective scale is not exactly 4.
      const fx0 = Math.round((x0 * targetW) / iw);
      const fx1 = tx === tilesX - 1 ? targetW : Math.round(((x0 + coreW) * targetW) / iw);
      const fy0 = Math.round((y0 * targetH) / ih);
      const fy1 = ty === tilesY - 1 ? targetH : Math.round(((y0 + coreH) * targetH) / ih);
      const baseInX = x0 - pad;
      const baseInY = y0 - pad;
      for (let oy = fy0; oy < fy1; oy++) {
        const sY = ((oy + 0.5) * ih) / targetH - 0.5;
        const my = (sY - baseInY + 0.5) * 4 - 0.5;
        const my0 = Math.floor(my);
        const fy = my - my0;
        const ya = clamp(my0, 0, OH - 1);
        const yb = clamp(my0 + 1, 0, OH - 1);
        const rA = ya * OW;
        const rB = yb * OW;
        for (let ox = fx0; ox < fx1; ox++) {
          const sX = ((ox + 0.5) * iw) / targetW - 0.5;
          const mx = (sX - baseInX + 0.5) * 4 - 0.5;
          const mx0 = Math.floor(mx);
          const fx = mx - mx0;
          const xa = clamp(mx0, 0, OW - 1);
          const xb = clamp(mx0 + 1, 0, OW - 1);
          const w00 = (1 - fx) * (1 - fy);
          const w10 = fx * (1 - fy);
          const w01 = (1 - fx) * fy;
          const w11 = fx * fy;
          const i00 = rA + xa;
          const i10 = rA + xb;
          const i01 = rB + xa;
          const i11 = rB + xb;
          let r = res[i00] * w00 + res[i10] * w10 + res[i01] * w01 + res[i11] * w11;
          let g = res[planeOut + i00] * w00 + res[planeOut + i10] * w10 + res[planeOut + i01] * w01 + res[planeOut + i11] * w11;
          let b = res[2 * planeOut + i00] * w00 + res[2 * planeOut + i10] * w10 + res[2 * planeOut + i01] * w01 + res[2 * planeOut + i11] * w11;
          if (mix > 0) {
            bilinearSample(colorSrc, sX, sY, plain);
            r = r * (1 - mix) + (plain[0] / 255) * mix;
            g = g * (1 - mix) + (plain[1] / 255) * mix;
            b = b * (1 - mix) + (plain[2] / 255) * mix;
          }
          const a = sampleAlpha(input.data, iw, ih, sX, sY, nearestAlpha);
          const di = (oy * targetW + ox) * 4;
          out.data[di] = clamp(r * 255, 0, 255);
          out.data[di + 1] = clamp(g * 255, 0, 255);
          out.data[di + 2] = clamp(b * 255, 0, 255);
          out.data[di + 3] = a;
        }
      }
      onTile();
    }
  }
  return out;
}

/**
 * Tile-by-tile AI upscaling. `run` receives NCHW float tiles (RGB 0..1) and
 * returns the model's 4x output planes. Tile size, padding, caps and alpha
 * behaviour all come from the upscale options so every knob is exercised here.
 */
export async function upscaleRaster(
  src: Raster,
  o: UpscaleOptions,
  run: UpscaleModelRunner,
  onProgress?: (fraction: number) => void,
): Promise<{ raster: Raster; plan: UpscalePlan }> {
  const plan = planUpscale(src.width, src.height, o);
  if (plan.effectiveScale <= 1.02) {
    return { raster: resizeRaster(src, plan.outW, plan.outH, 'lanczos'), plan };
  }
  const T = o.tileSize > 0 ? clamp(Math.round(o.tileSize), 16, 512) : 128;
  const pad = clamp(Math.round(o.tilePad), 0, 64);
  const passOpts: PassOptions = {
    tileSize: T,
    pad,
    textureMix: o.textureMix,
    alphaUpsample: o.alphaUpsample,
  };
  const tilesFor = (w: number, h: number) => Math.ceil(w / T) * Math.ceil(h / T);
  let total = tilesFor(src.width, src.height);
  if (plan.passes === 2) total += tilesFor(plan.midW, plan.midH);
  let done = 0;
  const onTile = () => {
    done++;
    onProgress?.(done / total);
  };

  const colorInput = (r: Raster): Raster => {
    const c = cloneRaster(r);
    if (o.colorBleed) bleedTransparentColors(c, o.colorBleedPasses);
    return c;
  };

  if (plan.passes === 1) {
    const out = await upscalePass(src, colorInput(src), plan.outW, plan.outH, passOpts, run, onTile);
    return { raster: out, plan };
  }

  // Scale > 4x: first pass produces an intermediate at (scale / 4), second pass
  // runs the 4x model again on the intermediate, reaching up to 8x effective.
  const mid = await upscalePass(src, colorInput(src), plan.midW, plan.midH, passOpts, run, onTile);
  const out = await upscalePass(mid, colorInput(mid), plan.outW, plan.outH, passOpts, run, onTile);
  return { raster: out, plan };
}
