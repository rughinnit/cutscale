import { useRef, useState } from 'preact/hooks';
import { AI_STEPS, type StepId } from '../lib/types';
import { STEP_SUMMARIES, STEP_TITLES } from '../lib/steps';
import { formatBytes, formatMs } from '../lib/format';
import {
  applyPresetById,
  cancelRun,
  deletePreset,
  downloadResult,
  exportPipelineJson,
  importPipelineJson,
  loadSourceFile,
  moveStep,
  resetPipelineAction,
  runSingle,
  saveCurrentAsPreset,
  selectStep,
  setView,
  toggleStep,
} from '../state/controller';
import { useAppState } from '../state/store';
import { Badge } from './ui';

function SourceBlock() {
  const st = useAppState();
  const inputRef = useRef<HTMLInputElement>(null);
  const [drag, setDrag] = useState(false);
  const src = st.source;

  return (
    <div class="source-block">
      {src ? (
        <div class="source-card">
          <div class="source-name" title={src.name}>
            {src.name}
          </div>
          <div class="source-meta">
            {src.width} x {src.height} px / {formatBytes(src.size)} / {(src.width * src.height / 1e6).toFixed(2)} MP
          </div>
          <div class="source-actions">
            <button class="btn btn-sm" onClick={() => inputRef.current?.click()} disabled={st.running}>
              Replace image
            </button>
            <button class="btn btn-sm btn-ghost" onClick={() => setView('batch')} title="Process many images with this pipeline">
              Batch mode
            </button>
          </div>
        </div>
      ) : (
        <button
          class={`dropzone${drag ? ' is-drag' : ''}`}
          onClick={() => inputRef.current?.click()}
          onDragOver={(e) => {
            e.preventDefault();
            setDrag(true);
          }}
          onDragLeave={() => setDrag(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDrag(false);
            const f = e.dataTransfer?.files?.[0];
            if (f) void loadSourceFile(f);
          }}
        >
          <span class="dropzone-title">Drop an image here</span>
          <span class="dropzone-sub">or click to browse / or paste with Ctrl+V</span>
          <span class="dropzone-formats">JPEG / PNG / WebP / AVIF / GIF / BMP / SVG</span>
        </button>
      )}
      <input
        ref={inputRef}
        type="file"
        accept="image/*"
        class="visually-hidden"
        onChange={(e) => {
          const f = (e.currentTarget as HTMLInputElement).files?.[0];
          if (f) void loadSourceFile(f);
          (e.currentTarget as HTMLInputElement).value = '';
        }}
      />
    </div>
  );
}

function PresetRow() {
  const st = useAppState();
  const [saving, setSaving] = useState(false);
  const [name, setName] = useState('');
  const active = st.presets.find((p) => p.id === st.activePresetId);
  const canDelete = !!active && !active.builtin;

  return (
    <div class="preset-row">
      <select
        class="select preset-select"
        value={st.activePresetId ?? ''}
        title={active?.description ?? 'Choose a pipeline preset'}
        onChange={(e) => {
          const id = (e.currentTarget as HTMLSelectElement).value;
          if (id) applyPresetById(id);
        }}
      >
        {!active ? <option value="">Custom pipeline</option> : null}
        {st.presets.map((p) => (
          <option key={p.id} value={p.id}>
            {p.builtin ? p.name : `${p.name} (custom)`}
          </option>
        ))}
      </select>
      <button
        class="btn btn-sm btn-ghost"
        title="Save the current pipeline as a reusable preset"
        onClick={() => {
          setSaving((s) => !s);
          setName('');
        }}
      >
        Save
      </button>
      <button class="btn btn-sm btn-ghost" disabled={!canDelete} title="Delete the selected custom preset" onClick={() => active && deletePreset(active.id)}>
        Delete
      </button>
      {saving ? (
        <div class="preset-save-row">
          <input
            class="input"
            type="text"
            placeholder="Preset name"
            value={name}
            maxLength={60}
            onInput={(e) => setName((e.currentTarget as HTMLInputElement).value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                saveCurrentAsPreset(name);
                setSaving(false);
              }
              if (e.key === 'Escape') setSaving(false);
            }}
          />
          <button
            class="btn btn-sm btn-primary"
            onClick={() => {
              saveCurrentAsPreset(name);
              setSaving(false);
            }}
          >
            Save preset
          </button>
        </div>
      ) : null}
    </div>
  );
}

function JsonActions() {
  const inputRef = useRef<HTMLInputElement>(null);
  return (
    <div class="json-actions">
      <button
        class="btn btn-sm btn-ghost"
        title="Download the complete pipeline settings as JSON"
        onClick={() => {
          const blob = new Blob([exportPipelineJson()], { type: 'application/json' });
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = 'cutscale-pipeline.json';
          a.click();
          setTimeout(() => URL.revokeObjectURL(url), 5000);
        }}
      >
        Export JSON
      </button>
      <button class="btn btn-sm btn-ghost" title="Import a pipeline or preset JSON file" onClick={() => inputRef.current?.click()}>
        Import JSON
      </button>
      <button class="btn btn-sm btn-ghost" title="Reset the pipeline to the built-in Transparent PNG defaults" onClick={resetPipelineAction}>
        Reset
      </button>
      <input
        ref={inputRef}
        type="file"
        accept="application/json,.json"
        class="visually-hidden"
        onChange={async (e) => {
          const f = (e.currentTarget as HTMLInputElement).files?.[0];
          (e.currentTarget as HTMLInputElement).value = '';
          if (f) importPipelineJson(await f.text());
        }}
      />
    </div>
  );
}

