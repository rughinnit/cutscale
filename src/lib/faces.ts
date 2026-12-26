// SCRFD face detection decoding, similarity alignment and face paste-back.
// Pure typed-array math: used by the face worker and unit tests.

import { clamp, createRaster, bilinearSample } from './raster';
import type { Raster } from './types';

export const SCRFD_INPUT = 640;
export const SCRFD_STRIDES = [8, 16, 32] as const;

export interface FaceDetection {
  score: number;
  /** [x1, y1, x2, y2] in SCRFD 640x640 input coordinates. */
  box: [number, number, number, number];
  /** 5 keypoints: [x0, y0, x1, y1, ...] in SCRFD input coordinates. */
  kps: number[];
}

export type ScrfdOutputs = Record<string, Float32Array>;

/** Decode raw SCRFD outputs (stride 8/16/32, 2 anchors per centre) + NMS. */
export function decodeScrfd(
  outputs: ScrfdOutputs,
  threshold: number,
  nmsThreshold: number,
): FaceDetection[] {
  const candidates: FaceDetection[] = [];
  const side = SCRFD_INPUT;
  for (const stride of SCRFD_STRIDES) {
    const scores = outputs[`score_${stride}`];
    const bbox = outputs[`bbox_${stride}`];
    const kps = outputs[`kps_${stride}`];
    if (!scores || !bbox || !kps) continue;
    const fh = side / stride;
    const fw = side / stride;
    const count = Math.min(scores.length, fh * fw * 2);
    for (let idx = 0; idx < count; idx++) {
      const score = scores[idx];
      if (score < threshold) continue;
      const cell = Math.floor(idx / 2);
      const cx = (cell % fw) * stride;
      const cy = Math.floor(cell / fw) * stride;
      const b = idx * 4;
      const x1 = cx - bbox[b] * stride;
      const y1 = cy - bbox[b + 1] * stride;
      const x2 = cx + bbox[b + 2] * stride;
      const y2 = cy + bbox[b + 3] * stride;
      if (x2 <= x1 || y2 <= y1) continue;
      const k = idx * 10;
      const pts: number[] = [];
      for (let q = 0; q < 5; q++) {
        pts.push(cx + kps[k + q * 2] * stride, cy + kps[k + q * 2 + 1] * stride);
      }
      candidates.push({
        score,
        box: [clamp(x1, 0, side), clamp(y1, 0, side), clamp(x2, 0, side), clamp(y2, 0, side)],
        kps: pts,
      });
    }
  }
  candidates.sort((p, q) => q.score - p.score);
  const kept: FaceDetection[] = [];
  for (const cand of candidates) {
    let ok = true;
    for (const other of kept) {
      if (iou(cand.box, other.box) > nmsThreshold) {
        ok = false;
        break;
      }
    }
    if (ok) kept.push(cand);
  }
  return kept;
}

export function iou(a: [number, number, number, number], b: [number, number, number, number]): number {
  const ix1 = Math.max(a[0], b[0]);
  const iy1 = Math.max(a[1], b[1]);
  const ix2 = Math.min(a[2], b[2]);
  const iy2 = Math.min(a[3], b[3]);
  const iw = Math.max(0, ix2 - ix1);
  const ih = Math.max(0, iy2 - iy1);
  const inter = iw * ih;
  const areaA = Math.max(0, a[2] - a[0]) * Math.max(0, a[3] - a[1]);
  const areaB = Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);
  return inter / (areaA + areaB - inter + 1e-9);
}

/**
 * Build the normalised SCRFD input tensor: RGB, letterboxed to the top-left of
 * a 640x640 canvas, (v - 127.5) / 128. Returns the mapping factors so 640-space
 * boxes can be mapped back to source pixels (divide by mapX / mapY).
 */
export function buildScrfdInput(raster: Raster): {
  data: Float32Array;
  mapX: number;
  mapY: number;
} {
  const side = SCRFD_INPUT;
  const w = raster.width;
  const h = raster.height;
  const scale = Math.min(side / w, side / h);
  const nw = Math.max(1, Math.round(w * scale));
  const nh = Math.max(1, Math.round(h * scale));
  const data = new Float32Array(3 * side * side);
  const plane = side * side;
  const sample: [number, number, number, number] = [0, 0, 0, 0];
  for (let py = 0; py < nh; py++) {
    const sy = (py + 0.5) * (h / nh) - 0.5;
    for (let px = 0; px < nw; px++) {
      const sx = (px + 0.5) * (w / nw) - 0.5;
      bilinearSample(raster, sx, sy, sample);
      const di = py * side + px;
      data[di] = (sample[0] - 127.5) / 128;
      data[plane + di] = (sample[1] - 127.5) / 128;
      data[2 * plane + di] = (sample[2] - 127.5) / 128;
    }
  }
  return { data, mapX: nw / w, mapY: nh / h };
}

