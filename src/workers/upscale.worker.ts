import { clamp } from '../lib/raster';
import { pickUpscaleModel, resolveProvider } from '../lib/modelRegistry';
import { upscaleRaster } from '../lib/upscaleCore';
import type { Raster, UpscaleOptions } from '../lib/types';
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
  const { raster, options } = req.payload as { raster: Raster; options: UpscaleOptions };
  configureOrt(req.runtime, req.caps);
  const hooks = makeHooks(req);
  const provider = resolveProvider(options.engine, req.runtime, req.caps);
  const spec = pickUpscaleModel(options.model, provider, req.caps);

  hooks.progress(0.02, `Preparing upscaler (${spec.label})`);
  const loaded = await getSession(spec, provider, req.runtime, req.caps, hooks);
  hooks.progress(0.84, 'Upscaling tiles');

  const opts: UpscaleOptions = {
    ...options,
    tileSize: options.tileSize > 0 ? options.tileSize : loaded.provider === 'webgpu' ? 128 : 64,
  };
  let modelNote = '';

  const run = async (planes: Float32Array, width: number, height: number): Promise<Float32Array> => {
    const out = await loaded.session.run({
      input: new ort.Tensor('float32', planes, [1, 3, height, width]),
    });
    const key = Object.keys(out)[0];
    const t = out[key];
    if (!(t.data instanceof Float32Array)) {
      throw new Error(`Upscaler output is not float32 (${String(t.type)})`);
    }
    return t.data;
  };

  const { raster: out, plan } = await upscaleRaster(raster, opts, run, (fraction) => {
    hooks.progress(0.84 + fraction * 0.16, `Upscaling tiles ${(fraction * 100).toFixed(0)}%`);
  });

  const bits: string[] = [`${spec.label} on ${loaded.provider}`, `tile ${opts.tileSize} px + ${opts.tilePad} px context`, `${plan.passes} pass${plan.passes > 1 ? 'es' : ''}`];
  if (plan.message) bits.push(plan.message);
  modelNote = bits.join('; ');

  scope.postMessage(
    {
      id: req.id,
      type: 'done',
      result: {
        raster: out,
        note: modelNote,
        plan,
      },
    },
    [out.data.buffer],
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