function StepCard(props: { step: StepId; index: number; total: number }) {
  const st = useAppState();
  const { step, index, total } = props;
  const enabled = step === 'export' ? true : !!st.pipeline.enabled[step];
  const selected = st.selectedStep === step;
  const ai = AI_STEPS.includes(step);

  return (
    <div
      class={`step-card${selected ? ' is-selected' : ''}${enabled ? '' : ' is-off'}`}
      onClick={() => selectStep(step)}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          selectStep(step);
        }
      }}
    >
      <div class="step-card-top">
        <span class="step-index">{String(index + 1).padStart(2, '0')}</span>
        {step !== 'export' ? (
          <input
            type="checkbox"
            class="step-check"
            checked={enabled}
            title={enabled ? 'Disable this step' : 'Enable this step'}
            aria-label={`Enable ${STEP_TITLES[step]}`}
            onClick={(e) => e.stopPropagation()}
            onChange={(e) => toggleStep(step, (e.currentTarget as HTMLInputElement).checked)}
          />
        ) : (
          <span class="step-always" title="Export always runs after the processing steps">
            out
          </span>
        )}
        <span class="step-title">{STEP_TITLES[step]}</span>
        {ai ? <Badge tone="ai" title="Runs an ONNX model in a Web Worker">AI</Badge> : null}
        <span class="step-move">
          <button
            class="mini-btn"
            title="Move earlier"
            disabled={index === 0 || step === 'export'}
            onClick={(e) => {
              e.stopPropagation();
              moveStep(step, -1);
            }}
          >
            up
          </button>
          <button
            class="mini-btn"
            title="Move later"
            disabled={index === total - 1 || step === 'export' || st.pipeline.order[index + 1] === 'export'}
            onClick={(e) => {
              e.stopPropagation();
              moveStep(step, 1);
            }}
          >
            dn
          </button>
        </span>
      </div>
      <div class="step-summary">{STEP_SUMMARIES[step]}</div>
      {step === 'erase' && enabled ? (
        <div class={`step-flag${st.hasMask ? ' is-ok' : ' is-warn'}`}>{st.hasMask ? 'Mask painted - ready' : 'No mask painted yet - use the Mask brush on the canvas'}</div>
      ) : null}
    </div>
  );
}

export function PipelinePanel() {
  const st = useAppState();
  const enabledCount = st.pipeline.order.filter((s) => s !== 'export' && st.pipeline.enabled[s]).length;
  const result = st.result;

  return (
    <aside class="panel pipeline-panel" aria-label="Source and pipeline">
      <div class="panel-scroll">
        <div class="panel-block">
          <div class="panel-block-head">
            <h2>Source</h2>
          </div>
          <SourceBlock />
        </div>

        <div class="panel-block">
          <div class="panel-block-head">
            <h2>Preset</h2>
            <JsonActions />
          </div>
          <PresetRow />
        </div>

        <div class="panel-block panel-grow">
          <div class="panel-block-head">
            <h2>
              Pipeline <span class="count-chip">{enabledCount} active / {st.pipeline.order.length}</span>
            </h2>
          </div>
          <p class="panel-hint">
            Steps run from top to bottom. Every step is optional and keeps its settings when disabled. Reorder them with up / dn; the
            inspector on the right exposes every parameter of the selected step.
          </p>
          <div class="step-list">
            {st.pipeline.order.map((step, i) => (
              <StepCard key={step} step={step} index={i} total={st.pipeline.order.length} />
            ))}
          </div>
        </div>
      </div>

      <div class="pipeline-footer">
        {st.running && st.progress ? (
          <div class="run-progress">
            <div class="run-progress-head">
              <span class="run-progress-label">
                {st.progress.step ? `${STEP_TITLES[st.progress.step]} - ` : ''}
                {st.progress.label}
              </span>
              <span class="run-progress-pct">{st.progress.fraction !== null ? `${Math.round(st.progress.fraction * 100)}%` : ''}</span>
            </div>
            <div class="progress-track">
              <div class="progress-fill" style={{ width: `${Math.round((st.progress.fraction ?? 0) * 100)}%` }} />
            </div>
          </div>
        ) : null}
        <div class="run-row">
          {st.running ? (
            <button class="btn btn-danger btn-run" onClick={cancelRun}>
              Cancel run
            </button>
          ) : (
            <button class="btn btn-primary btn-run" disabled={!st.source} onClick={() => void runSingle()} title="Run all enabled steps (Ctrl+Enter)">
              Run pipeline
            </button>
          )}
          <button class="btn btn-run" disabled={!result} onClick={downloadResult} title={result ? `Download ${result.filename}` : 'Run the pipeline first'}>
            Download
          </button>
        </div>
        {result ? (
          <div class="result-meta">
            <span>
              {result.width} x {result.height} px / {result.format?.toUpperCase()} / {formatBytes(result.bytes)}
            </span>
            <span>{formatMs(result.ms)}</span>
            {result.filename ? <span class="result-file" title={result.filename}>{result.filename}</span> : null}
          </div>
        ) : st.source && !st.running ? (
          <div class="result-meta muted">{st.dirty ? 'Settings changed - press Run (Ctrl+Enter) to refresh the result.' : 'No result yet.'}</div>
        ) : null}
      </div>
    </aside>
  );
}
