import { chromaKeyRaster } from './chroma';
import { composeRaster } from './composite';
import { enhanceRaster } from './enhance';
import { applyGeometry } from './geometry';
import { cloneRaster } from './raster';
import { applyResize } from './resize';
import { callWorker } from './workers';
import type {
  Capabilities,
  ChromaKeyOptions,
  CorridorKeyOptions,
  CutoutOptions,
  DepthBlurOptions,
  EraseOptions,
  ExecuteProgress,
  ExecuteResult,
  FaceRestoreOptions,
  GeometryOptions,
  LogLevel,
  Pipeline,
  Raster,
  RuntimeSettings,
  StepId,
  StepResultInfo,
  UpscaleOptions,
  ColorizeOptions,
  CompositeOptions,
  EnhanceOptions,
  ResizeOptions,
  MaskRaster,
} from './types';
import { STEP_TITLES } from './steps';

export interface PipelineRunHooks {
  onProgress?: (p: ExecuteProgress) => void;
  onLog?: (level: LogLevel, text: string, step?: StepId) => void;
  mask?: MaskRaster | null;
  isCancelled?: () => boolean;
}

export interface PipelineRunOptions {
  runtime: RuntimeSettings;
  caps: Capabilities;
}

interface WorkerResult {
  raster: Raster;
  note?: string;
  depthMap?: { data: Float32Array; width: number; height: number };
  faces?: number;
}

/**
 * Run the enabled pipeline steps in order on the main thread, delegating AI
 * work to Web Workers. The input raster is cloned first so the caller always
 * keeps its source pixels (workers take ownership of the buffers they get).
 */
