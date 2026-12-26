import { alignFace, buildScrfdInput, decodeScrfd, mapDetections, pasteRestoredFace, type FaceDetection, type ScrfdOutputs } from '../lib/faces';
import { clamp, createRaster } from '../lib/raster';
import { pickFaceModels } from '../lib/modelRegistry';
import type { FaceRestoreOptions, Raster, ResolvedProvider } from '../lib/types';
import { configureOrt, getSession, ort } from './ortCommon';
import type { WorkerHooks, WorkerRequest, WorkerResponse } from './protocol';

const scope = self as unknown as {
  onmessage: ((ev: MessageEvent<WorkerRequest>) => void) | null;
  postMessage(msg: WorkerResponse, transfer?: Transferable[]): void;
};

const FACE_SIZE = 512;

function makeHooks(req: WorkerRequest): WorkerHooks {
  return {
    progress: (fraction, stage) => scope.postMessage({ id: req.id, type: 'progress', fraction: clamp(fraction, 0, 1), stage }),
    log: (level, text) => scope.postMessage({ id: req.id, type: 'log', level, text }),
  };
}

async function handle(req: WorkerRequest): Promise<void> {
  const { raster, options } = req.payload as { raster: Raster; options: FaceRestoreOptions };
  configureOrt(req.runtime, req.caps);
  const hooks = makeHooks(req);
  const { detector, restorer } = pickFaceModels();
  const requested = options.engine !== 'auto' ? options.engine : req.runtime.provider;
  const provider: ResolvedProvider =
    requested === 'auto' ? detector.providers[0] : requested === 'webgpu' && !req.caps.webgpu ? 'wasm' : requested;

  hooks.progress(0.01, `Preparing face detector (${detector.label})`);
  const detSession = await getSession(detector, provider, req.runtime, req.caps, hooks);
  hooks.progress(0.25, `Preparing face restorer (${restorer.label})`);
  const resSession = await getSession(restorer, detSession.provider, req.runtime, req.caps, hooks);

  hooks.progress(0.8, 'Detecting faces with SCRFD');
  const { data: detInput, mapX, mapY } = buildScrfdInput(raster);
  const detOut = await detSession.session.run({
    'input.1': new ort.Tensor('float32', detInput, [1, 3, 640, 640]),
  });
  const outputs: ScrfdOutputs = {};
  for (const key of Object.keys(detOut)) {
    outputs[key] = detOut[key].data as Float32Array;
  }
  const rawDets = decodeScrfd(outputs, clamp(options.detThreshold, 0.05, 0.95), clamp(options.nmsThreshold, 0.05, 0.95));
  const dets: FaceDetection[] = mapDetections(rawDets, mapX, mapY, raster.width, raster.height).filter(
    (d) => Math.max(d.box[2] - d.box[0], d.box[3] - d.box[1]) >= Math.max(0, options.minFacePx),
  );
  const limit = clamp(Math.round(options.maxFaces), 1, 20);
  const chosen = dets.slice(0, limit);

  if (chosen.length === 0) {
    hooks.log('info', `SCRFD found ${rawDets.length} candidate(s) but none passed the size filter (min ${options.minFacePx} px).`);
    scope.postMessage(
      { id: req.id, type: 'done', result: { raster, faces: 0, note: 'No faces passed the detector thresholds; image unchanged.' } },
      [raster.data.buffer],
    );
    return;
  }

  const out = {
    width: raster.width,
    height: raster.height,
    data: new Uint8ClampedArray(raster.data),
  };
  const plane = FACE_SIZE * FACE_SIZE;

  for (let i = 0; i < chosen.length; i++) {
    const det = chosen[i];
    hooks.progress(0.82 + ((i + 0.2) / chosen.length) * 0.16, `Aligning face ${i + 1} / ${chosen.length} (score ${det.score.toFixed(2)})`);
    const { crop, toFace } = alignFace(raster, det, FACE_SIZE);
    const planes = new Float32Array(3 * plane);
    for (let p = 0; p < plane; p++) {
      planes[p] = crop.data[p * 4] / 127.5 - 1;
      planes[plane + p] = crop.data[p * 4 + 1] / 127.5 - 1;
      planes[2 * plane + p] = crop.data[p * 4 + 2] / 127.5 - 1;
    }
    hooks.progress(0.84 + ((i + 0.4) / chosen.length) * 0.16, `Restoring face ${i + 1} / ${chosen.length} with GFPGAN on ${resSession.provider}`);
    const res = await resSession.session.run({
      input: new ort.Tensor('float32', planes, [1, 3, FACE_SIZE, FACE_SIZE]),
    });
    const t = res[Object.keys(res)[0]];
    const restoredRaw = t.data as Float32Array;
    if (restoredRaw.length < 3 * plane) {
      throw new Error(`GFPGAN returned ${restoredRaw.length} values, expected ${3 * plane}`);
    }
    // GFPGAN output: RGB in [-1, 1] -> 0..255.
    const restored = createRaster(FACE_SIZE, FACE_SIZE);
    for (let p = 0; p < plane; p++) {
      restored.data[p * 4] = clamp((restoredRaw[p] + 1) * 127.5, 0, 255);
      restored.data[p * 4 + 1] = clamp((restoredRaw[plane + p] + 1) * 127.5, 0, 255);
      restored.data[p * 4 + 2] = clamp((restoredRaw[2 * plane + p] + 1) * 127.5, 0, 255);
      restored.data[p * 4 + 3] = 255;
    }
    pasteRestoredFace(out, restored, toFace, clamp(options.strength, 0, 1), clamp(options.feather, 0, 200));
  }

  scope.postMessage(
    {
      id: req.id,
      type: 'done',
      result: {
        raster: out,
        faces: chosen.length,
        note: `Restored ${chosen.length} face(s) with GFPGAN v1.4 on ${resSession.provider}; detector threshold ${options.detThreshold}, strength ${options.strength}`,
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
