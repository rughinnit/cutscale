import { describe, expect, it } from 'vitest';
import {
  chromaHintAlpha,
  chromaKeyRaster,
  computeChromaAlpha,
  despillInPlace,
  dominantChannel,
  keyRgb,
  postProcessKeyAlpha,
  resolveSpillChannel,
} from '../../src/lib/chroma';
import { CORRIDOR_MODEL_OPTIONS, MODEL_BY_ID, MODELS, corridorBucket, pickCorridorModel } from '../../src/lib/modelRegistry';
import { createDefaultPipeline } from '../../src/lib/defaults';
import { applyPreset, BUILTIN_PRESETS } from '../../src/lib/presets';
import { alphaCount, pattern, pixel, solid } from './helpers';
import type { ChromaKeyOptions, Raster } from '../../src/lib/types';

const GREEN = keyRgb('#00b140'); // 0, 177, 64

function chromaOpts(patch: Partial<ChromaKeyOptions> = {}): ChromaKeyOptions {
  return { ...(createDefaultPipeline().chromaKey as ChromaKeyOptions), ...patch };
}

/** 6 columns: green, green, green/skin mix, skin, green-ish shadow, green spill on skin. */
function keyPlate(): Raster {
  const cols: [number, number, number][] = [
    [0, 177, 64], // pure screen
    [0, 90, 32], // dark shadow on the screen (same chroma ratio)
    [100, 148, 77], // 50/50 mix of screen and skin
    [210, 140, 110], // skin
    [30, 35, 32], // neutral dark foreground
    [200, 205, 150], // skin with green spill
  ];
  const r = solid(cols.length, 2, 0, 0, 0, 255);
  for (let y = 0; y < 2; y++) {
    for (let x = 0; x < cols.length; x++) {
      const i = (y * cols.length + x) * 4;
      r.data[i] = cols[x][0];
      r.data[i + 1] = cols[x][1];
      r.data[i + 2] = cols[x][2];
      r.data[i + 3] = 255;
    }
  }
  return r;
}

describe('chroma key primitives', () => {
  it('derives channels and spill channels from the key colour', () => {
    expect(keyRgb('#00b140')).toEqual([0, 177, 64]);
    expect(keyRgb('#0047bb')).toEqual([0, 71, 187]);
    expect(dominantChannel([0, 177, 64])).toBe(1);
    expect(dominantChannel([0, 71, 187])).toBe(2);
    expect(dominantChannel([200, 10, 10])).toBe(0);
    expect(resolveSpillChannel('auto', GREEN)).toBe(1);
    expect(resolveSpillChannel('blue', GREEN)).toBe(2);
    expect(resolveSpillChannel('red', GREEN)).toBe(0);
  });

  it('screen-ratio keys the screen and dark shadows but keeps the subject', () => {
    const alpha = computeChromaAlpha(keyPlate().data, 12, { key: GREEN, algorithm: 'ratio', tolerance: 0.35, softness: 0.25 });
    expect(alpha[0]).toBe(0); // pure screen
    expect(alpha[1]).toBe(0); // shadow on the screen
    expect(alpha[2]).toBeGreaterThan(0.05);
    expect(alpha[2]).toBeLessThan(0.95); // soft edge
    expect(alpha[3]).toBe(1); // skin
    expect(alpha[4]).toBe(1); // neutral dark foreground
    expect(alpha[5]).toBe(1); // spill-tinted foreground still opaque
    // Row 2 mirrors row 1.
    expect(alpha[6]).toBe(alpha[0]);
    expect(alpha[9]).toBe(alpha[3]);
  });

  it('tolerance and softness move the edge', () => {
    const plate = keyPlate();
    const tight = computeChromaAlpha(plate.data, 12, { key: GREEN, algorithm: 'ratio', tolerance: 0.1, softness: 0.05 });
    const wide = computeChromaAlpha(plate.data, 12, { key: GREEN, algorithm: 'ratio', tolerance: 0.8, softness: 0.15 });
    // The 50/50 mix sits well inside the transition: with a tighter threshold it stays more foreground.
    expect(tight[2]).toBeGreaterThan(wide[2]);
  });

  it('chroma-distance keys any colour, including one without a dominant channel', () => {
    const plate = keyPlate();
    const green = computeChromaAlpha(plate.data, 12, { key: GREEN, algorithm: 'chroma', tolerance: 0.35, softness: 0.25 });
    expect(green[0]).toBe(0);
    expect(green[3]).toBe(1);
    expect(green[2]).toBeGreaterThan(0);
    expect(green[2]).toBeLessThan(1);
    expect(green[4]).toBe(1); // neutral foreground has a large chroma distance from green
    // Cyan (#00ffff) has G and B tied: ratio has no dominant channel, so it falls back to chroma.
    const cyan = keyRgb('#00ffff');
    const px: [number, number, number][] = [
      [0, 255, 255],
      [255, 0, 0],
    ];
    const rgba = new Uint8ClampedArray(px.flatMap(([r, g, b]) => [r, g, b, 255]));
    const a = computeChromaAlpha(rgba, 2, { key: cyan, algorithm: 'ratio', tolerance: 0.3, softness: 0.2 });
    expect(a[0]).toBe(0);
    expect(a[1]).toBe(1);
  });

  it('despill redistributes the screen-channel excess and respects strength', () => {
    const data = new Uint8ClampedArray([200, 205, 150, 255, 50, 60, 40, 128, 10, 10, 10, 0]);
    despillInPlace(data, 3, 1, 1);
    expect([data[0], data[1], data[2]]).toEqual([215, 175, 165]); // spill 30 moved half to R and B
    expect(data[4]).toBe(58); // R gained half of the spill
    expect(data[5]).toBe(45); // G reduced to the average of the other two
    expect(data[6]).toBe(48); // B gained half of the spill, rounded by Uint8ClampedArray
    expect(data[7]).toBe(128); // alpha untouched
    expect([data[8], data[9], data[10]]).toEqual([10, 10, 10]); // no spill, no change
    const half = new Uint8ClampedArray([200, 205, 150, 255]);
    despillInPlace(half, 1, 1, 0.5);
    expect([half[0], half[1], half[2]]).toEqual([208, 190, 158]); // half of the full redistribution, rounded
    const off = new Uint8ClampedArray([200, 205, 150, 255]);
    despillInPlace(off, 1, 1, 0);
    expect([off[0], off[1], off[2]]).toEqual([200, 205, 150]);
  });
});

