import type { Raster } from './types';

/** Convert a raster to a 2D canvas (OffscreenCanvas preferred). */
export function rasterToCanvas(raster: Raster): OffscreenCanvas | HTMLCanvasElement {
  const canvas =
    typeof OffscreenCanvas !== 'undefined'
      ? new OffscreenCanvas(raster.width, raster.height)
      : Object.assign(document.createElement('canvas'), { width: raster.width, height: raster.height });
  const ctx = canvas.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
  if (!ctx) throw new Error('Could not create a 2D canvas context');
  const image = new ImageData(new Uint8ClampedArray(raster.data), raster.width, raster.height);
  ctx.putImageData(image, 0, 0);
  return canvas;
}

export function rasterToImageData(raster: Raster): ImageData {
  return new ImageData(new Uint8ClampedArray(raster.data), raster.width, raster.height);
}

/** Draw a bitmap or image element into a fresh raster. */
function canvasToRaster(source: CanvasImageSource, width: number, height: number): Raster {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('Could not create a 2D canvas context');
  ctx.drawImage(source, 0, 0, width, height);
  const img = ctx.getImageData(0, 0, width, height);
  return { width, height, data: new Uint8ClampedArray(img.data) };
}

async function decodeViaImgElement(blob: Blob): Promise<Raster> {
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.decoding = 'async';
    img.src = url;
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error('The browser could not decode this image'));
    });
    const w = img.naturalWidth;
    const h = img.naturalHeight;
    if (!w || !h) throw new Error('Image has no dimensions');
    return canvasToRaster(img, w, h);
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * Decode any browser-supported image (JPEG, PNG, WebP, AVIF, GIF, BMP, SVG,
 * HEIC where supported) into RGBA. EXIF orientation is honoured.
 */
export async function decodeImageBlob(blob: Blob): Promise<Raster> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bmp = await createImageBitmap(blob, { imageOrientation: 'from-image' } as ImageBitmapOptions);
      try {
        const raster = canvasToRaster(bmp, bmp.width, bmp.height);
        return raster;
      } finally {
        bmp.close?.();
      }
    } catch {
      // Fall through to the <img> path (e.g. some SVG files).
    }
  }
  return decodeViaImgElement(blob);
}

export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

/** Turn a raster into a PNG object URL (used for the alpha/depth debug views). */
export async function rasterToPngUrl(raster: Raster): Promise<string> {
  const canvas = rasterToCanvas(raster) as OffscreenCanvas;
  const blob = await canvas.convertToBlob({ type: 'image/png' });
  return URL.createObjectURL(blob);
}
