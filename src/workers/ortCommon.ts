// Shared ONNX Runtime plumbing for all model workers.
import * as ort from 'onnxruntime-web/webgpu';
import { defaultWasmThreads } from '../lib/engine';
import { fetchModelBuffer, type ModelProgress } from '../lib/modelStore';
import { providerAttempts, type ModelSpec } from '../lib/modelRegistry';
import type { Capabilities, ResolvedProvider, RuntimeSettings } from '../lib/types';
import type { WorkerHooks } from './protocol';

let configured = false;

export function configureOrt(runtime: RuntimeSettings, caps: Capabilities): void {
  if (configured) return;
  configured = true;
  // Wasm files are copied to public/ort by scripts/prepare-assets.mjs.
  ort.env.wasm.wasmPaths = `${self.location.origin}/ort/`;
  ort.env.wasm.numThreads = defaultWasmThreads(caps, runtime.wasmThreads);
  ort.env.wasm.simd = true;
  ort.env.logLevel = runtime.debugLogs ? 'info' : 'error';
}

export interface LoadedSession {
  session: ort.InferenceSession;
  spec: ModelSpec;
  provider: ResolvedProvider;
}

const sessions = new Map<string, Promise<LoadedSession>>();

export function resetSessions(): void {
  sessions.clear();
}

function describeProgress(p: ModelProgress, spec: ModelSpec): { fraction: number; stage: string } {
  if (p.phase === 'cache') return { fraction: 0, stage: `Checking local cache for ${spec.label}` };
  if (p.phase === 'verify') return { fraction: 0.8, stage: `Verifying ${spec.label}` };
  const mb = (n: number) => (n / 1048576).toFixed(1);
  const where = p.source === 'local' ? 'bundled copy' : p.source === 'remote' ? 'huggingface.co' : 'cache';
  return {
    fraction: p.total > 0 ? Math.min(0.8, (p.loaded / p.total) * 0.8) : 0.1,
    stage: `Downloading ${spec.label} from ${where} (${mb(p.loaded)} / ${mb(p.total)} MB)`,
  };
}

/**
 * Create (or reuse) an inference session. Tries the requested provider first,
 * then falls back through the model's other supported providers.
 */
export async function getSession(
  spec: ModelSpec,
  preferred: ResolvedProvider,
  _runtime: RuntimeSettings,
  caps: Capabilities,
  hooks: WorkerHooks,
): Promise<LoadedSession> {
  const key = `${spec.id}|${preferred}`;
  const existing = sessions.get(key);
  if (existing) return existing;

  const promise = (async (): Promise<LoadedSession> => {
    const attempts = providerAttempts(spec, preferred, caps);
    if (attempts.length === 0) {
      throw new Error(
        `${spec.label} needs ${spec.providers.join(' or ')}, but this session does not provide it (WebGPU available: ${caps.webgpu ? 'yes' : 'no'}).`,
      );
    }
    let lastError: unknown = null;
    for (const provider of attempts) {
      try {
        hooks.log('info', `Loading model ${spec.label} (${spec.precision}) on ${provider}.`);
        const result = await fetchModelBuffer(spec, (p) => {
          const d = describeProgress(p, spec);
          hooks.progress(d.fraction, d.stage);
        });
        hooks.progress(0.85, `Initialising ${spec.label} on ${provider}`);
        const session = await ort.InferenceSession.create(new Uint8Array(result.buffer), {
          executionProviders: [provider],
          graphOptimizationLevel: 'all',
        });
        if (result.source !== 'memory') {
          hooks.log('info', `Model ${spec.label} (${(spec.bytes / 1048576).toFixed(1)} MB) loaded from ${result.source}.`);
        }
        return { session, spec, provider };
      } catch (err) {
        lastError = err;
        const msg = err instanceof Error ? err.message : String(err);
        hooks.log('warn', `${spec.label} could not start on ${provider}: ${msg}`);
      }
    }
    const msg = lastError instanceof Error ? lastError.message : String(lastError);
    throw new Error(`Could not initialise ${spec.label} on ${attempts.join(' or ')}: ${msg}`);
  })();

  sessions.set(key, promise);
  promise.catch(() => sessions.delete(key));
  return promise;
}

export function firstOutput(results: ort.InferenceSession.OnnxValueMapType): { data: Float32Array; dims: readonly number[] } {
  const key = Object.keys(results)[0];
  const t = results[key];
  return { data: t.data as Float32Array, dims: t.dims as readonly number[] };
}

/** Extract Float32Array data from a named output. */
export function outputByName(results: Record<string, ort.Tensor>, name: string): Float32Array {
  const t = results[name];
  if (!t) throw new Error(`Model output "${name}" missing`);
  return t.data as Float32Array;
}

export { ort };