describe('chromaKeyRaster step', () => {
  it('writes alpha, despills the foreground and keeps screen pixels transparent', () => {
    const plate = keyPlate();
    const out = chromaKeyRaster(plate, chromaOpts({ despill: 0, feather: 0 }));
    expect([out.width, out.height]).toEqual([6, 2]);
    expect(pixel(out, 0, 0)[3]).toBe(0); // screen: fully transparent, colour untouched without despill
    expect(pixel(out, 0, 0).slice(0, 3)).toEqual([0, 177, 64]);
    expect(pixel(out, 1, 0)[3]).toBe(0); // shadow on the screen
    const skin = pixel(out, 3, 0);
    expect(skin[3]).toBe(255);
    expect(skin.slice(0, 3)).toEqual([210, 140, 110]); // no spill, untouched colour
    const edge = pixel(out, 2, 0);
    expect(edge[3]).toBeGreaterThan(5);
    expect(edge[3]).toBeLessThan(250);

    const outD = chromaKeyRaster(plate, chromaOpts({ despill: 1, feather: 0 }));
    expect(pixel(outD, 0, 0)[3]).toBe(0);
    expect(pixel(outD, 0, 0).slice(0, 3)).toEqual([72, 32, 136]); // screen pixel's own green excess is removed
    const spill = pixel(outD, 5, 0);
    expect(spill[3]).toBe(255);
    expect(spill.slice(0, 3)).toEqual([215, 175, 165]); // green spill removed from foreground
  });

  it('despill 0 keeps the raw foreground colour', () => {
    const out = chromaKeyRaster(keyPlate(), chromaOpts({ despill: 0, feather: 0 }));
    expect(pixel(out, 5, 0).slice(0, 3)).toEqual([200, 205, 150]);
  });

  it('choke erodes and grows the matte', () => {
    const src = solid(64, 64, 0, 177, 64, 255);
    for (let y = 20; y < 44; y++) for (let x = 20; x < 44; x++) {
      const i = (y * 64 + x) * 4;
      src.data[i] = 210;
      src.data[i + 1] = 140;
      src.data[i + 2] = 110;
    }
    const plain = chromaKeyRaster(src, chromaOpts({ choke: 0, feather: 0, despill: 0 }));
    const eroded = chromaKeyRaster(src, chromaOpts({ choke: 3, feather: 0, despill: 0 }));
    const grown = chromaKeyRaster(src, chromaOpts({ choke: -3, feather: 0, despill: 0 }));
    expect(alphaCount(eroded)).toBeLessThan(alphaCount(plain) - 150);
    expect(alphaCount(grown)).toBeGreaterThan(alphaCount(plain) + 150);
    expect(alphaCount(plain)).toBe(24 * 24);
  });

  it('feather softens edges, despeckle removes islands and fillHoles fills holes', () => {
    const src = solid(40, 40, 0, 177, 64, 255);
    for (let y = 8; y < 30; y++) for (let x = 8; x < 30; x++) {
      const i = (y * 40 + x) * 4;
      src.data[i] = 210;
      src.data[i + 1] = 140;
      src.data[i + 2] = 110;
    }
    // single foreground speck in the screen area
    const speck = (2 * 40 + 36) * 4;
    src.data[speck] = 200;
    src.data[speck + 1] = 120;
    src.data[speck + 2] = 90;
    // transparent hole inside the foreground
    for (const [x, y] of [[15, 15], [16, 15], [15, 16], [16, 16]] as const) {
      const i = (y * 40 + x) * 4;
      src.data[i] = 0;
      src.data[i + 1] = 177;
      src.data[i + 2] = 64;
    }
    const feathered = chromaKeyRaster(src, chromaOpts({ feather: 2, despill: 0 }));
    const edge = pixel(feathered, 8, 20)[3];
    expect(edge).toBeGreaterThan(10);
    expect(edge).toBeLessThan(245);
    const cleaned = chromaKeyRaster(src, chromaOpts({ feather: 0, despeckle: 4, fillHoles: 10, despill: 0 }));
    expect(pixel(cleaned, 36, 2)[3]).toBe(0); // speck removed
    expect(pixel(cleaned, 15, 15)[3]).toBe(255); // hole filled
    expect(pixel(cleaned, 20, 20)[3]).toBe(255); // main subject intact
    expect(pixel(cleaned, 0, 0)[3]).toBe(0);
  });

  it('preserveAlpha multiplies with the existing alpha channel', () => {
    const plate = keyPlate();
    for (let i = 3; i < plate.data.length; i += 4) plate.data[i] = 128;
    const keep = chromaKeyRaster(plate, chromaOpts({ despill: 0, preserveAlpha: true, feather: 0 }));
    expect(pixel(keep, 3, 0)[3]).toBe(128);
    const replace = chromaKeyRaster(plate, chromaOpts({ despill: 0, preserveAlpha: false, feather: 0 }));
    expect(pixel(replace, 3, 0)[3]).toBe(255);
  });

  it('postProcessKeyAlpha fills only holes under the size limit', () => {
    const w = 32;
    const h = 32;
    const alpha = new Float32Array(w * h).fill(1);
    for (let y = 4; y < 6; y++) for (let x = 4; x < 6; x++) alpha[y * w + x] = 0; // 4 px hole
    for (let y = 16; y < 28; y++) for (let x = 16; x < 28; x++) alpha[y * w + x] = 0; // 144 px hole
    const out = postProcessKeyAlpha(alpha, w, h, { fillHoles: 10 });
    expect(out[4 * w + 4]).toBe(1);
    expect(out[16 * w + 16]).toBe(0);
  });

  it('chromaHintAlpha produces a coarse foreground mask for CorridorKey', () => {
    const plate = keyPlate();
    const hint = chromaHintAlpha(plate, GREEN, 0.35, 0.25);
    expect(hint[0]).toBe(0);
    expect(hint[1]).toBe(0);
    expect(hint[3]).toBe(1);
    expect(hint[3]).toBeGreaterThan(0.5);
    expect(hint.length).toBe(12);
    // Hint computation never mutates its input.
    expect(pixel(plate, 5, 0).slice(0, 3)).toEqual([200, 205, 150]);
    expect(pattern(2, 2).width).toBe(2);
  });
});

