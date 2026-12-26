import { useEffect, useRef, useState } from 'preact/hooks';
import { formatBytes, formatMs } from '../lib/format';
import { STEP_TITLES } from '../lib/steps';
import type { MaskRaster, Raster, ViewMode } from '../lib/types';
import {
  clearMask,
  paintMaskSegment,
  pickFocusPoint,
  setBrushMode,
  setBrushSize,
  setPan,
  setSplitPos,
  setTool,
  setViewMode,
  setZoom,
} from '../state/controller';
import { assets, useAppState } from '../state/store';

const VIEW_MODES: { id: ViewMode; label: string; title: string }[] = [
  { id: 'original', label: 'Original', title: 'Show the decoded source image' },
  { id: 'result', label: 'Result', title: 'Show the processed result' },
  { id: 'split', label: 'Split', title: 'Compare original on the left and result on the right' },
  { id: 'alpha', label: 'Alpha', title: 'Show the alpha channel as greyscale' },
  { id: 'mask', label: 'Mask', title: 'Show the painted erase mask over the source' },
  { id: 'depth', label: 'Depth', title: 'Show the depth map produced by the depth blur step' },
];

const rasterCanvasCache = new WeakMap<Raster, HTMLCanvasElement>();

function rasterToCanvasEl(r: Raster): HTMLCanvasElement {
  const hit = rasterCanvasCache.get(r);
  if (hit) return hit;
  const c = document.createElement('canvas');
  c.width = r.width;
  c.height = r.height;
  const ctx = c.getContext('2d');
  if (ctx) ctx.putImageData(new ImageData(new Uint8ClampedArray(r.data), r.width, r.height), 0, 0);
  rasterCanvasCache.set(r, c);
  return c;
}

function buildAlphaCanvas(r: Raster): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = r.width;
  c.height = r.height;
  const ctx = c.getContext('2d');
  if (!ctx) return c;
  const img = ctx.createImageData(r.width, r.height);
  const out = img.data;
  for (let i = 0; i < r.width * r.height; i++) {
    const a = r.data[i * 4 + 3];
    out[i * 4] = a;
    out[i * 4 + 1] = a;
    out[i * 4 + 2] = a;
    out[i * 4 + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  return c;
}

function buildMaskOverlay(mask: MaskRaster): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = mask.width;
  c.height = mask.height;
  const ctx = c.getContext('2d');
  if (!ctx) return c;
  const img = ctx.createImageData(mask.width, mask.height);
  const out = img.data;
  for (let i = 0; i < mask.width * mask.height; i++) {
    const m = mask.data[i] / 255;
    out[i * 4] = 255;
    out[i * 4 + 1] = 64;
    out[i * 4 + 2] = 72;
    out[i * 4 + 3] = Math.round(m * 150);
  }
  ctx.putImageData(img, 0, 0);
  return c;
}