export async function executePipeline(
  input: Raster,
  pipeline: Pipeline,
  opts: PipelineRunOptions,
  hooks: PipelineRunHooks,
): Promise<ExecuteResult> {
  const steps = pipeline.order.filter((s) => s !== 'export' && pipeline.enabled[s]);
  const total = steps.length;
  const results: StepResultInfo[] = [];
  const warnings: string[] = [];
  let depthMap: ExecuteResult['depthMap'];
  let current = cloneRaster(input);
  const log = (level: LogLevel, text: string, step?: StepId) => hooks.onLog?.(level, text, step);

  const runWorkerStep = async (
    kind: 'cutout' | 'corridor' | 'upscale' | 'erase' | 'depth' | 'colorize' | 'face',
    step: StepId,
    index: number,
    payload: unknown,
  ): Promise<WorkerResult> => {
    const hook = {
      progress: (fraction: number, stage: string) => {
        hooks.onProgress?.({ step, index, total, fraction, stage });
        if (hook.lastStage !== stage) {
          hook.lastStage = stage;
        }
      },
      log: (level: LogLevel, text: string) => log(level, text, step),
      lastStage: '',
    };
    const transfer: Transferable[] = [];
    const p = payload as { raster: Raster };
    transfer.push(p.raster.data.buffer);
    const res = await callWorker<WorkerResult>(kind, payload, opts.runtime, opts.caps, hook, transfer);
    hooks.onProgress?.({ step, index, total, fraction: 1, stage: 'Finished' });
    return res;
  };

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (hooks.isCancelled?.()) throw new Error('Cancelled');
    const t0 = performance.now();
    log('info', `Step ${i + 1}/${total}: ${STEP_TITLES[step]}`);
    hooks.onProgress?.({ step, index: i, total, fraction: 0, stage: 'Starting' });

    if (step === 'cutout') {
      const res = await runWorkerStep('cutout', step, i, { raster: current, options: pipeline.cutout satisfies CutoutOptions });
      current = res.raster;
      results.push({ step, ms: performance.now() - t0, note: res.note });
      log('success', `${STEP_TITLES[step]}: ${res.note ?? 'done'} (${Math.round(performance.now() - t0)} ms)`, step);
    } else if (step === 'chromaKey') {
      hooks.onProgress?.({ step, index: i, total, fraction: 0.3, stage: 'Keying colour and despilling' });
      await tick();
      current = chromaKeyRaster(current, pipeline.chromaKey satisfies ChromaKeyOptions);
      results.push({ step, ms: performance.now() - t0, note: `chroma ${pipeline.chromaKey.algorithm} key ${pipeline.chromaKey.keyColor}` });
      log('info', `${STEP_TITLES[step]} done (${Math.round(performance.now() - t0)} ms)`, step);
    } else if (step === 'corridorKey') {
      const res = await runWorkerStep('corridor', step, i, { raster: current, options: pipeline.corridorKey satisfies CorridorKeyOptions });
      current = res.raster;
      results.push({ step, ms: performance.now() - t0, note: res.note });
      log('success', `${STEP_TITLES[step]}: ${res.note ?? 'done'} (${Math.round(performance.now() - t0)} ms)`, step);
    } else if (step === 'upscale') {
      const res = await runWorkerStep('upscale', step, i, { raster: current, options: pipeline.upscale satisfies UpscaleOptions });
      current = res.raster;
      results.push({ step, ms: performance.now() - t0, note: res.note });
      log('success', `${STEP_TITLES[step]}: ${res.note ?? 'done'} (${Math.round(performance.now() - t0)} ms)`, step);
    } else if (step === 'erase') {
      const mask: MaskRaster | null = hooks.mask ?? null;
      const res = await runWorkerStep('erase', step, i, {
        raster: current,
        mask,
        options: pipeline.erase satisfies EraseOptions,
      });
      current = res.raster;
      results.push({ step, ms: performance.now() - t0, note: res.note });
      log('success', `${STEP_TITLES[step]}: ${res.note ?? 'done'} (${Math.round(performance.now() - t0)} ms)`, step);
    } else if (step === 'depthBlur') {
      const res = await runWorkerStep('depth', step, i, { raster: current, options: pipeline.depthBlur satisfies DepthBlurOptions });
      current = res.raster;
      if (res.depthMap) depthMap = res.depthMap;
      results.push({ step, ms: performance.now() - t0, note: res.note });
      log('success', `${STEP_TITLES[step]}: ${res.note ?? 'done'} (${Math.round(performance.now() - t0)} ms)`, step);
    } else if (step === 'colorize') {
      const res = await runWorkerStep('colorize', step, i, { raster: current, options: pipeline.colorize satisfies ColorizeOptions });
      current = res.raster;
      results.push({ step, ms: performance.now() - t0, note: res.note });
      log('success', `${STEP_TITLES[step]}: ${res.note ?? 'done'} (${Math.round(performance.now() - t0)} ms)`, step);
    } else if (step === 'faceRestore') {
      const res = await runWorkerStep('face', step, i, { raster: current, options: pipeline.faceRestore satisfies FaceRestoreOptions });
      current = res.raster;
      results.push({ step, ms: performance.now() - t0, note: res.note });
      if (res.faces === 0) warnings.push('No faces were restored; detection thresholds may be too strict.');
      log('success', `${STEP_TITLES[step]}: ${res.note ?? 'done'} (${Math.round(performance.now() - t0)} ms)`, step);
    } else if (step === 'composite') {
      hooks.onProgress?.({ step, index: i, total, fraction: 0.3, stage: 'Compositing background, outline, shadow' });
      await tick();
      current = composeRaster(current, pipeline.composite satisfies CompositeOptions);
      results.push({ step, ms: performance.now() - t0 });
      log('info', `${STEP_TITLES[step]} done (${Math.round(performance.now() - t0)} ms)`, step);
    } else if (step === 'enhance') {
      hooks.onProgress?.({ step, index: i, total, fraction: 0.3, stage: 'Adjusting tone and sharpening' });
      await tick();
      current = enhanceRaster(current, pipeline.enhance satisfies EnhanceOptions);
      results.push({ step, ms: performance.now() - t0 });
      log('info', `${STEP_TITLES[step]} done (${Math.round(performance.now() - t0)} ms)`, step);
    } else if (step === 'geometry') {
      hooks.onProgress?.({ step, index: i, total, fraction: 0.3, stage: 'Rotating, flipping, cropping' });
      await tick();
      current = applyGeometry(current, pipeline.geometry satisfies GeometryOptions);
      results.push({ step, ms: performance.now() - t0 });
      log('info', `${STEP_TITLES[step]} done (${Math.round(performance.now() - t0)} ms): ${current.width}x${current.height}`, step);
    } else if (step === 'resize') {
      hooks.onProgress?.({ step, index: i, total, fraction: 0.3, stage: 'Resampling' });
      await tick();
      current = applyResize(current, pipeline.resize satisfies ResizeOptions);
      results.push({ step, ms: performance.now() - t0 });
      log('info', `${STEP_TITLES[step]} done (${Math.round(performance.now() - t0)} ms): ${current.width}x${current.height}`, step);
    }
    hooks.onProgress?.({ step, index: i, total, fraction: 1, stage: 'Finished' });
  }

  if (hooks.isCancelled?.()) throw new Error('Cancelled');
  return { raster: current, steps: results, warnings, depthMap };
}

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** True when executing the pipeline would only do cheap main-thread work. */
export function isAiOnlyStep(step: StepId): boolean {
  return ['cutout', 'upscale', 'erase', 'depthBlur', 'faceRestore', 'colorize'].includes(step);
}
