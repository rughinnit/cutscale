import { useEffect } from 'preact/hooks';
import { BatchView } from './components/BatchView';
import { Inspector } from './components/Inspector';
import { LogDrawer } from './components/LogDrawer';
import { ModelsView } from './components/ModelsView';
import { PipelinePanel } from './components/PipelinePanel';
import { TopBar } from './components/TopBar';
import { Viewport } from './components/Viewport';
import { STEP_TITLES } from './lib/steps';
import { cancelBatch, cancelRun, loadSourceFile, loadSourceFromBlob, runSingle } from './state/controller';
import { store, useAppState } from './state/store';

function StatusBar() {
  const st = useAppState();
  const running = st.running && st.progress;
  const tone = st.error && !st.running ? 'err' : st.batchRunning || st.running ? 'busy' : 'ok';
  const text = st.batchRunning
    ? st.batchStage || 'Batch running'
    : running
      ? `${st.progress!.step ? STEP_TITLES[st.progress!.step] + ' - ' : ''}${st.progress!.label}`
      : st.error
        ? `Last run failed: ${st.error}`
        : st.source
          ? `${st.source.name} loaded / ${st.source.width} x ${st.source.height}`
          : 'Ready / local-only processing, no uploads';

  return (
    <footer class="statusbar">
      <div class="status-left">
        <span class={`status-dot status-dot-${tone}`} />
        <span class="status-text" title={text}>
          {text}
        </span>
      </div>
      <div class="status-mid">
        {running ? (
          <>
            <div class="progress-track progress-thin status-progress">
              <div class="progress-fill" style={{ width: `${Math.round((st.progress!.fraction ?? 0) * 100)}%` }} />
            </div>
            <span class="status-pct">{Math.round((st.progress!.fraction ?? 0) * 100)}%</span>
          </>
        ) : st.batchRunning ? (
          <>
            <div class="progress-track progress-thin status-progress">
              <div class="progress-fill" style={{ width: `${Math.round(st.batchOverall * 100)}%` }} />
            </div>
            <span class="status-pct">{Math.round(st.batchOverall * 100)}%</span>
          </>
        ) : null}
      </div>
      <div class="status-right">
        {st.result ? (
          <span class="status-result" title="Last successful run">
            last run {st.result.width} x {st.result.height} in {(st.result.ms / 1000).toFixed(2)} s
          </span>
        ) : null}
        <button
          class={`status-log-btn${st.showLogs ? ' is-active' : ''}`}
          onClick={() => store.set({ showLogs: !st.showLogs })}
          title="Toggle the event log drawer"
        >
          Logs ({st.logs.length})
        </button>
      </div>
    </footer>
  );
}

export function App() {
  const st = useAppState();

  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      if (store.get().view !== 'studio') return;
      const items = e.clipboardData?.items;
      if (!items) return;
      for (const item of items) {
        if (item.type.startsWith('image/')) {
          const file = item.getAsFile();
          if (file) {
            e.preventDefault();
            void loadSourceFromBlob(file, `pasted-${Date.now()}.png`);
            return;
          }
        }
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        if (!store.get().running && !store.get().batchRunning) void runSingle();
      }
      if (e.key === 'Escape') {
        if (store.get().batchRunning) cancelBatch();
        else if (store.get().running) cancelRun();
      }
    };
    window.addEventListener('paste', onPaste);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('paste', onPaste);
      window.removeEventListener('keydown', onKey);
    };
  }, []);

  return (
    <div class="app">
      <TopBar />
      <main class="main">
        {st.view === 'studio' ? (
          <div
            class="studio"
            onDragOver={(e) => {
              if (e.dataTransfer?.types.includes('Files')) e.preventDefault();
            }}
            onDrop={(e) => {
              if (e.defaultPrevented) return;
              const file = e.dataTransfer?.files?.[0];
              if (file) {
                e.preventDefault();
                void loadSourceFile(file);
              }
            }}
          >
            <PipelinePanel />
            <Viewport />
            <Inspector />
          </div>
        ) : null}
        {st.view === 'batch' ? <BatchView /> : null}
        {st.view === 'models' ? <ModelsView /> : null}
      </main>
      <LogDrawer />
      <StatusBar />
    </div>
  );
}
