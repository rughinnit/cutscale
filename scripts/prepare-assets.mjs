// Copies runtime files that cannot be bundled into public/ before dev/build.
//  - ONNX Runtime Web loads its WebAssembly binary at runtime from /ort/.
import { cpSync, existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ortDist = join(root, 'node_modules', 'onnxruntime-web', 'dist');
const ortOut = join(root, 'public', 'ort');

if (!existsSync(ortDist)) {
  console.error('[prepare-assets] onnxruntime-web is not installed. Run npm install first.');
  process.exit(1);
}

mkdirSync(ortOut, { recursive: true });
mkdirSync(join(root, 'public', 'models'), { recursive: true });

const files = [
  'ort-wasm-simd-threaded.jsep.wasm',
  'ort-wasm-simd-threaded.jsep.mjs',
  'ort-wasm-simd-threaded.asyncify.wasm',
  'ort-wasm-simd-threaded.asyncify.mjs',
  'ort-wasm-simd-threaded.wasm',
  'ort-wasm-simd-threaded.mjs',
];

let copied = 0;
for (const name of files) {
  const src = join(ortDist, name);
  const dst = join(ortOut, name);
  if (!existsSync(src)) {
    console.error(`[prepare-assets] missing ${name} in onnxruntime-web/dist`);
    process.exit(1);
  }
  const fresh = existsSync(dst) && statSync(dst).size === statSync(src).size
    && statSync(dst).mtimeMs >= statSync(src).mtimeMs;
  if (!fresh) {
    cpSync(src, dst);
    copied++;
  }
}

// Keep a placeholder so the models folder exists in fresh checkouts.
const models = readdirSync(join(root, 'public', 'models')).filter((f) => f.endsWith('.onnx'));
console.log(
  `[prepare-assets] ort files ready (${copied} updated), ${models.length} model file(s) present in public/models`,
);
