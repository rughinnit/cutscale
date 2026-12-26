import { DEFAULT_VALUES } from '../lib/defaults';
import { STEP_DEFS, fieldVisible } from '../lib/steps';
import { selectStep, toggleStep, updateStepOption } from '../state/controller';
import { useAppState } from '../state/store';
import { OptionField } from './OptionField';
import { Badge, Switch } from './ui';

export function Inspector() {
  const st = useAppState();
  const step = st.selectedStep;

  if (!step) {
    return (
      <aside class="panel inspector" aria-label="Step options">
        <div class="empty-state">
          <h3>No step selected</h3>
          <p>Pick a step on the left to edit its parameters. Every option is documented inline and persisted in your browser.</p>
        </div>
      </aside>
    );
  }

  const def = STEP_DEFS[step];
  const values = (st.pipeline as unknown as Record<string, Record<string, unknown>>)[step];
  const defaults = DEFAULT_VALUES[step] as unknown as Record<string, unknown>;
  const enabled = step === 'export' ? true : !!st.pipeline.enabled[step];
  const hiddenExpert = def.sections
    .flatMap((s) => s.fields)
    .filter((f) => f.expert && !st.runtime.expertMode && fieldVisible(f, values)).length;
  const visibleFields = def.sections
    .flatMap((s) => s.fields)
    .filter((f) => !f.expert || st.runtime.expertMode).length;

  return (
    <aside class="panel inspector" aria-label="Step options">
      <div class="panel-scroll">
        <div class="inspector-head">
          <div class="inspector-title-row">
            <button class="back-btn" title="Deselect step" onClick={() => selectStep(null)}>
              x
            </button>
            <h2>{def.title}</h2>
            {def.ai ? <Badge tone="ai">AI model</Badge> : null}
            <span class="inspector-toggle">
              {step !== 'export' ? (
                <Switch checked={enabled} onChange={(v) => toggleStep(step, v)} label={enabled ? 'Enabled' : 'Disabled'} />
              ) : (
                <Badge tone="ok">Always on</Badge>
              )}
            </span>
          </div>
          <p class="inspector-summary">{def.summary}</p>
          <p class="inspector-detail">{def.detail}</p>
          <div class="inspector-stats">
            <span>{visibleFields} visible parameters</span>
            {hiddenExpert > 0 ? <span>{hiddenExpert} expert parameters hidden</span> : null}
          </div>
        </div>

        {!enabled && step !== 'export' ? (
          <div class="notice notice-warn">
            This step is disabled. Its options are kept; flip the Enabled switch above to run it in the pipeline.
          </div>
        ) : null}

        {def.sections.map((section) => {
          const visible = section.fields.filter((f) => fieldVisible(f, values) && (!f.expert || st.runtime.expertMode));
          if (!visible.length) return null;
          return (
            <section class="field-section" key={section.title}>
              <h3 class="field-section-title">{section.title}</h3>
              {section.description ? <p class="field-section-desc">{section.description}</p> : null}
              <div class="field-section-body">
                {visible.map((f) => (
                  <OptionField
                    key={f.key}
                    id={`f-${step}-${f.key}`}
                    field={f}
                    value={values[f.key]}
                    defaultValue={defaults[f.key]}
                    onChange={(v) => updateStepOption(step, f.key, v)}
                  />
                ))}
              </div>
            </section>
          );
        })}

        {hiddenExpert > 0 ? (
          <div class="notice">
            Expert mode is off. Enable it in the header to reveal {hiddenExpert} advanced parameter{hiddenExpert === 1 ? '' : 's'} for this
            step.
          </div>
        ) : null}
      </div>
    </aside>
  );
}