/** Map detections from 640 input space back to source pixel coordinates. */
export function mapDetections(
  detections: FaceDetection[],
  mapX: number,
  mapY: number,
  srcW: number,
  srcH: number,
): FaceDetection[] {
  return detections.map((d) => ({
    score: d.score,
    box: [
      clamp(d.box[0] / mapX, 0, srcW),
      clamp(d.box[1] / mapY, 0, srcH),
      clamp(d.box[2] / mapX, 0, srcW),
      clamp(d.box[3] / mapY, 0, srcH),
    ],
    kps: d.kps.map((v, i) => (i % 2 === 0 ? clamp(v / mapX, 0, srcW) : clamp(v / mapY, 0, srcH))),
  }));
}

// --- Affine similarity -------------------------------------------------------

/** u = a*x + b*y + c ; v = d*x + e*y + f */
export interface Affine {
  a: number;
  b: number;
  c: number;
  d: number;
  e: number;
  f: number;
}

const ARC_TEMPLATE_112: [number, number][] = [
  [38.2946, 51.6963],
  [73.5318, 51.5014],
  [56.0252, 71.7366],
  [41.5493, 92.3655],
  [70.7299, 92.2041],
];

export function faceTemplate(size = 512): [number, number][] {
  const k = size / 112;
  return ARC_TEMPLATE_112.map(([x, y]) => [x * k, y * k]);
}

function solveLinear4(A: number[][], b: number[]): number[] {
  const n = b.length;
  const m = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(m[r][col]) > Math.abs(m[pivot][col])) pivot = r;
    }
    if (Math.abs(m[pivot][col]) < 1e-12) throw new Error('Degenerate alignment system');
    [m[col], m[pivot]] = [m[pivot], m[col]];
    const pv = m[col][col];
    for (let c = col; c <= n; c++) m[col][c] /= pv;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const factor = m[r][col];
      if (factor === 0) continue;
      for (let c = col; c <= n; c++) m[r][c] -= factor * m[col][c];
    }
  }
  return m.map((row) => row[n]);
}

/**
 * Least-squares 2D similarity transform (rotation + uniform scale, no
 * reflection) mapping `src` points to `dst` points.
 */
export function estimateSimilarity(src: [number, number][], dst: [number, number][]): Affine {
  // Unknowns p = [A, B, C, D]:
  //   u = A*x - B*y + C
  //   v = B*x + A*y + D
  const A: number[][] = [
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
  ];
  const b = [0, 0, 0, 0];
  for (let i = 0; i < src.length; i++) {
    const [x, y] = src[i];
    const [u, v] = dst[i];
    const r1 = [x, -y, 1, 0];
    const r2 = [y, x, 0, 1];
    for (let p = 0; p < 4; p++) {
      for (let q = 0; q < 4; q++) {
        A[p][q] += r1[p] * r1[q] + r2[p] * r2[q];
      }
      b[p] += r1[p] * u + r2[p] * v;
    }
  }
  const [pA, pB, pC, pD] = solveLinear4(A, b);
  return { a: pA, b: -pB, c: pC, d: pB, e: pA, f: pD };
}

export function invertAffine(m: Affine): Affine {
  const det = m.a * m.e - m.b * m.d;
  if (Math.abs(det) < 1e-12) throw new Error('Singular affine matrix');
  const a = m.e / det;
  const b = -m.b / det;
  const d = -m.d / det;
  const e = m.a / det;
  return {
    a,
    b,
    c: -(a * m.c + b * m.f),
    d,
    e,
    f: -(d * m.c + e * m.f),
  };
}

/**
 * Warp a source raster into an outW x outH canvas. `dstToSrc` maps output
 * coordinates (u, v) to source coordinates. Out-of-bounds pixels are black.
 */
