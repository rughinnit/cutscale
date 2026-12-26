import { setView, updateRuntime } from '../state/controller';
import { useAppState, type ViewTab } from '../state/store';
import { Switch } from './ui';

const TABS: { id: ViewTab; label: string }[] = [
  { id: 'studio', label: 'Studio' },
  { id: 'batch', label: 'Batch' },
  { id: 'models', label: 'Engine & models' },
];

export function TopBar() {
  const st = useAppState();
  const caps = st.caps;
  const engineLabel = caps ? (caps.webgpu ? `WebGPU${caps.shaderF16 ? ' + FP16' : ''}` : 'WASM CPU') : 'probing...';
  const batchCount = st.batchItems.length;

  return (
    <header class="topbar">
      <div class="brand">
        <img src="/icon.svg" alt="" width="30" height="30" />
        <div class="brand-text">
          <span class="brand-name">CUTSCALE</span>
          <span class="brand-tag">private in-browser image studio</span>
        </div>
        <span class="version-chip">v0.1</span>
      </div>

      <nav class="tabs" aria-label="Main views">
        {TABS.map((t) => (
          <button
            key={t.id}
            class={`tab${st.view === t.id ? ' is-active' : ''}`}
            onClick={() => setView(t.id)}
            aria-current={st.view === t.id ? 'page' : undefined}
          >
            {t.label}
            {t.id === 'batch' && batchCount > 0 ? <span class="tab-count">{batchCount}</span> : null}
          </button>
        ))}
      </nav>

      <div class="topbar-right">
        <span class={`engine-pill${caps?.webgpu ? ' engine-pill-gpu' : ''}`} title={caps ? `${caps.adapterLabel} / ${caps.cores} cores / ${caps.crossOriginIsolated ? 'cross-origin isolated (threads on)' : 'not cross-origin isolated (single-thread WASM)'}` : 'Detecting WebGPU and CPU capabilities'}>
          <span class="engine-dot" />
          {engineLabel}
        </span>
        <Switch
          small
          checked={st.runtime.expertMode}
          onChange={(v) => updateRuntime('expertMode', v)}
          label="Expert"
          title="Reveal advanced tuning fields in every step"
        />
        <Switch
          small
          checked={st.runtime.autoRun}
          onChange={(v) => updateRuntime('autoRun', v)}
          label="Auto-run"
          title="Re-run the pipeline automatically after every change"
        />
      </div>
    </header>
  );
}
