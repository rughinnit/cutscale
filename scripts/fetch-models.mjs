// Downloads the ONNX model weights used by Cutscale into public/models.
//
//   node scripts/fetch-models.mjs               download the core set
//   node scripts/fetch-models.mjs --all         also download optional models
//   node scripts/fetch-models.mjs --only a,b    only these model ids
//   node scripts/fetch-models.mjs --check       verify what is on disk, download nothing
//   node scripts/fetch-models.mjs --force       re-download even if present and valid
//
// Files are verified against the SHA-256 recorded in src/lib/models.data.json.
// The same data drives the in-browser model manager, which fetches from these
// URLs at runtime when a weight file is not hosted next to the app.
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const modelsDir = join(root, 'public', 'models');
const registry = JSON.parse(readFileSync(join(root, 'src', 'lib', 'models.data.json'), 'utf8'));

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const value = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

const only = value('--only')?.split(',').map((s) => s.trim()).filter(Boolean);
const wantAll = flag('--all');
const checkOnly = flag('--check');
const force = flag('--force');

const selected = registry.filter((m) => {
  if (only) return only.includes(m.id);
  return wantAll ? true : !m.optional;
});

mkdirSync(modelsDir, { recursive: true });

function sha256File(path) {
  return new Promise((resolveHash, reject) => {
    const h = createHash('sha256');
    createReadStream(path)
      .on('data', (d) => h.update(d))
      .on('end', () => resolveHash(h.digest('hex')))
      .on('error', reject);
  });
}

async function download(model) {
  const dest = join(modelsDir, model.file);
  const tmp = `${dest}.part`;
  const res = await fetch(model.url, { redirect: 'follow' });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} for ${model.url}`);
  const total = Number(res.headers.get('content-length') || model.bytes);
  let received = 0;
  let lastPrint = -1;
  const out = createWriteStream(tmp);
  const reader = res.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (!out.write(Buffer.from(value))) await new Promise((r) => out.once('drain', r));
      const pct = total ? Math.floor((received / total) * 100) : 0;
      if (pct >= lastPrint + 10) {
        lastPrint = pct;
        process.stdout.write(`    ${String(pct).padStart(3)}%  ${(received / 1048576).toFixed(1)} MB\n`);
      }
    }
    await new Promise((r, rej) => out.end((err) => (err ? rej(err) : r())));
  } catch (err) {
    out.destroy();
    try { unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
  renameSync(tmp, dest);
  return dest;
}

const MB = (n) => `${(n / 1048576).toFixed(1)} MB`;
let failures = 0;
let downloaded = 0;
let verified = 0;

for (const model of selected) {
  const dest = join(modelsDir, model.file);
  process.stdout.write(`- ${model.id} (${MB(model.bytes)}) `);
  if (existsSync(dest) && !force) {
    const size = statSync(dest).size;
    if (size !== model.bytes) {
      console.log(`size mismatch (${size} != ${model.bytes})`);
      if (checkOnly) { failures++; continue; }
    } else if (checkOnly || true) {
      const hash = await sha256File(dest);
      if (hash === model.sha256) {
        console.log('ok (verified)');
        verified++;
        continue;
      }
      console.log(`sha256 mismatch (${hash.slice(0, 12)}...)`);
      if (checkOnly) { failures++; continue; }
    }
  }
  if (checkOnly) {
    console.log('missing');
    failures++;
    continue;
  }
  try {
    console.log('downloading...');
    await download(model);
    const hash = await sha256File(dest);
    if (hash !== model.sha256) throw new Error(`sha256 mismatch after download: ${hash}`);
    console.log(`  done ${model.file} (sha256 verified)`);
    downloaded++;
  } catch (err) {
    console.error(`  FAILED ${model.id}: ${err.message}`);
    failures++;
  }
}

console.log(`\n[fetch-models] verified=${verified} downloaded=${downloaded} failed=${failures} directory=${modelsDir}`);
if (failures > 0) process.exit(1);
