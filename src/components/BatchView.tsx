import { useRef, useState } from 'preact/hooks';
import { formatBytes } from '../lib/format';
import { STEP_TITLES } from '../lib/steps';
import type { BatchItem } from '../lib/types';
import {
  addBatchFiles,
  cancelBatch,
  clearBatch,
  downloadBatchZip,
  removeBatchItem,
  runBatch,
  setView,
  updateBatchOption,
} from '../state/controller';
import { assets, useAppState } from '../state/store';
import { Badge, Section, Switch } from './ui';

function statusTone(status: BatchItem['status']): 'muted' | 'accent' | 'ok' | 'err' | 'warn' {
  switch (status) {
    case 'running':
      return 'accent';
    case 'done':
      return 'ok';
    case 'error':
      return 'err';
    case 'skipped':
      return 'warn';
    default:
      return 'muted';
  }
}

export function BatchView() {
  const st = useAppState();
  const imagesRef = useRef<HTMLInputElement>(null);
  const folderRef = useRef<HTMLInputElement>(null);
  const [drag, setDrag] = useState(false);

  const steps = st.pipeline.order.filter((s) => s !== 'export' && st.pipeline.enabled[s]);
  const done = st.batchItems.filter((i) => i.status === 'done').length;
  const failed = st.batchItems.filter((i) => i.status === 'error').length;
  const skipped = st.batchItems.filter((i) => i.status === 'skipped').length;
  const zip = assets.batchZip;

  return (
    <div class="page batch-page">
      <div class="page-head">
        <div>
          <h1>Batch</h1>
          <p class="page-lead">
            Run the Studio pipeline across a queue of files and download one zip. Everything is processed locally, one file at a time, so
            the AI models stay loaded between images and only download once. Folder drops keep their relative paths inside the archive.
          </p>
        </div>
        <div class="page-head-actions">
          <button class="btn" onClick={() => setView('studio')}>
            Edit pipeline in Studio
          </button>
        </div>
      </div>

      <div class="batch-summary card">
        <div class="batch-summary-line">
          <span class="batch-summary-label">Active pipeline</span>
          <span class="pipeline-flow">
            {steps.length === 0 ? <span class="flow-step">no processing steps</span> : null}
            {steps.map((s, i) => (
              <span key={s} class="flow-item">
                {i > 0 ? <span class="flow-arrow">-&gt;</span> : null}
                <span class="flow-step">{STEP_TITLES[s]}</span>
              </span>
            ))}
            <span class="flow-arrow">-&gt;</span>
            <span class="flow-step flow-step-export">
              Export {st.pipeline.export.format.toUpperCase()} / q{st.pipeline.export.quality}
              {st.pipeline.export.targetSizeKB > 0 ? ` / <= ${st.pipeline.export.targetSizeKB} KB` : ''}
              {st.pipeline.export.maxDimension > 0 ? ` / max ${st.pipeline.export.maxDimension}px` : ''}
            </span>
          </span>
        </div>
        <p class="batch-summary-note">
          Presets, step order and every option are shared with the Studio view and saved in this browser. Mask-based steps reuse the mask
          painted in Studio, rescaled to each file.
        </p>
      </div>

      <div class="batch-grid">
        <div class="batch-left">
          <Section title="Add images" hint="JPEG, PNG, WebP, AVIF, GIF, BMP, SVG. Drop files or a folder anywhere in this box.">
            <div
              class={`batch-drop${drag ? ' is-drag' : ''}`}
              onDragOver={(e) => {
                e.preventDefault();
                setDrag(true);
              }}
              onDragLeave={() => setDrag(false)}
              onDrop={(e) => {
                e.preventDefault();
                e.stopPropagation();
                setDrag(false);
                if (e.dataTransfer?.files?.length) addBatchFiles(e.dataTransfer.files);
              }}
            >
              <button class="btn btn-primary" onClick={() => imagesRef.current?.click()} disabled={st.batchRunning}>
                Add images
              </button>
              <button class="btn" onClick={() => folderRef.current?.click()} disabled={st.batchRunning}>
                Add folder
              </button>
              <span class="batch-drop-hint">or drag files / folders here</span>
              <input
                ref={imagesRef}
                type="file"
                accept="image/*"
                multiple
                class="visually-hidden"
                onChange={(e) => {
                  const files = (e.currentTarget as HTMLInputElement).files;
                  if (files?.length) addBatchFiles(files);
                  (e.currentTarget as HTMLInputElement).value = '';
                }}
              />
              <input
                ref={(el) => {
                  folderRef.current = el;
                  if (el) {
                    el.setAttribute('webkitdirectory', '');
                    el.setAttribute('directory', '');
                  }
                }}
                type="file"
                multiple
                class="visually-hidden"
                onChange={(e) => {
                  const files = (e.currentTarget as HTMLInputElement).files;
                  if (files?.length) addBatchFiles(files);
                  (e.currentTarget as HTMLInputElement).value = '';
                }}
              />
            </div>
          </Section>

          <Section
            title={`Queue (${st.batchItems.length})`}
            hint={st.batchItems.length ? `${done} done / ${failed} failed / ${skipped} skipped` : 'No files queued yet.'}
            right={
              <button class="btn btn-sm btn-ghost" onClick={clearBatch} disabled={!st.batchItems.length || st.batchRunning}>
                Clear queue
              </button>
            }
          >
            {st.batchItems.length === 0 ? (
              <div class="empty-inline">
                Add images above. Each file runs the same enabled steps as Studio, then gets encoded with the export settings and packed
                into <code>zip</code>.
              </div>
            ) : (
              <div class="batch-list" role="list">
                {st.batchItems.map((item, idx) => (
                  <div class={`batch-item batch-${item.status}`} role="listitem" key={item.id}>
                    <span class="batch-num">{String(idx + 1).padStart(2, '0')}</span>
                    <div class="batch-item-main">
                      <div class="batch-item-name" title={item.relPath}>
                        {item.name}
                        {item.relPath.includes('/') ? <span class="batch-item-path"> / {item.relPath}</span> : null}
                      </div>
                      <div class="batch-item-sub">
                        {formatBytes(item.file.size)}
                        {item.outBytes ? ` -> ${formatBytes(item.outBytes)}` : ''}
                        {item.outName ? ` / ${item.outName}` : ''}
                      </div>
                      {item.status === 'running' ? (
                        <div class="progress-track progress-thin">
                          <div class="progress-fill" style={{ width: `${Math.round(item.progress * 100)}%` }} />
                        </div>
                      ) : null}
                      {item.status === 'running' && item.stage ? <div class="batch-item-stage">{item.stage}</div> : null}
                      {item.status === 'done' && item.message ? <div class="batch-item-msg ok">{item.message}</div> : null}
                      {item.error ? <div class="batch-item-msg err">{item.error}</div> : null}
                    </div>
                    <div class="batch-item-side">
                      <Badge tone={statusTone(item.status)}>{item.status}</Badge>
                      {item.status === 'pending' && !st.batchRunning ? (
                        <button class="mini-btn" title="Remove from queue" onClick={() => removeBatchItem(item.id)}>
                          remove
                        </button>
                      ) : null}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </Section>
        </div>

        <div class="batch-right">
          <Section title="Batch controls" hint="The zip contains every successful output, keeping folder structure.">
            <div class="field">
              <div class="field-head">
                <label class="field-label" for="batch-zip-name">
                  Zip name
                </label>
              </div>
              <input
                id="batch-zip-name"
                class="input"
                type="text"
                value={st.batchOptions.zipName}
                disabled={st.batchRunning}
                onInput={(e) => updateBatchOption('zipName', (e.currentTarget as HTMLInputElement).value)}
              />
              <p class="field-help">Downloaded as {st.batchOptions.zipName || 'cutscale-batch'}.zip, also used in the manifest.</p>
            </div>
            <div class="field field-bool">
              <div class="field-head">
                <label class="field-label">Include manifest</label>
                <Switch checked={st.batchOptions.includeManifest} onChange={(v) => updateBatchOption('includeManifest', v)} />
              </div>
              <p class="field-help">Adds cutscale-manifest.json to the zip with the enabled steps, export options, inputs, outputs and byte sizes.</p>
            </div>
            <div class="field field-bool">
              <div class="field-head">
                <label class="field-label">Stop on first error</label>
                <Switch checked={st.batchOptions.stopOnError} onChange={(v) => updateBatchOption('stopOnError', v)} />
              </div>
              <p class="field-help">When on, a failed file stops the whole batch. When off, failed files are reported and the rest keep running.</p>
            </div>

            <div class="batch-run-actions">
              {st.batchRunning ? (
                <button class="btn btn-danger" onClick={cancelBatch}>
                  Cancel batch
                </button>
              ) : (
                <button class="btn btn-primary" onClick={() => void runBatch()} disabled={!st.batchItems.length || st.running}>
                  Run batch ({st.batchItems.length})
                </button>
              )}
              <button class="btn" onClick={downloadBatchZip} disabled={!st.batchZipReady || !zip}>
                Download zip
              </button>
            </div>

            {st.batchRunning || st.batchStage ? (
              <div class="batch-progress">
                <div class="run-progress-head">
                  <span class="run-progress-label">{st.batchStage || (st.batchRunning ? 'Running...' : '')}</span>
                  <span class="run-progress-pct">{Math.round(st.batchOverall * 100)}%</span>
                </div>
                <div class="progress-track">
                  <div class="progress-fill" style={{ width: `${Math.round(st.batchOverall * 100)}%` }} />
                </div>
              </div>
            ) : null}

            {st.batchZipReady && zip ? (
              <div class="zip-ready">
                <Badge tone="ok">zip ready</Badge>
                <span>
                  {zip.name} / {formatBytes(zip.bytes)} / {done} output{done === 1 ? '' : 's'}
                </span>
              </div>
            ) : null}
          </Section>

          <Section title="How batch works">
            <ul class="help-list">
              <li>Files are decoded, processed and encoded locally; nothing is uploaded anywhere.</li>
              <li>The first file downloads any missing model weights. Later files reuse the loaded ONNX sessions.</li>
              <li>Output names use the export filename suffix, for example product-cutscale.png.</li>
              <li>Every output keeps its folder path from a folder drop; name collisions get a numeric suffix.</li>
              <li>Large queues are processed sequentially to keep memory bounded. You can cancel at any time; finished files stay in the zip.</li>
              <li>AI steps that depend on canvas interaction (erase mask) reuse the mask painted in Studio, rescaled per image.</li>
            </ul>
          </Section>
        </div>
      </div>
    </div>
  );
}
