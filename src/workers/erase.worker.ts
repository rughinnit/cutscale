import { maskHasContent } from '../lib/alpha';
import { clamp } from '../lib/raster';
import { blendEraseOutput, buildEraseInputs, eraseWorkSize, planEraseRegion, prepareEraseMask } from '../lib/inpaint';
import { pickEraseModel } from '../lib/modelRegistry';
import type { EraseOptions, MaskRaster, Raster, ResolvedProvider } from '../lib/types';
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
  const { raster, mask, options } = req.payload as {
    raster: Raster;
    mask: MaskRaster | null;
    options: EraseOptions;
  };
  configureOrt(req.runtime, req.caps);
  const hooks = makeHooks(req);

  const skip = (note: string) => {
    scope.postMessage({ id: req.id, type: 'done', result: { raster, note } }, [raster.data.buffer]);
  };
  if (!mask || !maskHasContent(mask)) {
    skip('Eraser skipped: no mask painted yet.');
    return;
  }

  const spec = pickEraseModel(options);
  const requested = options.engine !== 'auto' ? options.engine : req.runtime.provider;
  const provider: ResolvedProvider =
    requested === 'auto' ? spec.providers[0] : requested === 'webgpu' && !req.caps.webgpu ? 'wasm' : requested;

  hooks.progress(0.02, `Preparing eraser (${spec.label})`);
  const loaded = await getSession(spec, provider, req.runtime, req.caps, hooks);

  hooks.progress(0.84, 'Building inpainting crop');
  const eraseMask = prepareEraseMask(mask, raster.width, raster.height, options.maskGrow);
  const region = planEraseRegion(raster.width, raster.height, eraseMask, options);
  if (!region) {
    skip('Eraser skipped: mask is empty after resizing.');
    return;
  }
  const { w: workW, h: workH } = eraseWorkSize(region, options.workSize);
  const inputs = buildEraseInputs(raster, eraseMask, region, workW, workH);

  hooks.progress(0.88, `Inpainting ${workW} x ${workH} region with MI-GAN on ${loaded.provider}`);
  const feeds: Record<string, ort.Tensor> = {
    image: new ort.Tensor('uint8', inputs.image, [1, 3, workH, workW]),
    mask: new ort.Tensor('uint8', inputs.keep, [1, 1, workH, workW]),
  };
  const results = await loaded.session.run(feeds);
  const outTensor = results[Object.keys(results)[0]];
  const data = outTensor.data;
  if (!(data instanceof Uint8Array) || data.length < 3 * workW * workH) {
    throw new Error(`MI-GAN returned an unexpected output (${data?.constructor?.name}, ${data?.length} bytes)`);
  }

  hooks.progress(0.97, 'Blending inpainted region');
  const out = blendEraseOutput(raster, data, workW, workH, region, eraseMask, options);

  scope.postMessage(
    {
      id: req.id,
      type: 'done',
      result: {
        raster: out,
        note: `MI-GAN on ${loaded.provider}; ${workW}x${workH} work size; region ${region.x},${region.y} ${region.width}x${region.height}`,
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
