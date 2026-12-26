import { chromaHintAlpha, despillInPlace, keyRgb, postProcessKeyAlpha, resolveSpillChannel } from '../lib/chroma';
import { resizeFloatPlane } from '../lib/depthBlur';
import { clamp, resizeRaster } from '../lib/raster';
import { corridorBucket, pickCorridorModel, resolveProvider } from '../lib/modelRegistry';
import type { CorridorKeyOptions, Raster } from '../lib/types';
import { configureOrt, getSession, ort } from './ortCommon';
import type { WorkerHooks, WorkerRequest, WorkerResponse } from './protocol';

const scope = self as unknown as {
  onmessage: ((ev: MessageEvent<WorkerRequest>) => void) | null;
  postMessage(msg: WorkerResponse, transfer?: Transferable[]): void;
};

function makeHooks(req: WorkerRequest): WorkerHooks {
  return {
    progress: (fraction, stage) => scope.postMessage({ id: req.id, type: 'progress', fraction: clamp(fraction, 0, 1), stage }),
    log: (level, text) => scope.postMessage({ id: req.id, type: 'log', level, text }),
  };
}

const MEAN = [0.485, 0.456, 0.406];
const STD = [0.229, 0.224, 0.225];

async function handle(req: WorkerRequest): Promise<void> {
  const { raster, options } = req.payload as { raster: Raster; options: CorridorKeyOptions };
  configureOrt(req.runtime, req.caps);
  const hooks = makeHooks(req);
  const provider = resolveProvider(options.engine, req.runtime, req.caps);
  const spec = pickCorridorModel(options.model);
  const size = corridorBucket(options.model);

  hooks.progress(0.02, `Preparing CorridorKey model (${spec.label})`);
  const loaded = await getSession(spec, provider, req.runtime, req.caps, hooks);

  hooks.progress(0.8, `Resampling image to ${size} x ${size} and building the alpha hint`);
  const small = resizeRaster(raster, size, size, 'bilinear');
  const plane = size * size;
  // 4 channels: ImageNet-normalised sRGB + the coarse linear alpha hint.
  const planes = new Float32Array(4 * plane);
  for (let i = 0; i < plane; i++) {
    planes[i] = (small.data[i * 4] / 255 - MEAN[0]) / STD[0];
    planes[plane + i] = (small.data[i * 4 + 1] / 255 - MEAN[1]) / STD[1];
    planes[2 * plane + i] = (small.data[i * 4 + 2] / 255 - MEAN[2]) / STD[2];
  }

  const key = keyRgb(options.keyColor);
  let hintUsed = 'chroma';
  if (options.hintMode === 'alpha') {
    const alphaSrc = new Float32Array(raster.width * raster.height);
    for (let i = 0; i < alphaSrc.length; i++) alphaSrc[i] = raster.data[i * 4 + 3] / 255;
    const hint = resizeFloatPlane(alphaSrc, raster.width, raster.height, size, size);
    let sum = 0;
    for (let i = 0; i < plane; i++) sum += hint[i];
    const coverage = sum / plane;
    if (coverage > 0.985 || coverage < 0.005) {
      hooks.log(
        'warn',
        `Alpha hint is ${(coverage * 100).toFixed(1)}% foreground (expected a rough subject mask); generating a coarse hint from ${options.keyColor} instead.`,
      );
      const fallback = chromaHintAlpha(small, key, options.hintTolerance, options.hintSoftness);
      planes.set(fallback, 3 * plane);
      hintUsed = 'chroma (alpha was unusable)';
    } else {
      planes.set(hint, 3 * plane);
      hintUsed = 'alpha channel';
    }
  } else {
    const hint = chromaHintAlpha(small, key, options.hintTolerance, options.hintSoftness);
    planes.set(hint, 3 * plane);
    hintUsed = `chroma key hint (${options.keyColor})`;
  }

  hooks.progress(0.86, `Running CorridorKey v1 at ${size} x ${size} on ${loaded.provider}`);
  const results = await loaded.session.run({
    input_rgb_hint: new ort.Tensor('float32', planes, [1, 4, size, size]),
  });
  const alphaTensor = results['alpha'];
  const fgTensor = results['fg'];
  if (!alphaTensor || !fgTensor) {
    throw new Error(`CorridorKey output tensors missing (got ${Object.keys(results).join(', ')})`);
  }
  const alphaSmall = alphaTensor.data as Float32Array;
  const fgSmall = fgTensor.data as Float32Array;
  if (alphaSmall.length < plane || fgSmall.length < 3 * plane) {
    throw new Error('CorridorKey returned unexpected tensor sizes');
  }

  hooks.progress(0.93, 'Upsampling alpha and foreground to full resolution');
  const W = raster.width;
  const H = raster.height;
  const n = W * H;
  const alphaFull = resizeFloatPlane(alphaSmall, size, size, W, H);
  for (let i = 0; i < n; i++) alphaFull[i] = clamp(alphaFull[i], 0, 1);
  const fgFull: Float32Array[] = [];
  for (let c = 0; c < 3; c++) {
    const channel = new Float32Array(plane);
    const offset = c * plane;
    for (let i = 0; i < plane; i++) channel[i] = fgSmall[offset + i];
    fgFull.push(resizeFloatPlane(channel, size, size, W, H));
  }

  hooks.progress(0.97, 'Cleaning the matte and despilling the foreground');
  const alpha = postProcessKeyAlpha(alphaFull, W, H, {
    despeckle: options.despeckle,
    feather: options.feather,
    preserveAlpha: options.preserveAlpha,
    sourceRgba: raster.data,
  });
  const data = new Uint8ClampedArray(n * 4);
  for (let i = 0; i < n; i++) {
    data[i * 4] = clamp(fgFull[0][i], 0, 1) * 255;
    data[i * 4 + 1] = clamp(fgFull[1][i], 0, 1) * 255;
    data[i * 4 + 2] = clamp(fgFull[2][i], 0, 1) * 255;
    data[i * 4 + 3] = clamp(alpha[i], 0, 1) * 255;
  }
  const screenChannel = resolveSpillChannel(options.spillChannel, key);
  despillInPlace(data, n, screenChannel, clamp(options.despill, 0, 1));

  const out: Raster = { width: W, height: H, data };
  scope.postMessage(
    {
      id: req.id,
      type: 'done',
      result: {
        raster: out,
        note: `CorridorKey v1 ${options.model} on ${loaded.provider}; hint: ${hintUsed}; despill ${options.despill} on ${['red', 'green', 'blue'][screenChannel]}`,
      },
    },
    [data.buffer],
  );
}

scope.onmessage = (ev: MessageEvent<WorkerRequest>) => {
  const req = ev.data;
  handle(req).catch((err) => {
    scope.postMessage({
      id: req.id,
      type: 'error',
      message: err instanceof Error ? err.message : String(err),
    });
  });
};
