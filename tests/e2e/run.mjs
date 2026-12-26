// End-to-end smoke test for Cutscale.
//
//   npm run models          # once: fetch the model weights into public/models
//   npm run test:e2e        # starts Vite, drives system Chrome with Playwright
//
// Screenshots land in tests/e2e/out/. Requires Google Chrome installed
// (Playwright launches it through channel: 'chrome') and the core weights in
// public/models. Set CUTSCALE_CHROME=0 to skip the browser test in CI without a GPU.
import { spawn } from 'node:child_process';
import { mkdirSync, existsSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { unzipSync } from 'fflate';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const outDir = join(root, 'tests', 'e2e', 'out');
const fixture = (name) => join(root, 'tests', 'e2e', 'fixtures', name);
const port = Number(process.env.CUTSCALE_E2E_PORT || 5179);
const base = `http://127.0.0.1:${port}/`;
mkdirSync(outDir, { recursive: true });

if (process.env.CUTSCALE_CHROME === '0') {
  console.log('SKIP e2e: CUTSCALE_CHROME=0');
  process.exit(0);
}
if (!existsSync(join(root, 'public', 'models', 'ormbg_fp16.onnx'))) {
  console.error('Missing model weights. Run "npm run models" before "npm run test:e2e".');
  process.exit(1);
}

const viteBin = join(root, 'node_modules', 'vite', 'bin', 'vite.js');
const server = spawn(process.execPath, [viteBin, '--host', '127.0.0.1', '--port', String(port), '--strictPort', '--bypass-lock'], {
  cwd: root,
  stdio: 'ignore',
});

async function waitForServer() {
  for (let i = 0; i < 120; i++) {
    try {
      const res = await fetch(base);
      if (res.ok) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('Vite dev server did not start at ' + base);
}

const passed = [];
function pass(name) {
  passed.push(name);
  console.log(`PASS  ${name}`);
}

let browser;
try {
  await waitForServer();
  browser = await chromium.launch({
    channel: 'chrome',
    headless: true,
    args: ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist'],
  });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));

  const state = () => page.evaluate(() => window.__cutscale.store.get());
  const resultSummary = () =>
    page.evaluate(() => {
      const s = window.__cutscale.store.get();
      return s.result && { w: s.result.width, h: s.result.height, format: s.result.format, bytes: s.result.bytes, file: s.result.filename, error: s.error, steps: s.result.steps };
    });
  const waitIdle = (timeout = 600000) =>
    page.waitForFunction(() => !window.__cutscale.store.get().running, null, { timeout });
  const runAndWait = async (timeout = 600000) => {
    await page.evaluate(() => {
      window.__prevResult = window.__cutscale.store.get().result;
    });
    await page.getByRole('button', { name: /Run pipeline/ }).click();
    await page.waitForFunction(
      () => {
        const s = window.__cutscale.store.get();
        return !s.running && (s.result !== window.__prevResult || s.error !== null);
      },
      null,
      { timeout },
    );
    await waitIdle(timeout);
  };

  // ---------------------------------------------------------------- 1. boot
  await page.goto(base, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__cutscale?.store.get().ready === true, null, { timeout: 30000 });
  const boot = await state();
  assert.equal(boot.ready, true);
  assert.equal(boot.view, 'studio');
  assert.ok(boot.caps, 'capabilities probed');
  const coi = await page.evaluate(() => window.crossOriginIsolated);
  assert.equal(coi, true, 'dev server sends COOP/COEP headers');
  await page.screenshot({ path: join(outDir, '01-boot.png') });
  pass(`boot: engine webgpu=${boot.caps.webgpu}, shader-f16=${boot.caps.shaderF16}, crossOriginIsolated=${coi}`);

  // ------------------------------------- 2. runtime setting through the form
  await page.getByRole('button', { name: 'Engine & models' }).click();
  await page.selectOption('#rt-provider', 'wasm');
  await page.getByRole('button', { name: 'Studio', exact: true }).click();
  assert.equal((await state()).runtime.provider, 'wasm');
  pass('runtime provider switched to wasm via the Engine & models form');

  // --------------------------------------------------------- 3. cutout (WASM)
  await page.locator('input[type=file][accept="image/*"]').first().setInputFiles(fixture('product.png'));
  await page.waitForFunction(() => {
    const s = window.__cutscale.store.get();
    return !s.running && (s.result !== null || s.error !== null);
  }, null, { timeout: 600000 });
  await waitIdle();
  const cutout = await resultSummary();
  assert.equal(cutout.error, null);
  assert.equal(cutout.w, 320);
  assert.equal(cutout.h, 240);
  assert.equal(cutout.format, 'png');
  assert.ok(cutout.file.endsWith('.png'));
  const cutoutInfo = await page.evaluate(async () => {
    const a = window.__cutscale.assets;
    const r = a.result;
    let t = 0, o = 0, p = 0;
    for (let i = 3; i < r.data.length; i += 4) {
      const v = r.data[i];
      if (v < 8) t++;
      else if (v > 247) o++;
      else p++;
    }
    const bytes = new Uint8Array(await a.resultBlob.arrayBuffer());
    const sigOk = bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
    const view = new DataView(bytes.buffer);
    return {
      transparent: t / (r.width * r.height),
      opaque: o / (r.width * r.height),
      partial: p / (r.width * r.height),
      pngSignature: sigOk,
      pngWidth: view.getUint32(16),
      pngHeight: view.getUint32(20),
      pngColorType: bytes[25],
      pngBitDepth: bytes[24],
      note: window.__cutscale.store.get().result.steps[0]?.note,
    };
  });
  assert.equal(cutoutInfo.pngSignature, true, 'result blob is a PNG');
  assert.equal(cutoutInfo.pngWidth, 320);
  assert.equal(cutoutInfo.pngHeight, 240);
  assert.equal(cutoutInfo.pngColorType, 6, 'PNG IHDR colour type 6 = RGBA with alpha');
  assert.ok(cutoutInfo.transparent > 0.05, 'alpha contains transparent pixels');
  assert.ok(cutoutInfo.opaque > 0.05, 'alpha contains opaque pixels');
  assert.match(cutoutInfo.note, /ORMBG/);
  await page.screenshot({ path: join(outDir, '02-cutout.png') });
  pass(`cutout: ${cutout.file} 320x240 RGBA PNG, transparent=${(cutoutInfo.transparent * 100).toFixed(1)}% opaque=${(cutoutInfo.opaque * 100).toFixed(1)}% partial=${(cutoutInfo.partial * 100).toFixed(1)}%`);

  // ------------------------------------------------------------- 4. upscale 2x
  await page.locator('.step-card', { hasText: 'Upscale' }).locator('input.step-check').check();
  await page.locator('.step-card', { hasText: 'Upscale' }).click();
  const upEngine = boot.caps.webgpu ? 'webgpu' : 'wasm';
  await page.selectOption('#f-upscale-engine', upEngine);
  await page.selectOption('#f-upscale-scale', '2');
  await runAndWait();
  const up = await resultSummary();
  assert.equal(up.error, null);
  assert.equal(up.w, 640);
  assert.equal(up.h, 480);
  assert.equal(up.format, 'png');
  await page.screenshot({ path: join(outDir, '03-upscaled.png') });
  pass(`upscale: 2x Real-ESRGAN on ${upEngine} -> ${up.w}x${up.h} PNG, ${up.steps.length} steps in pipeline`);

  // --------------------------------------------- 5. export formats + size cap
  await page.locator('.step-card', { hasText: 'Cut out subject' }).locator('input.step-check').uncheck();
  await page.locator('.step-card', { hasText: 'Upscale' }).locator('input.step-check').uncheck();
  await page.locator('.step-card', { hasText: 'Export' }).click();
  const formats = [];
  for (const [format, mime, ext] of [['webp', 'image/webp', '.webp'], ['jpeg', 'image/jpeg', '.jpg'], ['avif', 'image/avif', '.avif']]) {
    await page.selectOption('#f-export-format', format);
    await runAndWait();
    const r = await resultSummary();
    assert.equal(r.error, null);
    assert.equal(r.format, format);
    assert.ok(r.file.endsWith(ext), `${format} filename`);
    const blobMime = await page.evaluate(() => window.__cutscale.assets.resultBlob?.type);
    assert.equal(blobMime, mime);
    formats.push(`${format}:${r.bytes}B`);
  }
  await page.selectOption('#f-export-format', 'webp');
  await page.locator('#f-export-targetSizeKB').fill('8');
  await page.locator('#f-export-targetSizeKB').blur();
  await runAndWait();
  const targeted = await resultSummary();
  assert.equal(targeted.error, null);
  assert.ok(targeted.bytes <= 8 * 1024, `target size reached (${targeted.bytes} bytes)`);
  await page.screenshot({ path: join(outDir, '04-export.png') });
  pass(`export: ${formats.join(', ')}; webp target 8 KB -> ${targeted.bytes} bytes`);

  // ------------------------------------------- 5b. native chroma key step
  const alphaStats = () =>
    page.evaluate(() => {
      const r = window.__cutscale.assets.result;
      let t = 0, o = 0;
      for (let i = 3; i < r.data.length; i += 4) {
        const v = r.data[i];
        if (v < 8) t++;
        else if (v > 247) o++;
      }
      const total = r.width * r.height;
      return { transparent: t / total, opaque: o / total };
    });
  await page.selectOption('.preset-select', 'green-screen-key');
  // A non-AI preset auto-runs on the old source; let it settle before loading the new plate.
  await page.waitForTimeout(500);
  await page.waitForFunction(() => !window.__cutscale.store.get().running, null, { timeout: 60000 });
  await page.evaluate(() => {
    window.__prevResult = window.__cutscale.store.get().result;
  });
  await page.locator('input[type=file][accept="image/*"]').first().setInputFiles(fixture('greenscreen.png'));
  await page.waitForFunction(() => {
    const s = window.__cutscale.store.get();
    return s.error !== null || (!s.running && s.result !== null && s.result !== window.__prevResult && (s.result.filename || '').endsWith('-key.png'));
  }, null, { timeout: 120000 });
  await waitIdle();
  const chromaRes = await resultSummary();
  assert.equal(chromaRes.error, null);
  assert.equal(chromaRes.format, 'png');
  assert.ok(chromaRes.file.endsWith('-key.png'));
  assert.equal(chromaRes.w, 384);
  assert.equal(chromaRes.h, 288);
  const chromaAlpha = await alphaStats();
  assert.ok(chromaAlpha.transparent > 0.6, `chroma key removes the green plate (transparent ${chromaAlpha.transparent})`);
  assert.ok(chromaAlpha.opaque > 0.15, `chroma key keeps the subject (opaque ${chromaAlpha.opaque})`);
  assert.equal(chromaRes.steps[0]?.step, 'chromaKey');
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(outDir, '04b-chroma.png') });
  pass(`chroma key (native): ${chromaRes.file} 384x288 RGBA PNG, transparent=${(chromaAlpha.transparent * 100).toFixed(1)}% opaque=${(chromaAlpha.opaque * 100).toFixed(1)}%, ${Math.round(chromaRes.steps?.[0]?.ms ?? 0)} ms`);

  // ------------------------------------- 5c. CorridorKey green screen step
  if (boot.caps.webgpu) {
    await page.getByRole('button', { name: 'Engine & models' }).click();
    await page.selectOption('#rt-provider', 'auto');
    await page.getByRole('button', { name: 'Studio', exact: true }).click();
    await page.selectOption('.preset-select', 'corridorkey-green');
    await page.locator('.step-card', { hasText: 'CorridorKey' }).click();
    await page.selectOption('#f-corridorKey-engine', 'webgpu');
    await runAndWait(600000);
    const ckRes = await resultSummary();
    assert.equal(ckRes.error, null);
    assert.equal(ckRes.format, 'png');
    assert.ok(ckRes.file.endsWith('-corridorkey.png'));
    assert.equal(ckRes.w, 384);
    assert.equal(ckRes.h, 288);
    const ckAlpha = await alphaStats();
    assert.ok(ckAlpha.transparent > 0.6, `CorridorKey removes the green plate (transparent ${ckAlpha.transparent})`);
    assert.ok(ckAlpha.opaque > 0.15, `CorridorKey keeps the subject (opaque ${ckAlpha.opaque})`);
    assert.equal(ckRes.steps?.[0]?.step, 'corridorKey');
    assert.match(ckRes.steps?.[0]?.note ?? '', /CorridorKey v1/);
    await page.waitForTimeout(300);
    await page.screenshot({ path: join(outDir, '04c-corridorkey.png') });
    pass(`CorridorKey ${ckRes.steps?.[0]?.note ?? ''}: ${ckRes.file} 384x288 RGBA PNG, transparent=${(ckAlpha.transparent * 100).toFixed(1)}% opaque=${(ckAlpha.opaque * 100).toFixed(1)}%`);
  } else {
    console.log('SKIP  corridorKey e2e check: WebGPU is not available on this host');
  }

  // ------------------------------------------------------------- 6. batch zip
  await page.selectOption('.preset-select', 'web-optimizer');
  await page.getByRole('button', { name: 'Batch', exact: true }).click();
  await page.locator('.batch-drop input[type=file]').first().setInputFiles([fixture('product.png'), fixture('landscape.png')]);
  await page.getByRole('button', { name: /Run batch \(2\)/ }).click();
  await page.waitForFunction(() => {
    const s = window.__cutscale.store.get();
    return !s.batchRunning && s.batchZipReady;
  }, null, { timeout: 180000 });
  const batch = await page.evaluate(() => {
    const s = window.__cutscale.store.get();
    return {
      items: s.batchItems.map((i) => ({ name: i.name, status: i.status, outName: i.outName, outBytes: i.outBytes })),
      zipName: window.__cutscale.assets.batchZip?.name,
      zipBytes: window.__cutscale.assets.batchZip?.bytes,
    };
  });
  assert.equal(batch.items.length, 2);
  assert.ok(batch.items.every((i) => i.status === 'done' && i.outName?.endsWith('-web.webp')), 'both batch items exported as webp');
  const zipB64 = await page.evaluate(async () => {
    const buf = new Uint8Array(await window.__cutscale.assets.batchZip.blob.arrayBuffer());
    let s = '';
    for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
    return btoa(s);
  });
  const entries = unzipSync(Buffer.from(zipB64, 'base64'));
  const names = Object.keys(entries).sort();
  assert.ok(names.includes('product-web.webp'));
  assert.ok(names.includes('landscape-web.webp'));
  assert.ok(names.includes('cutscale-manifest.json'));
  const manifest = JSON.parse(new TextDecoder().decode(entries['cutscale-manifest.json']));
  assert.equal(manifest.files.length, 2);
  assert.equal(manifest.export.format, 'webp');
  await page.screenshot({ path: join(outDir, '05-batch.png') });
  pass(`batch: 2 files -> ${names.join(', ')} (${batch.zipBytes} bytes zip), manifest valid`);

  // ------------------------------------ 7. model manager: OPFS round trip
  await page.getByRole('button', { name: 'Engine & models' }).click();
  await page.getByRole('button', { name: 'Refresh status' }).click();
  const row = page.locator('.model-row', { hasText: 'MI-GAN Inpainting Pipeline' });
  await row.getByRole('button', { name: 'Download', exact: true }).click();
  await page.waitForFunction(() => {
    const s = window.__cutscale.store.get();
    return s.modelDownload === null && s.cachedModels.includes('migan');
  }, null, { timeout: 300000 });
  await page.screenshot({ path: join(outDir, '06-models.png') });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__cutscale?.store.get().ready === true, null, { timeout: 30000 });
  const cachedAfterReload = (await state()).cachedModels;
  assert.ok(cachedAfterReload.includes('migan'), 'cached model survives reload (OPFS)');
  await page.getByRole('button', { name: 'Engine & models' }).click();
  await page.waitForTimeout(300);
  await page.locator('.model-row', { hasText: 'MI-GAN Inpainting Pipeline' }).getByRole('button', { name: 'Remove', exact: true }).click();
  await page.waitForFunction(() => !window.__cutscale.store.get().cachedModels.includes('migan'), null, { timeout: 30000 });
  pass('model manager: download -> cached in OPFS -> survives reload -> removed');

  // ------------------------------------------------------- 8. no page errors
  const errors = (await state()).logs.filter((l) => l.level === 'error');
  assert.equal(pageErrors.length, 0, `page errors: ${pageErrors.join(' | ')}`);
  assert.equal(errors.length, 0, `logged errors: ${errors.map((e) => e.text).join(' | ')}`);
  pass('no uncaught page errors and no error-level log entries');

  console.log(`\nAll ${passed.length} e2e checks passed. Screenshots: tests/e2e/out/`);
} catch (err) {
  console.error('\nE2E FAILED:', err.message);
  process.exitCode = 1;
} finally {
  await browser?.close();
  server.kill();
}