function buildDepthCanvas(depth: { data: Float32Array; width: number; height: number }): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = depth.width;
  c.height = depth.height;
  const ctx = c.getContext('2d');
  if (!ctx) return c;
  const img = ctx.createImageData(depth.width, depth.height);
  const out = img.data;
  for (let i = 0; i < depth.width * depth.height; i++) {
    const v = Math.round(Math.min(1, Math.max(0, depth.data[i] || 0)) * 255);
    out[i * 4] = v;
    out[i * 4 + 1] = v;
    out[i * 4 + 2] = v;
    out[i * 4 + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  return c;
}

export function Viewport() {
  const st = useAppState();
  const stateRef = useRef(st);
  stateRef.current = st;
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const overlayRef = useRef<HTMLCanvasElement>(null);
  const splitRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const derivedRef = useRef<{
    alpha?: { raster: Raster; canvas: HTMLCanvasElement };
    mask?: { version: number; canvas: HTMLCanvasElement };
    depth?: { version: number; canvas: HTMLCanvasElement };
  }>({});
  const dragRef = useRef<
    | null
    | { kind: 'pan'; sx: number; sy: number; panX: number; panY: number }
    | { kind: 'paint'; last: { x: number; y: number } }
    | { kind: 'split' }
  >(null);

  const source = assets.source;
  const resultRaster = assets.result;
  const resultMeta = st.result;
  const tool = st.tool;
  const effectiveMode: ViewMode = tool === 'mask' || tool === 'focus' ? 'original' : st.viewMode;

  // Container size tracking.
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const update = () => setSize({ w: el.clientWidth, h: el.clientHeight });
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Wheel zoom (non-passive listener so the page does not scroll).
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!stateRef.current.source && !assets.source) return;
      e.preventDefault();
      const cur = stateRef.current;
      const next = Math.min(64, Math.max(0.05, cur.zoom * Math.exp(-e.deltaY * 0.0015)));
      setZoom(next);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  function fitFor(r: Raster): number {
    return Math.min((size.w - 32) / r.width, (size.h - 32) / r.height) || 1;
  }

  function rasterForTransform(): Raster | null {
    if (!source) return null;
    if (tool === 'mask' || tool === 'focus') return source;
    if (effectiveMode === 'result' || effectiveMode === 'alpha' || effectiveMode === 'split' || effectiveMode === 'depth') {
      return resultRaster ?? source;
    }
    return source;
  }

  function geometry(): { scale: number; ox: number; oy: number; iw: number; ih: number } | null {
    const r = rasterForTransform();
    if (!r || size.w === 0 || size.h === 0) return null;
    const scale = fitFor(r) * st.zoom;
    return {
      scale,
      ox: (size.w - r.width * scale) / 2 + st.panX,
      oy: (size.h - r.height * scale) / 2 + st.panY,
      iw: r.width,
      ih: r.height,
    };
  }

  function pointerToImage(e: PointerEvent): { x: number; y: number } | null {
    const g = geometry();
    const el = containerRef.current;
    if (!g || !el) return null;
    const rect = el.getBoundingClientRect();
    return { x: (e.clientX - rect.left - g.ox) / g.scale, y: (e.clientY - rect.top - g.oy) / g.scale };
  }

  // -------------------------------------------------------------------------
  // Draw
  // -------------------------------------------------------------------------
  useEffect(() => {
    const canvas = canvasRef.current;
    const overlay = overlayRef.current;
    if (!canvas || !overlay) return;
    const dpr = window.devicePixelRatio || 1;
    const CW = size.w;
    const CH = size.h;
    if (CW === 0 || CH === 0) return;
    for (const c of [canvas, overlay]) {
      if (c.width !== Math.round(CW * dpr) || c.height !== Math.round(CH * dpr)) {
        c.width = Math.round(CW * dpr);
        c.height = Math.round(CH * dpr);
      }
    }
    const ctx = canvas.getContext('2d');
    const octx = overlay.getContext('2d');
    if (!ctx || !octx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    octx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, CW, CH);
    octx.clearRect(0, 0, CW, CH);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    if (!source) return;

    const drawRasterWith = (img: HTMLCanvasElement | Raster, ox: number, oy: number, w: number, h: number) => {
      const el = img instanceof HTMLCanvasElement ? img : rasterToCanvasEl(img);
      ctx.drawImage(el, ox, oy, w, h);
    };

    if (effectiveMode === 'split' && source && resultRaster) {
      const s1 = fitFor(source);
      const s2 = fitFor(resultRaster);
      const ox1 = (CW - source.width * s1) / 2;
      const oy1 = (CH - source.height * s1) / 2;
      const ox2 = (CW - resultRaster.width * s2) / 2;
      const oy2 = (CH - resultRaster.height * s2) / 2;
      const cut = CW * st.splitPos;
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 0, cut, CH);
      ctx.clip();
      drawRasterWith(rasterToCanvasEl(source), ox1, oy1, source.width * s1, source.height * s1);
      ctx.restore();
      ctx.save();
      ctx.beginPath();
      ctx.rect(cut, 0, CW - cut, CH);
      ctx.clip();
      drawRasterWith(rasterToCanvasEl(resultRaster), ox2, oy2, resultRaster.width * s2, resultRaster.height * s2);
      ctx.restore();
      return;
    }

    const g = geometry();
    if (!g) return;
    const dw = g.iw * g.scale;
    const dh = g.ih * g.scale;

    if (effectiveMode === 'alpha') {
      const r = resultRaster ?? source;
      const cache = derivedRef.current.alpha;
      let el: HTMLCanvasElement;
      if (cache && cache.raster === r) el = cache.canvas;
      else {
        el = buildAlphaCanvas(r);
        derivedRef.current.alpha = { raster: r, canvas: el };
      }
      ctx.drawImage(el, g.ox, g.oy, dw, dh);
    } else if (effectiveMode === 'mask') {
      drawRasterWith(rasterToCanvasEl(source), g.ox, g.oy, dw, dh);
      if (assets.mask && assets.mask.width === source.width && assets.mask.height === source.height) {
        const cache = derivedRef.current.mask;
        let el: HTMLCanvasElement;
        if (cache && cache.version === st.maskVersion) el = cache.canvas;
        else {
          el = buildMaskOverlay(assets.mask);
          derivedRef.current.mask = { version: st.maskVersion, canvas: el };
        }
        ctx.drawImage(el, g.ox, g.oy, dw, dh);
      }
    } else if (effectiveMode === 'depth') {
      if (assets.depth) {
        const cache = derivedRef.current.depth;
        let el: HTMLCanvasElement;
        if (cache && cache.version === st.depthVersion) el = cache.canvas;
        else {
          el = buildDepthCanvas(assets.depth);
          derivedRef.current.depth = { version: st.depthVersion, canvas: el };
        }
        ctx.fillStyle = '#000';
        ctx.fillRect(g.ox, g.oy, dw, dh);
        ctx.drawImage(el, g.ox, g.oy, dw, dh);
      }
    } else {
      const r = effectiveMode === 'result' ? (resultRaster ?? source) : source;
      drawRasterWith(rasterToCanvasEl(r), g.ox, g.oy, dw, dh);
    }

    // Mask overlay while painting on the original image.
    if (tool === 'mask' && assets.mask && assets.mask.width === source.width) {
      const cache = derivedRef.current.mask;
      let el: HTMLCanvasElement;
      if (cache && cache.version === st.maskVersion) el = cache.canvas;
      else {
        el = buildMaskOverlay(assets.mask);
        derivedRef.current.mask = { version: st.maskVersion, canvas: el };
      }
      ctx.drawImage(el, g.ox, g.oy, dw, dh);
    }

    // Focus crosshair used by the depth blur step.
    if (tool === 'focus' && (effectiveMode === 'original' || effectiveMode === 'result')) {
      const fx = g.ox + st.pipeline.depthBlur.focusX * dw;
      const fy = g.oy + st.pipeline.depthBlur.focusY * dh;
      ctx.save();
      ctx.lineWidth = 2;
      ctx.strokeStyle = '#0d1117';
      ctx.beginPath();
      ctx.arc(fx, fy, 12, 0, Math.PI * 2);
      ctx.stroke();
      ctx.strokeStyle = '#ffb340';
      ctx.beginPath();
      ctx.arc(fx, fy, 12, 0, Math.PI * 2);
      ctx.moveTo(fx - 20, fy);
      ctx.lineTo(fx - 6, fy);
      ctx.moveTo(fx + 6, fy);
      ctx.lineTo(fx + 20, fy);
      ctx.moveTo(fx, fy - 20);
      ctx.lineTo(fx, fy - 6);
      ctx.moveTo(fx, fy + 6);
      ctx.lineTo(fx, fy + 20);
      ctx.stroke();
      ctx.restore();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  });

  // -------------------------------------------------------------------------
  // Pointer handling
  // -------------------------------------------------------------------------
  function drawBrushCursor(px: number, py: number): void {
    const overlay = overlayRef.current;
    if (!overlay) return;
    const octx = overlay.getContext('2d');
    const g = geometry();
    if (!octx || !g) return;
    const dpr = window.devicePixelRatio || 1;
    octx.setTransform(dpr, 0, 0, dpr, 0, 0);
    octx.clearRect(0, 0, size.w, size.h);
    const r = Math.max(2, (st.brushSize / 2) * g.scale);
    octx.lineWidth = 2;
    octx.strokeStyle = 'rgba(13, 17, 23, 0.9)';
    octx.beginPath();
    octx.arc(px, py, r, 0, Math.PI * 2);
    octx.stroke();
    octx.strokeStyle = st.brushMode === 'add' ? 'rgba(255, 138, 76, 0.95)' : 'rgba(125, 211, 252, 0.95)';
    octx.lineWidth = 1.5;
    octx.beginPath();
    octx.arc(px, py, r, 0, Math.PI * 2);
    octx.stroke();
  }

  function clearOverlay(): void {
    const overlay = overlayRef.current;
    const octx = overlay?.getContext('2d');
    if (!overlay || !octx) return;
    octx.setTransform(1, 0, 0, 1, 0, 0);
    octx.clearRect(0, 0, overlay.width, overlay.height);
  }

  function onPointerDown(e: PointerEvent): void {
    if (!source || e.button === 2) return;
    const el = containerRef.current;
    if (!el) return;
    if (tool === 'mask') {
      const p = pointerToImage(e);
      if (!p) return;
      e.preventDefault();
      el.setPointerCapture(e.pointerId);
      dragRef.current = { kind: 'paint', last: p };
      paintMaskSegment(p.x, p.y, p.x, p.y);
      return;
    }
    if (tool === 'focus') {
      const p = pointerToImage(e);
      if (!p) return;
      pickFocusPoint(p.x / source.width, p.y / source.height);
      return;
    }
    el.setPointerCapture(e.pointerId);
    dragRef.current = { kind: 'pan', sx: e.clientX, sy: e.clientY, panX: st.panX, panY: st.panY };
  }

  function onPointerMove(e: PointerEvent): void {
    const el = containerRef.current;
    if (!el) return;
    const drag = dragRef.current;
    if (drag?.kind === 'paint') {
      const p = pointerToImage(e);
      if (!p) return;
      paintMaskSegment(drag.last.x, drag.last.y, p.x, p.y);
      drag.last = p;
      return;
    }
    if (drag?.kind === 'pan') {
      setPan(drag.panX + (e.clientX - drag.sx), drag.panY + (e.clientY - drag.sy));
      return;
    }
    if (drag?.kind === 'split') {
      const rect = el.getBoundingClientRect();
      setSplitPos((e.clientX - rect.left) / Math.max(1, rect.width));
      return;
    }
    if (tool === 'mask') {
      const rect = el.getBoundingClientRect();
      drawBrushCursor(e.clientX - rect.left, e.clientY - rect.top);
    }
  }

  function onPointerUp(e: PointerEvent): void {
    const el = containerRef.current;
    dragRef.current = null;
    if (el?.hasPointerCapture(e.pointerId)) el.releasePointerCapture(e.pointerId);
  }

  function onPointerLeave(): void {
    clearOverlay();
  }

  const hasResult = !!resultRaster && !!resultMeta;
  const hasDepth = !!assets.depth;
  const disabledMode = (m: ViewMode): boolean => {
    if (m === 'result' || m === 'split') return !hasResult;
    if (m === 'depth') return !hasDepth;
    return false;
  };
  const g = geometry();

  return (
    <section class="viewport-wrap" aria-label="Image viewport">
      <div class="viewport-toolbar">
        <div class="tool-group" role="group" aria-label="View mode">
          {VIEW_MODES.map((m) => (
            <button
              key={m.id}
              class={`chip-btn${effectiveMode === m.id ? ' is-active' : ''}`}
              title={m.title}
              disabled={disabledMode(m.id)}
              onClick={() => setViewMode(m.id)}
            >
              {m.label}
            </button>
          ))}
        </div>

        <div class="tool-group" role="group" aria-label="Canvas tools">
          <button
            class={`chip-btn${tool === 'mask' ? ' is-active' : ''}`}
            title="Paint a mask for the Erase objects step"
            disabled={!source}
            onClick={() => (tool === 'mask' ? setTool('none') : setTool('mask'))}
          >
            Mask brush
          </button>
          <button
            class={`chip-btn${tool === 'focus' ? ' is-active' : ''}`}
            title="Click the point that should stay sharp for the Depth blur step"
            disabled={!source}
            onClick={() => (tool === 'focus' ? setTool('none') : setTool('focus'))}
          >
            Focus picker
          </button>
          {tool === 'mask' ? (
            <>
              <button class={`chip-btn${st.brushMode === 'add' ? ' is-active' : ''}`} title="Paint (add to the erase mask)" onClick={() => setBrushMode('add')}>
                Paint
              </button>
              <button class={`chip-btn${st.brushMode === 'subtract' ? ' is-active' : ''}`} title="Erase from the mask" onClick={() => setBrushMode('subtract')}>
                Subtract
              </button>
              <label class="brush-size" title="Brush diameter in source pixels">
                brush
                <input
                  type="range"
                  min={2}
                  max={300}
                  step={1}
                  value={st.brushSize}
                  onInput={(e) => setBrushSize(Number((e.currentTarget as HTMLInputElement).value))}
                />
                <span class="brush-size-val">{st.brushSize}px</span>
              </label>
              <button class="chip-btn" title="Clear the whole mask" onClick={clearMask}>
                Clear mask
              </button>
            </>
          ) : null}
        </div>

        <div class="tool-group tool-group-right" role="group" aria-label="Zoom">
          <span class="zoom-label" title="Zoom relative to fit">
            {Math.round(st.zoom * 100)}%
          </span>
          <button class="chip-btn" title="Zoom out" onClick={() => setZoom(st.zoom / 1.25)}>
            -
          </button>
          <button class="chip-btn" title="Zoom in" onClick={() => setZoom(st.zoom * 1.25)}>
            +
          </button>
          <button class="chip-btn" title="Fit image to the viewport" onClick={() => setZoom('fit')}>
            Fit
          </button>
          <button
            class="chip-btn"
            title="Show one image pixel per screen pixel"
            onClick={() => {
              const r = rasterForTransform();
              if (r && size.w > 0) setZoom(1 / fitFor(r), 0, 0);
            }}
          >
            1:1
          </button>
        </div>
      </div>

      <div
        ref={containerRef}
        class={`viewport${tool === 'mask' || tool === 'focus' ? ' tool-active' : ''}${!source ? ' is-empty' : ''}`}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onPointerLeave={onPointerLeave}
        onContextMenu={(e) => e.preventDefault()}
      >
        <div class="checkerboard" aria-hidden="true" />
        <canvas ref={canvasRef} class="view-canvas" />
        <canvas ref={overlayRef} class="overlay-canvas" />

        {!source ? (
          <div class="viewport-empty">
            <h3>Drop an image to begin</h3>
            <p>
              Everything runs in this tab. Images are never uploaded: model weights download once, then decoding, matting, upscaling,
              inpainting and encoding all happen on your device.
            </p>
            <ul>
              <li>Cut out to transparent PNG, convert, resize, compress</li>
              <li>Upscale 2x / 4x / 8x with Real-ESRGAN tiles</li>
              <li>Erase objects, restore faces, colorize, depth-of-field blur</li>
            </ul>
          </div>
        ) : null}

        {source && tool === 'mask' ? (
          <div class="viewport-hint">
            Mask brush ({st.brushMode === 'add' ? 'paint' : 'subtract'}, {st.brushSize}px): paint over what the eraser should remove. The mask is
            stored in source-image coordinates. Press <kbd>Run pipeline</kbd> to apply MI-GAN.
          </div>
        ) : null}
        {source && tool === 'focus' ? (
          <div class="viewport-hint">
            Focus picker: click the point that must stay sharp. Focus is stored as {Math.round(st.pipeline.depthBlur.focusX * 100)}% x{' '}
            {Math.round(st.pipeline.depthBlur.focusY * 100)}% of the image, then press Run with Depth blur enabled.
          </div>
        ) : null}

        {source && effectiveMode === 'split' && resultRaster ? (
          <>
            <div class="split-label split-label-left">Original</div>
            <div class="split-label split-label-right">Result</div>
            <div
              ref={splitRef}
              class="split-handle"
              style={{ left: `${st.splitPos * 100}%` }}
              title="Drag to compare original and result"
              onPointerDown={(e) => {
                e.stopPropagation();
                (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
                dragRef.current = { kind: 'split' };
              }}
              onPointerMove={(e) => {
                if (dragRef.current?.kind === 'split') {
                  const rect = containerRef.current?.getBoundingClientRect();
                  if (rect) setSplitPos((e.clientX - rect.left) / Math.max(1, rect.width));
                }
              }}
              onPointerUp={(e) => {
                dragRef.current = null;
                if ((e.currentTarget as HTMLElement).hasPointerCapture(e.pointerId)) (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
              }}
            >
              <span class="split-grip" />
            </div>
          </>
        ) : null}

        {source && effectiveMode === 'depth' && !hasDepth ? (
          <div class="viewport-note">No depth map yet. Enable Depth blur with "Keep depth map for preview", then run the pipeline.</div>
        ) : null}

        {source && !hasResult && effectiveMode === 'original' && tool === 'none' ? (
          <div class="viewport-badge">
            {st.source?.name} / {source.width} x {source.height}
          </div>
        ) : null}
        {resultMeta && tool === 'none' && effectiveMode !== 'split' ? (
          <div class="viewport-badge viewport-badge-result">
            {resultMeta.filename} / {resultMeta.width} x {resultMeta.height} / {resultMeta.format?.toUpperCase()} /{' '}
            {formatBytes(resultMeta.bytes)} / {formatMs(resultMeta.ms)}
          </div>
        ) : null}

        {st.running && st.progress ? (
          <div class="run-overlay">
            <div class="run-overlay-card">
              <div class="spinner" />
              <div class="run-overlay-title">
                {st.progress.step ? `${STEP_TITLES[st.progress.step]}` : 'Working'}
              </div>
              <div class="run-overlay-stage">{st.progress.label}</div>
              <div class="progress-track">
                <div class="progress-fill" style={{ width: `${Math.round((st.progress.fraction ?? 0) * 100)}%` }} />
              </div>
              <div class="run-overlay-foot">
                <span>
                  Step {(st.progress.index ?? 0) + 1} of {st.progress.total || 1}
                </span>
                <span>{Math.round((st.progress.fraction ?? 0) * 100)}%</span>
              </div>
            </div>
          </div>
        ) : null}

        {st.error && !st.running ? <div class="viewport-error">{st.error}</div> : null}
      </div>

      <div class="viewport-status">
        <span>
          {effectiveMode.toUpperCase()} view
          {g ? ` / ${g.iw} x ${g.ih} px source / ${(g.scale * 100).toFixed(0)}% display` : ''}
        </span>
        <span class="viewport-status-right">
          {st.hasMask ? 'erase mask painted' : 'no erase mask'} / {st.depthVersion > 0 ? 'depth map ready' : 'no depth map'} /{' '}
          {st.runtime.expertMode ? 'expert mode' : 'standard mode'}
        </span>
      </div>
    </section>
  );
}
