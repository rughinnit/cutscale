import { useEffect, useRef } from 'preact/hooks';
import { formatClock } from '../lib/format';
import { STEP_TITLES } from '../lib/steps';
import { clearLogs } from '../state/controller';
import { store, useAppState } from '../state/store';

export function LogDrawer() {
  const st = useAppState();
  const bodyRef = useRef<HTMLDivElement>(null);
  const count = st.logs.length;

  useEffect(() => {
    const el = bodyRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [count, st.showLogs]);

  if (!st.showLogs) return null;

  const copyLogs = () => {
    const text = store
      .get()
      .logs.map((l) => `${formatClock(l.at)} [${l.level}] ${l.step ? `(${STEP_TITLES[l.step]}) ` : ''}${l.text}`)
      .join('\n');
    void navigator.clipboard?.writeText(text).catch(() => undefined);
  };

  return (
    <div class="log-drawer" role="region" aria-label="Event log">
      <div class="log-head">
        <strong>Event log</strong>
        <span class="log-count">{count} entries</span>
        <span class="log-head-actions">
          <button class="chip-btn" onClick={copyLogs} title="Copy all log lines to the clipboard">
            Copy
          </button>
          <button class="chip-btn" onClick={clearLogs} title="Clear the log">
            Clear
          </button>
          <button class="chip-btn" onClick={() => store.set({ showLogs: false })} title="Close the log drawer">
            Close
          </button>
        </span>
      </div>
      <div class="log-body" ref={bodyRef}>
        {st.logs.length === 0 ? (
          <div class="log-empty">No events yet. Engine probes, model downloads, step timings and errors appear here.</div>
        ) : (
          st.logs.map((l) => (
            <div class={`log-line log-${l.level}`} key={l.id}>
              <span class="log-time">{formatClock(l.at)}</span>
              <span class={`log-level log-level-${l.level}`}>{l.level}</span>
              {l.step ? <span class="log-step">{STEP_TITLES[l.step]}</span> : null}
              <span class="log-text">{l.text}</span>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
