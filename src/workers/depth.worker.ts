import { applyDepthBlur } from '../lib/depthBlur';
import { resizeFloatPlane } from '../lib/depthBlur';
import { clamp, resizeRaster } from '../lib/raster';
import { pickDepthModel, resolveProvider } from '../lib/modelRegistry';
import type { DepthBlurOptions, Raster } from '../lib/types';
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

async function handle(req: WorkerRequest): Promise<void> {
  const { raster, options } = req.payload as { raster: Raster; options: DepthBlurOptions };
  configureOrt(req.runtime, req.caps);
  const hooks = makeHooks(req);
  const provider = resolveProvider(options.engine, req.runtime, req.caps);
  const spec = pickDepthModel(provider, req.caps);

  hooks.progress(0.02, `Preparing depth model (${spec.label})`);
  const loaded = await getSession(spec, provider, req.runtime, req.caps, hooks);

  hooks.progress(0.8, 'Estimating depth');
  const side = Math.max(14, Math.floor(clamp(Math.round(options.inputSize), 14, 700) / 14) * 14);
  const small = resizeRaster(raster, side, side, 'bilinear');
  const plane = side * side;
  const planes = new Float32Array(3 * plane);
  const MEAN = [0.485, 0.456, 0.406];
  const STD = [0.229, 0.224, 0.225];
  for (let i = 0; i < plane; i++) {
    planes[i] = (small.data[i * 4] / 255 - MEAN[0]) / STD[0];
    planes[plane + i] = (small.data[i * 4 + 1] / 255 - MEAN[1]) / STD[1];
    planes[2 * plane + i] = (small.data[i * 4 + 2] / 255 - MEAN[2]) / STD[2];
  }

  const results = await loaded.session.run({
    pixel_values: new ort.Tensor('float32', planes, [1, 3, side, side]),
  });
  const outKey = Object.keys(results)[0];
  const out = results[outKey];
  const raw = out.data as Float32Array;
  if (raw.length < plane) throw new Error(`Depth model returned ${raw.length} values, expected ${plane}`);

  // Normalise relative inverse depth to 0..1 (1 = nearest, as predicted).
  let mn = Infinity;
  let mx = -Infinity;
  for (let i = 0; i < plane; i++) {
    if (raw[i] < mn) mn = raw[i];
    if (raw[i] > mx) mx = raw[i];
  }
  const range = mx - mn || 1;
  const norm = new Float32Array(plane);
  for (let i = 0; i < plane; i++) norm[i] = (raw[i] - mn) / range;
  const depthFull = resizeFloatPlane(norm, side, side, raster.width, raster.height);

  hooks.progress(0.88, 'Applying depth of field blur');
  const outRaster = applyDepthBlur(
    raster,
    depthFull,
    {
      focusX: options.focusX,
      focusY: options.focusY,
      focusRange: options.focusRange,
      falloff: options.falloff,
      maxBlur: options.maxBlur,
      layers: options.layers,
    },
    (fraction) => hooks.progress(0.88 + fraction * 0.12, `Blending depth blur layers ${(fraction * 100).toFixed(0)}%`),
  );

  const transfers: Transferable[] = [outRaster.data.buffer];
  const result: Record<string, unknown> = {
    raster: outRaster,
    note: `Depth from ${spec.label} (${side}x${side}) on ${loaded.provider}; raw range ${mn.toFixed(3)}..${mx.toFixed(3)}`,
  };
  if (options.keepDepthMap) {
    result.depthMap = { data: depthFull, width: raster.width, height: raster.height };
    transfers.push(depthFull.buffer);
  }
  scope.postMessage({ id: req.id, type: 'done', result }, transfers);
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