describe('CorridorKey registry and presets', () => {
  it('registers seven corridor buckets and picks models by bucket id', () => {
    const corridor = MODELS.filter((m) => m.task === 'corridor');
    expect(corridor.length).toBe(7);
    expect(corridor.filter((m) => !m.optional).map((m) => m.id)).toEqual(['corridorkey-fp16-512']);
    expect(MODEL_BY_ID['corridorkey-fp16-512'].bytes).toBe(144861873);
    expect(MODEL_BY_ID['corridorkey-fp16-512'].file).toBe('corridorkey_fp16_512.onnx');
    expect(pickCorridorModel('int8-1024').id).toBe('corridorkey-int8-1024');
    expect(corridorBucket('fp16-512')).toBe(512);
    expect(corridorBucket('fp16-2048')).toBe(2048);
    expect(corridorBucket('int8-768')).toBe(768);
    expect(CORRIDOR_MODEL_OPTIONS.length).toBe(7);
    for (const o of CORRIDOR_MODEL_OPTIONS) {
      expect(MODEL_BY_ID[`corridorkey-${o.value}`]).toBeDefined();
    }
    for (const m of corridor) {
      expect(m.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(m.url).toContain(`/onnx/${m.precision}/${m.file}`);
      expect(m.license).toContain('Corridor Key Licence');
    }
  });

  it('green-screen presets enable the right steps and keep export last', () => {
    const native = applyPreset(BUILTIN_PRESETS.find((p) => p.id === 'green-screen-key')!);
    expect(native.enabled.chromaKey).toBe(true);
    expect(native.enabled.cutout).toBe(false);
    expect(native.enabled.corridorKey).toBe(false);
    expect(native.order[0]).toBe('chromaKey');
    expect(native.order[native.order.length - 1]).toBe('export');
    expect(native.order.indexOf('chromaKey')).toBeLessThan(native.order.indexOf('export'));
    expect(native.export.filenameSuffix).toBe('-key');
    expect(native.export.format).toBe('png');

    const neural = applyPreset(BUILTIN_PRESETS.find((p) => p.id === 'corridorkey-green')!);
    expect(neural.enabled.corridorKey).toBe(true);
    expect(neural.enabled.chromaKey).toBe(false);
    expect(neural.enabled.cutout).toBe(false);
    expect(neural.order[0]).toBe('corridorKey');
    expect(neural.order[neural.order.length - 1]).toBe('export');
    expect(neural.corridorKey.model).toBe('fp16-512');
    expect(neural.corridorKey.hintMode).toBe('chroma');
    expect(neural.export.filenameSuffix).toBe('-corridorkey');
  });
});
