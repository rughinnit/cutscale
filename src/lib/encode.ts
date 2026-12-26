import { defaultOptions as avifDefaultOptions } from '@jsquash/avif/meta.js';
import { clamp, createRaster, parseHexColor, resizeRaster } from './raster';
import type { ExportOptions, FormatId, Raster } from './types';
import avifWasmUrl from '@jsquash/avif/codec/enc/avif_enc.wasm?url';

export interface EncodeResult {
  blob: Blob;
  filename: string;
  format: FormatId;
  mime: string;
  width: number;
  height: number;
  quality: number | null;
  bytes: number;
  note?: string;
}

const MIME: Record<FormatId, string> = {
  png: 'image/png',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  avif: 'image/avif',
};

const EXT: Record<FormatId, string> = {
  png: 'png',
  jpeg: 'jpg',
  webp: 'webp',
  avif: 'avif',
};

export function mimeFor(format: FormatId): string {
  return MIME[format];
}

export function extensionFor(format: FormatId): string {
  return EXT[format];
}

export function sanitizeBaseName(name: string): string {
  const noPath = name.replace(/\\/g, '/').split('/').pop() || 'image';
  const dot = noPath.lastIndexOf('.');
  const base = dot > 0 ? noPath.slice(0, dot) : noPath;
  return base.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim() || 'image';
}

export function makeOutputName(inputName: string, suffix: string, format: FormatId): string {
  const base = sanitizeBaseName(inputName);
  const s = suffix.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_');
  return `${base}${s}.${EXT[format]}`;
}

export function formatSupportsAlpha(format: FormatId): boolean {
  return format !== 'jpeg';
}

/** Flatten a raster over an opaque colour. */
export function flattenRaster(src: Raster, colorHex: string): Raster {
  const [br, bg, bb] = parseHexColor(colorHex);
  const out = createRaster(src.width, src.height);
  const n = src.width * src.height;
  for (let i = 0; i < n; i++) {
    const a = src.data[i * 4 + 3] / 255;
    const ia = 1 - a;
    out.data[i * 4] = src.data[i * 4] * a + br * ia;
    out.data[i * 4 + 1] = src.data[i * 4 + 1] * a + bg * ia;
    out.data[i * 4 + 2] = src.data[i * 4 + 2] * a + bb * ia;
    out.data[i * 4 + 3] = 255;
  }
  return out;
}

async function encodeWithCanvas(raster: Raster, mime: string, quality?: number): Promise<Blob> {
  const canvas = new OffscreenCanvas(raster.width, raster.height);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Could not create a 2D canvas context for encoding');
  ctx.putImageData(new ImageData(new Uint8ClampedArray(raster.data), raster.width, raster.height), 0, 0);
  const blob =
    quality === undefined
      ? await canvas.convertToBlob({ type: mime })
      : await canvas.convertToBlob({ type: mime, quality: clamp(quality, 0, 1) });
  return blob;
}

interface AvifEncoderModule {
  encode(rgba: Uint8Array, width: number, height: number, options: Record<string, unknown>): ArrayBuffer | Uint8Array | null;
}

let avifModulePromise: Promise<AvifEncoderModule> | null = null;

async function getAvifEncoder(): Promise<AvifEncoderModule> {
  if (!avifModulePromise) {
    avifModulePromise = (async () => {
      const [{ initEmscriptenModule }, glue] = await Promise.all([
        import('@jsquash/avif/utils.js'),
        import('@jsquash/avif/codec/enc/avif_enc.js'),
      ]);
      const response = await fetch(avifWasmUrl);
      if (!response.ok) throw new Error('Could not load the AVIF encoder WebAssembly module');
      const wasm = await WebAssembly.compileStreaming(response);
      const mod = (await initEmscriptenModule(
        glue.default as unknown as (opts: Record<string, unknown>) => Promise<Record<string, unknown>>,
        wasm,
      )) as unknown as AvifEncoderModule;
      return mod;
    })().catch((err) => {
      avifModulePromise = null;
      throw err;
    });
  }
  return avifModulePromise;
}

