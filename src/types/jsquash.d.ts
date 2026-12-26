declare module '@jsquash/avif/utils.js' {
  export function initEmscriptenModule(
    moduleFactory: (opts: Record<string, unknown>) => Promise<Record<string, unknown>>,
    wasmModule?: WebAssembly.Module,
    moduleOptionOverrides?: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
}

declare module '@jsquash/avif/codec/enc/avif_enc.js' {
  const factory: (opts: Record<string, unknown>) => Promise<Record<string, unknown>>;
  export default factory;
}

declare module '*?url' {
  const url: string;
  export default url;
}

declare module '@jsquash/avif/meta.js' {
  export const defaultOptions: Record<string, unknown>;
}
