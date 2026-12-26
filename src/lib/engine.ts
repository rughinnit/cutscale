import type { Capabilities } from './types';

let cached: Promise<Capabilities> | null = null;

/** Probe WebGPU, shader-f16, cross-origin isolation and hardware limits once. */
export function detectCapabilities(): Promise<Capabilities> {
  if (!cached) cached = detect();
  return cached;
}

export function resetCapabilitiesCache(): void {
  cached = null;
}

async function detect(): Promise<Capabilities> {
  const nav = navigator as Navigator & {
    gpu?: {
      requestAdapter(opts?: { powerPreference?: string }): Promise<{
        info?: { vendor?: string; architecture?: string; device?: string; description?: string };
        features: { has(name: string): boolean };
        limits: { maxBufferSize: number; maxStorageBuffersPerShaderStage: number };
        requestDevice(): Promise<unknown>;
      } | null>;
    };
    deviceMemory?: number;
  };
  const caps: Capabilities = {
    webgpu: false,
    adapterLabel: 'none',
    shaderF16: false,
    maxBufferSize: 0,
    maxStorageBuffersPerShaderStage: 0,
    crossOriginIsolated: typeof crossOriginIsolated !== 'undefined' ? crossOriginIsolated : false,
    cores: navigator.hardwareConcurrency || 1,
    deviceMemory: nav.deviceMemory ?? 0,
    userAgent: navigator.userAgent,
    secureContext: typeof isSecureContext !== 'undefined' ? isSecureContext : false,
  };
  if (!nav.gpu) return caps;
  try {
    const adapter = await nav.gpu.requestAdapter({ powerPreference: 'high-performance' });
    if (!adapter) return caps;
    caps.webgpu = true;
    caps.shaderF16 = adapter.features.has('shader-f16');
    caps.maxBufferSize = adapter.limits.maxBufferSize;
    caps.maxStorageBuffersPerShaderStage = adapter.limits.maxStorageBuffersPerShaderStage;
    const info = adapter.info;
    if (info) {
      const bits = [info.vendor, info.architecture, info.device, info.description].filter(Boolean);
      caps.adapterLabel = bits.length ? bits.join(' / ') : 'WebGPU adapter';
    } else {
      caps.adapterLabel = 'WebGPU adapter';
    }
  } catch (err) {
    caps.adapterLabel = `WebGPU unavailable (${err instanceof Error ? err.message : String(err)})`;
  }
  return caps;
}

export function capsSummary(caps: Capabilities | null): string {
  if (!caps) return 'probing engine...';
  const engine = caps.webgpu ? `WebGPU${caps.shaderF16 ? ' + FP16' : ''}` : 'WebAssembly only';
  const threads = caps.crossOriginIsolated ? `${Math.min(4, Math.max(1, caps.cores))} threads` : 'single thread';
  return `${engine} / ${caps.webgpu ? '' : `${threads} / `}${caps.cores} cores`;
}

export function defaultWasmThreads(caps: Capabilities, wasmThreads: number): number {
  if (!caps.crossOriginIsolated) return 1;
  if (wasmThreads > 0) return Math.max(1, Math.min(16, Math.round(wasmThreads)));
  return Math.max(1, Math.min(4, caps.cores - 1));
}