async function encodeAvif(raster: Raster, quality: number): Promise<Blob> {
  const mod = await getAvifEncoder();
  const bytes = new Uint8Array(raster.data.buffer, raster.data.byteOffset, raster.data.byteLength);
  const out = mod.encode(bytes, raster.width, raster.height, {
    ...avifDefaultOptions,
    quality: clamp(Math.round(quality), 1, 100),
    qualityAlpha: clamp(Math.round(quality), 1, 100),
    speed: 6,
    lossless: false,
  });
  if (!out) throw new Error('AVIF encoder returned no data');
  const copy = out instanceof ArrayBuffer ? out : out.slice().buffer;
  return new Blob([copy], { type: 'image/avif' });
}

async function encodeOnce(raster: Raster, format: FormatId, quality: number): Promise<Blob> {
  if (format === 'avif') return encodeAvif(raster, quality);
  const blob = await encodeWithCanvas(raster, MIME[format], format === 'png' ? undefined : quality / 100);
  if (blob.type !== MIME[format]) {
    throw new Error(`This browser cannot encode ${format.toUpperCase()} from canvas (got ${blob.type || 'unknown'}).`);
  }
  return blob;
}

/**
 * Encode a raster according to export options: optional flattening, optional
 * max-dimension resize, quality, and binary-search compression to a target KB.
 */
export async function encodeRaster(raster: Raster, opts: ExportOptions, inputName: string): Promise<EncodeResult> {
  const filename = makeOutputName(inputName, opts.filenameSuffix, opts.format);
  const notes: string[] = [];

  const flatten = opts.format === 'jpeg' || opts.flatten === 'always';
  let work = raster;
  if (flatten) work = flattenRaster(work, opts.flattenColor);
  if (opts.maxDimension > 0) {
    const long = Math.max(work.width, work.height);
    if (long > opts.maxDimension) {
      const k = opts.maxDimension / long;
      work = resizeRaster(work, Math.max(1, Math.round(work.width * k)), Math.max(1, Math.round(work.height * k)), 'lanczos');
    }
  }

  const targetBytes = Math.max(0, opts.targetSizeKB) * 1024;
  let blob: Blob;
  let usedQuality: number | null = null;

  if (opts.format === 'png') {
    blob = await encodeOnce(work, 'png', 100);
    if (targetBytes > 0 && blob.size > targetBytes) {
      notes.push(`PNG is lossless: ${(blob.size / 1024).toFixed(0)} KB is above the ${opts.targetSizeKB} KB target. Use WebP, AVIF or JPEG for size targets.`);
    }
  } else {
    const startQ = clamp(Math.round(opts.quality), 1, 100);
    blob = await encodeOnce(work, opts.format, startQ);
    usedQuality = startQ;
    if (targetBytes > 0 && blob.size > targetBytes) {
      // Binary search the highest quality in [1, startQ - 1] that fits.
      let lo = 1;
      let hi = startQ - 1;
      let best: { blob: Blob; q: number } | null = null;
      for (let iter = 0; iter < 7 && lo <= hi; iter++) {
        const mid = Math.floor((lo + hi) / 2);
        const candidate = await encodeOnce(work, opts.format, mid);
        if (candidate.size <= targetBytes) {
          best = { blob: candidate, q: mid };
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      if (best) {
        blob = best.blob;
        usedQuality = best.q;
        notes.push(`Quality reduced to ${best.q} to fit under ${opts.targetSizeKB} KB.`);
      } else {
        usedQuality = 1;
        blob = await encodeOnce(work, opts.format, 1);
        if (blob.size > targetBytes) {
          notes.push(`Even quality 1 is ${(blob.size / 1024).toFixed(0)} KB (target ${opts.targetSizeKB} KB). Lower the dimensions or pick another format.`);
        }
      }
    }
  }

  return {
    blob,
    filename,
    format: opts.format,
    mime: MIME[opts.format],
    width: work.width,
    height: work.height,
    quality: usedQuality,
    bytes: blob.size,
    note: notes.length ? notes.join(' ') : undefined,
  };
}
