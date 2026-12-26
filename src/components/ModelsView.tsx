import { formatBytes } from '../lib/format';
import { DEFAULT_RUNTIME } from '../lib/defaults';
import { MODELS, TASK_LABELS, formatMB, type ModelSpec } from '../lib/modelRegistry';
import { totalCoreModelBytes } from '../lib/modelStore';
import { RUNTIME_FIELDS } from '../lib/steps';
import type { RuntimeSettings } from '../lib/types';
import {
  clearAllModels,
  downloadAllCoreModels,
  downloadModel,
  freeWorkerMemory,
  refreshModelCache,
  removeModel,
  updateRuntimeKey,
} from '../state/controller';
import { useAppState } from '../state/store';
import { OptionField } from './OptionField';
import { Badge, Section } from './ui';

const TASK_ORDER: ModelSpec['task'][] = ['cutout', 'corridor', 'upscale', 'erase', 'depth', 'colorize', 'faceDetect', 'faceRestore'];

function ModelRow({ model }: { model: ModelSpec }) {
  const st = useAppState();
  const cached = st.cachedModels.includes(model.id);
  const dl = st.modelDownload?.id === model.id ? st.modelDownload : null;
  const busy = !!st.modelDownload;

  return (
    <div class={`model-row${cached ? ' is-cached' : ''}`}>
      <div class="model-main">
        <div class="model-title-row">
          <span class="model-label">{model.label}</span>
          <Badge tone="muted" title="Weight precision">
            {model.precision}
          </Badge>
          {model.providers.map((p) => (
            <Badge key={p} tone={p === 'webgpu' ? 'accent' : 'muted'} title={p === 'webgpu' ? 'Runs on the GPU via WebGPU' : 'Runs on the CPU via WebAssembly'}>
              {p === 'webgpu' ? 'WebGPU' : 'WASM'}
            </Badge>
          ))}
          {model.optional ? (
            <Badge tone="warn" title="Not part of the default fetch set; download on demand">
              optional
            </Badge>
          ) : null}
          {cached ? <Badge tone="ok">cached</Badge> : <Badge tone="muted">not downloaded</Badge>}
        </div>
        <p class="model-desc">{model.description}</p>
        <div class="model-meta">
          <span>{formatMB(model.bytes)}</span>
          <span title={model.license}>licence: {model.license}</span>
          <span class="mono-sm" title={model.sha256}>
            sha256 {model.sha256.slice(0, 12)}...
          </span>
          <a href={model.source} target="_blank" rel="noreferrer noopener" class="model-link">
            source
          </a>
        </div>
        {dl ? (
          <div class="model-progress">
            <div class="run-progress-head">
              <span class="run-progress-label">{dl.label}</span>
              <span class="run-progress-pct">{Math.round(dl.fraction * 100)}%</span>
            </div>
            <div class="progress-track progress-thin">
              <div class="progress-fill" style={{ width: `${Math.round(dl.fraction * 100)}%` }} />
            </div>
          </div>
        ) : null}
      </div>
      <div class="model-actions">
        <button class="btn btn-sm" disabled={busy} onClick={() => void downloadModel(model.id)} title={cached ? 'Re-verify the cached copy and load it' : 'Download, verify its SHA-256 and cache it'}>
          {cached ? 'Verify' : 'Download'}
        </button>
        <button class="btn btn-sm btn-ghost" disabled={!cached || busy} onClick={() => void removeModel(model.id)} title="Remove this weight file from the browser cache">
          Remove
        </button>
      </div>
    </div>
  );
}