export function warpAffineRaster(src: Raster, dstToSrc: Affine, outW: number, outH: number): Raster {
  const out = createRaster(outW, outH);
  const sample: [number, number, number, number] = [0, 0, 0, 0];
  for (let v = 0; v < outH; v++) {
    for (let u = 0; u < outW; u++) {
      const x = dstToSrc.a * u + dstToSrc.b * v + dstToSrc.c;
      const y = dstToSrc.d * u + dstToSrc.e * v + dstToSrc.f;
      const di = (v * outW + u) * 4;
      if (x < -0.5 || y < -0.5 || x > src.width - 0.5 || y > src.height - 0.5) {
        out.data[di] = 0;
        out.data[di + 1] = 0;
        out.data[di + 2] = 0;
        out.data[di + 3] = 255;
        continue;
      }
      bilinearSample(src, x, y, sample);
      out.data[di] = clamp(sample[0], 0, 255);
      out.data[di + 1] = clamp(sample[1], 0, 255);
      out.data[di + 2] = clamp(sample[2], 0, 255);
      out.data[di + 3] = 255;
    }
  }
  return out;
}

/** Extract the 512x512 aligned face crop for a detection. */
export function alignFace(src: Raster, detection: FaceDetection, size = 512): { crop: Raster; toFace: Affine } {
  const pts: [number, number][] = [];
  for (let i = 0; i < 5; i++) pts.push([detection.kps[i * 2], detection.kps[i * 2 + 1]]);
  const toFace = estimateSimilarity(pts, faceTemplate(size));
  const crop = warpAffineRaster(src, invertAffine(toFace), size, size);
  return { crop, toFace };
}

function smoothstep01(t: number): number {
  const x = clamp(t, 0, 1);
  return x * x * (3 - 2 * x);
}

/**
 * Blend a restored 512x512 face back into `target` (mutates target RGB, keeps
 * its alpha) using the inverse of the alignment. The crop border is feathered
 * by `featherPx` pixels at 512 scale.
 */
export function pasteRestoredFace(
  target: Raster,
  restored: Raster,
  toFace: Affine,
  strength: number,
  featherPx: number,
): void {
  const size = restored.width;
  const back = invertAffine(toFace);
  const corners: [number, number][] = [
    [0, 0],
    [size, 0],
    [0, size],
    [size, size],
  ];
  let minX = target.width;
  let minY = target.height;
  let maxX = -1;
  let maxY = -1;
  for (const [u, v] of corners) {
    const x = back.a * u + back.b * v + back.c;
    const y = back.d * u + back.e * v + back.f;
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minY = Math.min(minY, y);
    maxY = Math.max(maxY, y);
  }
  const x0 = clamp(Math.floor(minX) - 1, 0, target.width - 1);
  const y0 = clamp(Math.floor(minY) - 1, 0, target.height - 1);
  const x1 = clamp(Math.ceil(maxX) + 1, 0, target.width);
  const y1 = clamp(Math.ceil(maxY) + 1, 0, target.height);
  const str = clamp(strength, 0, 1);
  const feather = Math.max(0, featherPx);
  const rw = restored.width;
  const rh = restored.height;
  const rd = restored.data;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const u = toFace.a * x + toFace.b * y + toFace.c;
      const v = toFace.d * x + toFace.e * y + toFace.f;
      if (u < 0 || v < 0 || u > rw - 1 || v > rh - 1) continue;
      const edge = Math.min(u, rw - 1 - u, v, rh - 1 - v);
      const mask = feather > 0.01 ? smoothstep01(edge / feather) : 1;
      const blend = str * mask;
      if (blend <= 0.0005) continue;
      const ux = Math.floor(u);
      const uy = Math.floor(v);
      const fx = u - ux;
      const fy = v - uy;
      const ux1 = Math.min(rw - 1, ux + 1);
      const uy1 = Math.min(rh - 1, uy + 1);
      const i00 = (uy * rw + ux) * 4;
      const i10 = (uy * rw + ux1) * 4;
      const i01 = (uy1 * rw + ux) * 4;
      const i11 = (uy1 * rw + ux1) * 4;
      const di = (y * target.width + x) * 4;
      for (let c = 0; c < 3; c++) {
        const top = rd[i00 + c] * (1 - fx) + rd[i10 + c] * fx;
        const bot = rd[i01 + c] * (1 - fx) + rd[i11 + c] * fx;
        const rv = top * (1 - fy) + bot * fy;
        target.data[di + c] = target.data[di + c] + (rv - target.data[di + c]) * blend;
      }
    }
  }
}
