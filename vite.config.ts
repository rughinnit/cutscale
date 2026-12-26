import { defineConfig } from 'vite';
import preact from '@preact/preset-vite';

// Cross-origin isolation unlocks SharedArrayBuffer, which ONNX Runtime Web
// needs for multi-threaded WebAssembly inference on machines without WebGPU.
const isolationHeaders = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
};

export default defineConfig({
  plugins: [preact()],
  worker: {
    format: 'es',
  },
  optimizeDeps: {
    // Pre-bundle worker dependencies at server start so Vite does not discover
    // them mid-run and force a page reload the first time an AI step executes.
    include: [
      'onnxruntime-web/webgpu',
      'preact',
      'preact/hooks',
      'fflate',
      '@jsquash/avif/utils.js',
      '@jsquash/avif/codec/enc/avif_enc.js',
    ],
  },
  server: {
    headers: isolationHeaders,
  },
  preview: {
    headers: isolationHeaders,
  },
  build: {
    target: 'es2022',
    sourcemap: false,
    chunkSizeWarningLimit: 4096,
  },
});