export function ModelsView() {
  const st = useAppState();
  const caps = st.caps;
  const core = MODELS.filter((m) => !m.optional);
  const cachedCore = core.filter((m) => st.cachedModels.includes(m.id)).length;
  const storagePct = st.storage && st.storage.quota > 0 ? Math.min(100, (st.storage.usage / st.storage.quota) * 100) : 0;
  const runtimeValues = st.runtime as unknown as Record<string, unknown>;
  const runtimeDefaults = DEFAULT_RUNTIME as unknown as Record<string, unknown>;

  return (
    <div class="page models-page">
      <div class="page-head">
        <div>
          <h1>Engine &amp; models</h1>
          <p class="page-lead">
            Cutscale runs every model in your browser with ONNX Runtime Web. This page shows what the browser can do, lets you tune the
            inference runtime, and manages the weight files kept in the local cache. Nothing here sends image data anywhere.
          </p>
        </div>
        <div class="page-head-actions">
          <button class="btn btn-ghost" onClick={() => void refreshModelCache()} title="Re-read the browser cache and storage quota">
            Refresh status
          </button>
        </div>
      </div>

      <div class="models-grid">
        <div class="models-main">
          <Section title="Runtime settings" hint="Global defaults. Each AI step can override the provider with its own Engine select.">
            {RUNTIME_FIELDS.map((section) => (
              <div class="runtime-group" key={section.title}>
                <h4>{section.title}</h4>
                {section.description ? <p class="field-section-desc">{section.description}</p> : null}
                <div class="field-section-body">
                  {section.fields.map((f) => (
                    <OptionField
                      key={f.key}
                      id={`rt-${f.key}`}
                      field={f}
                      value={runtimeValues[f.key]}
                      defaultValue={runtimeDefaults[f.key]}
                      onChange={(v) => updateRuntimeKey(f.key as keyof RuntimeSettings, v)}
                    />
                  ))}
                </div>
              </div>
            ))}
          </Section>

          <Section
            title="Model weights"
            hint={`${cachedCore} / ${core.length} core models cached / core set is ${formatMB(totalCoreModelBytes())} / weights are fetched on first use and verified by SHA-256`}
            right={
              <span class="model-head-actions">
                <button class="btn btn-sm btn-primary" disabled={!!st.modelDownload || cachedCore === core.length} onClick={() => void downloadAllCoreModels()}>
                  {cachedCore === core.length ? 'Core set cached' : 'Download core set'}
                </button>
                <button class="btn btn-sm btn-ghost" disabled={!!st.modelDownload} onClick={() => void clearAllModels()} title="Delete every cached model weight file">
                  Clear cache
                </button>
                <button class="btn btn-sm btn-ghost" disabled={st.running || st.batchRunning} onClick={freeWorkerMemory} title="Terminate worker sessions and release model memory held in RAM/VRAM">
                  Unload memory
                </button>
              </span>
            }
          >
            {TASK_ORDER.map((task) => {
              const list = MODELS.filter((m) => m.task === task);
              if (!list.length) return null;
              return (
                <div class="model-group" key={task}>
                  <h4 class="model-group-title">
                    {TASK_LABELS[task]} <span class="count-chip">{list.length}</span>
                  </h4>
                  <div class="model-list">
                    {list.map((m) => (
                      <ModelRow key={m.id} model={m} />
                    ))}
                  </div>
                </div>
              );
            })}
            <p class="licence-note">
              Weights are not part of the source repository; they are downloaded from their upstream hosting pages and remain under their
              own licences. Review each licence before commercial redistribution, in particular:
              the CorridorKey ONNX exports are under the Corridor Key Licence 1.0 (CC BY-NC-SA 4.0 with additional terms: outputs are
              yours and commercial work is allowed, but the weights may not be resold and no paid inference API may be offered;
              attribution to CorridorKey is required; CorridorKey is by Corridor Digital, ONNX exports by alexandrealvaro);
              the IS-Net conversion's model card declares AGPL-3.0 while the upstream DIS repository is Apache-2.0;
              Real-ESRGAN weights are BSD-3-Clause; DDColor, Depth Anything and SCRFD are Apache-2.0 (CC-BY 4.0 for RVM where used upstream).
              Model inputs and outputs never leave this device; the only network requests are weight downloads (and the page itself
              when first loaded).
            </p>
          </Section>
        </div>

        <div class="models-side">
          <Section title="Browser capabilities" hint="Probed once at startup.">
            {caps ? (
              <dl class="cap-list">
                <div>
                  <dt>WebGPU</dt>
                  <dd>{caps.webgpu ? <Badge tone="ok">available</Badge> : <Badge tone="warn">unavailable - WASM only</Badge>}</dd>
                </div>
                <div>
                  <dt>Adapter</dt>
                  <dd>{caps.adapterLabel}</dd>
                </div>
                <div>
                  <dt>shader-f16</dt>
                  <dd>{caps.shaderF16 ? 'yes (FP16 models run on GPU)' : 'no (FP32 builds used)'}</dd>
                </div>
                <div>
                  <dt>Max buffer size</dt>
                  <dd>{caps.maxBufferSize ? formatBytes(caps.maxBufferSize) : '-'}</dd>
                </div>
                <div>
                  <dt>Storage buffers / stage</dt>
                  <dd>{caps.maxStorageBuffersPerShaderStage || '-'}</dd>
                </div>
                <div>
                  <dt>Cross-origin isolated</dt>
                  <dd>{caps.crossOriginIsolated ? 'yes (WASM threads enabled)' : 'no (single-thread WASM)'}</dd>
                </div>
                <div>
                  <dt>CPU cores</dt>
                  <dd>{caps.cores}</dd>
                </div>
                <div>
                  <dt>Device memory</dt>
                  <dd>{caps.deviceMemory ? `${caps.deviceMemory} GB (reported)` : 'not reported'}</dd>
                </div>
                <div>
                  <dt>Secure context</dt>
                  <dd>{caps.secureContext ? 'yes' : 'no'}</dd>
                </div>
              </dl>
            ) : (
              <div class="empty-inline">Probing browser capabilities...</div>
            )}
            {caps ? <p class="cap-ua">{caps.userAgent}</p> : null}
          </Section>

          <Section title="Weight cache" hint="Stored in the Origin Private File System (cutscale-models) with the Cache API as fallback for browsers without OPFS.">
            {st.storage ? (
              <div class="storage-box">
                <div class="run-progress-head">
                  <span class="run-progress-label">
                    {formatBytes(st.storage.usage)} used of {formatBytes(st.storage.quota)} quota
                  </span>
                  <span class="run-progress-pct">{storagePct.toFixed(1)}%</span>
                </div>
                <div class="progress-track">
                  <div class="progress-fill" style={{ width: `${Math.max(1, storagePct)}%` }} />
                </div>
                <p class="field-help">
                  Model files are stored once per origin and verified against their SHA-256 every time they are loaded. Spatial storage
                  (OPFS) holds weights of any size, including the 340 MB GFPGAN file that the Cache API refuses. The browser may evict
                  the data under storage pressure; downloading again restores it.
                </p>
              </div>
            ) : (
              <div class="empty-inline">Storage estimate is not available in this browser.</div>
            )}
            <ul class="help-list">
              <li>WebGPU + shader-f16: FP16 builds run on the GPU (BiRefNet-Lite, Real-ESRGAN, Depth Anything).</li>
              <li>WebGPU without shader-f16: FP32 builds are used instead.</li>
              <li>No WebGPU (or Engine set to WebAssembly): ORMBG FP16 for cutouts, FP32 Real-ESRGAN, INT8 depth, DDColor and GFPGAN on CPU.</li>
              <li>If a WebGPU session cannot start or fails, the worker falls back to WebAssembly automatically and logs it.</li>
              <li>Unload memory terminates the workers; cached weights stay on disk and reload instantly next time.</li>
            </ul>
          </Section>
        </div>
      </div>
    </div>
  );
}
