import { refineMatte } from '../lib/alpha';
import { clamp, resizeRaster } from '../lib/raster';
import { resizeFloatPlane } from '../lib/depthBlur';
import { MODEL_BY_ID, pickCutoutModel, resolveProvider, type ModelSpec } from '../lib/modelRegistry';
import type { CutoutOptions, Raster, ResolvedProvider } from '../lib/types';
import { configureOrt, getSession, ort, type LoadedSession } from './ortCommon';
import type { WorkerHooks, WorkerRequest, WorkerResponse } from './protocol';

const scope = self as unknown as {
  onmessage: ((ev: MessageEvent<WorkerRequest>) => void) | null;
  postMessage(msg: WorkerResponse, transfer?: Transferable[]): void;
};

const MODEL_SIDE = 1024;

function makeHooks(req: WorkerRequest): WorkerHooks {
  return {
    progress: (fraction, stage) => scope.postMessage({ id: req.id, type: 'progress', fraction: clamp(fraction, 0, 1), stage }),
    log: (level, text) => scope.postMessage({ id: req.id, type: 'log', level, text }),
  };
}

/** Run the segmentation network and return a 1024x1024 0..1 matte. */
async function inferMatte(
  loaded: LoadedSession,
  raster: Raster,
  hooks: WorkerHooks,
  baseProgress: number,
): Promise<Float32Array> {
  const spec = loaded.spec;
  hooks.progress(0.86, 'Resampling image to 1024 x 1024');
  const small = resizeRaster(raster, MODEL_SIDE, MODEL_SIDE, 'bilinear');
  const plane = MODEL_SIDE * MODEL_SIDE;
  const planes = new Float32Array(3 * plane);
  const family = spec.family;
  const MEAN = [0.485, 0.456, 0.406];
  const STD = [0.229, 0.224, 0.225];
  for (let i = 0; i < plane; i++) {
    const r = small.data[i * 4];
    const g = small.data[i * 4 + 1];
    const b = small.data[i * 4 + 2];
    if (family === 'birefnet-lite') {
      planes[i] = (r / 255 - MEAN[0]) / STD[0];
      planes[plane + i] = (g / 255 - MEAN[1]) / STD[1];
      planes[2 * plane + i] = (b / 255 - MEAN[2]) / STD[2];
    } else if (family === 'ormbg') {
      // ORMBG processor: rescale to 0..1 only, no mean/std normalisation.
      planes[i] = r / 255;
      planes[plane + i] = g / 255;
      planes[2 * plane + i] = b / 255;
    } else {
      // IS-Net processor: no rescale, mean 128, std 256 on 0..255 values.
      planes[i] = (r - 128) / 256;
      planes[plane + i] = (g - 128) / 256;
      planes[2 * plane + i] = (b - 128) / 256;
    }
  }

  hooks.progress(baseProgress, `Running ${spec.label} on ${loaded.provider}`);
  const inputName = family === 'birefnet-lite' ? 'input_image' : family === 'ormbg' ? 'pixel_values' : 'input';
  const results = await loaded.session.run({
    [inputName]: new ort.Tensor('float32', planes, [1, 3, MODEL_SIDE, MODEL_SIDE]),
  });
  const outKey = Object.keys(results)[0];
  const out = results[outKey];
  const raw = out.data as Float32Array;
  if (raw.length < plane) throw new Error(`Cutout model returned ${raw.length} values, expected ${plane}`);

  // BiRefNet outputs logits (sigmoid); IS-Net and ORMBG already output probabilities.
  const matte = new Float32Array(plane);
  if (family === 'birefnet-lite') {
    for (let i = 0; i < plane; i++) {
      const v = clamp(raw[i], -30, 30);
      matte[i] = 1 / (1 + Math.exp(-v));
    }
  } else {
    for (let i = 0; i < plane; i++) matte[i] = clamp(raw[i], 0, 1);
  }
  return matte;
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function handle(req: WorkerRequest): Promise<void> {
  const { raster, options } = req.payload as { raster: Raster; options: CutoutOptions };
  configureOrt(req.runtime, req.caps);
  const hooks = makeHooks(req);
  const provider = resolveProvider(options.engine, req.runtime, req.caps);
  const primary = pickCutoutModel(options.model, provider, req.caps);

  hooks.progress(0.02, `Preparing matte model (${primary.label})`);
  let loaded = await getSession(primary, provider, req.runtime, req.caps, hooks);
  let matte: Float32Array | undefined;
  try {
    matte = await inferMatte(loaded, raster, hooks, 0.9);
  } catch (err) {
    // GPU shaders can fail at run time on adapters with small limits even when
    // the session was created (for example "too many storage buffers"). Fall
    // back to CPU models instead of failing the pipeline.
    const tried = new Set<string>([primary.id]);
    const candidates: { id: string; provider: ResolvedProvider }[] = [
      { id: 'ormbg-fp16', provider: 'wasm' },
      { id: 'isnet-int8', provider: 'wasm' },
    ];
    let lastErr: unknown = err;
    let recovered = false;
    for (const cand of candidates) {
      if (tried.has(cand.id)) continue;
      tried.add(cand.id);
      const fallback = MODEL_BY_ID[cand.id];
      if (!fallback) continue;
      hooks.log(
        'warn',
        `${primary.label} failed on ${loaded.provider}: ${describeError(lastErr).split('\n')[0]} Trying ${fallback.label} on ${cand.provider}.`,
      );
      try {
        loaded = await getSession(fallback, cand.provider, req.runtime, req.caps, hooks);
        matte = await inferMatte(loaded, raster, hooks, 0.9);
        recovered = true;
        break;
      } catch (nextErr) {
        lastErr = nextErr;
        hooks.log('warn', `${fallback.label} also failed: ${describeError(nextErr).split('\n')[0]}`);
      }
    }
    if (!recovered || !matte) throw lastErr;
  }
  if (!matte) throw new Error('Cutout produced no matte');
  const usedSpec: ModelSpec = loaded.spec;

  hooks.progress(0.96, 'Refining matte edges');
  const maskFull = resizeFloatPlane(matte, MODEL_SIDE, MODEL_SIDE, raster.width, raster.height);
  const refined = refineMatte(raster, maskFull, {
    feather: options.feather,
    shift: options.shift,
    contrast: options.contrast,
    gamma: options.gamma,
    blackPoint: options.blackPoint,
    whitePoint: options.whitePoint,
    invert: options.invert,
    preserveAlpha: options.preserveAlpha,
    minIsland: options.minIsland,
    decontaminate: options.decontaminate,
    decontaminateRadius: options.decontaminateRadius,
  });

  scope.postMessage(
    {
      id: req.id,
      type: 'done',
      result: {
        raster: refined.raster,
        note: `Matte from ${usedSpec.label} on ${loaded.provider}`,
      },
    },
    [refined.raster.data.buffer],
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
