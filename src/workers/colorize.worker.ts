import { applyColorization, buildColorizeGreyInput } from '../lib/colorize';
import { clamp } from '../lib/raster';
import { pickColorizeModel } from '../lib/modelRegistry';
import type { ColorizeOptions, Raster, ResolvedProvider } from '../lib/types';
import { configureOrt, getSession, ort } from './ortCommon';
import type { WorkerHooks, WorkerRequest, WorkerResponse } from './protocol';

const scope = self as unknown as {
  onmessage: ((ev: MessageEvent<WorkerRequest>) => void) | null;
  postMessage(msg: WorkerResponse, transfer?: Transferable[]): void;
};

const SIDE = 512;

function makeHooks(req: WorkerRequest): WorkerHooks {
  return {
    progress: (fraction, stage) => scope.postMessage({ id: req.id, type: 'progress', fraction: clamp(fraction, 0, 1), stage }),
    log: (level, text) => scope.postMessage({ id: req.id, type: 'log', level, text }),
  };
}

async function handle(req: WorkerRequest): Promise<void> {
  const { raster, options } = req.payload as { raster: Raster; options: ColorizeOptions };
  configureOrt(req.runtime, req.caps);
  const hooks = makeHooks(req);
  const spec = pickColorizeModel();
  const requested = options.engine !== 'auto' ? options.engine : req.runtime.provider;
  const provider: ResolvedProvider =
    requested === 'auto' ? spec.providers[0] : requested === 'webgpu' && !req.caps.webgpu ? 'wasm' : requested;

  hooks.progress(0.02, `Preparing colorizer (${spec.label})`);
  const loaded = await getSession(spec, provider, req.runtime, req.caps, hooks);

  hooks.progress(0.8, 'Converting image to Lab lightness');
  const { grey } = buildColorizeGreyInput(raster, SIDE);
  const plane = SIDE * SIDE;
  const planes = new Float32Array(3 * plane);
  for (let i = 0; i < plane; i++) {
    const v = grey[i * 4] / 255;
    planes[i] = v;
    planes[plane + i] = v;
    planes[2 * plane + i] = v;
  }

  hooks.progress(0.86, `Predicting Lab colours with DDColor on ${loaded.provider}`);
  const results = await loaded.session.run({
    input: new ort.Tensor('float32', planes, [1, 3, SIDE, SIDE]),
  });
  const out = results[Object.keys(results)[0]];
  const ab = out.data as Float32Array;
  if (ab.length < 2 * plane) throw new Error(`DDColor returned ${ab.length} values, expected ${2 * plane}`);

  hooks.progress(0.94, 'Merging predicted chroma with full-resolution lightness');
  const outRaster = applyColorization(raster, ab, SIDE, SIDE, {
    colorScale: options.colorScale,
    maxChroma: options.maxChroma,
    faintThreshold: options.faintThreshold,
    saturation: options.saturation,
    blend: options.blend,
  });

  scope.postMessage(
    {
      id: req.id,
      type: 'done',
      result: {
        raster: outRaster,
        note: `DDColor Tiny on ${loaded.provider}; scale ${options.colorScale}, maxChroma ${options.maxChroma}, faint ${options.faintThreshold}`,
      },
    },
    [outRaster.data.buffer],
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
