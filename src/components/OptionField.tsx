import type { JSX } from 'preact';
import type { FieldDef } from '../lib/steps';
import { Badge, Switch } from './ui';

function parseNumber(raw: string): number | null {
  if (raw.trim() === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function clampToField(n: number, field: FieldDef): number {
  let v = n;
  if (field.min !== undefined && v < field.min) v = field.min;
  if (field.max !== undefined && v > field.max) v = field.max;
  return v;
}

/**
 * One labelled option row: control, label, inline help and reset button.
 * Shared by the step inspector and the runtime settings panel.
 */
export function OptionField(props: {
  id: string;
  field: FieldDef;
  value: unknown;
  defaultValue: unknown;
  onChange: (value: unknown) => void;
}) {
  const { id, field, value, defaultValue, onChange } = props;
  const isDefault = JSON.stringify(value) === JSON.stringify(defaultValue);

  let control: JSX.Element;
  if (field.kind === 'bool') {
    control = <Switch checked={!!value} onChange={(v) => onChange(v)} />;
  } else if (field.kind === 'select') {
    const current = String(value);
    const chosen = field.options?.find((o) => String(o.value) === current);
    control = (
      <div class="select-wrap">
        <select
          id={id}
          class="select"
          value={current}
          onChange={(e) => {
            const raw = (e.currentTarget as HTMLSelectElement).value;
            const opt = field.options?.find((o) => String(o.value) === raw);
            onChange(opt ? opt.value : raw);
          }}
        >
          {field.options?.map((o) => (
            <option key={String(o.value)} value={String(o.value)} title={o.hint}>
              {o.label}
            </option>
          ))}
        </select>
        {chosen?.hint ? <span class="field-hint">{chosen.hint}</span> : null}
      </div>
    );
  } else if (field.kind === 'range') {
    const num = typeof value === 'number' ? value : 0;
    const stepVal = field.step ?? 1;
    control = (
      <div class="range-row">
        <input
          id={id}
          class="range"
          type="range"
          min={field.min}
          max={field.max}
          step={stepVal}
          value={num}
          onInput={(e) => {
            const n = parseNumber((e.currentTarget as HTMLInputElement).value);
            if (n !== null) onChange(clampToField(n, field));
          }}
        />
        <span class="num-wrap">
          <input
            class="input input-num"
            type="number"
            min={field.min}
            max={field.max}
            step={stepVal}
            value={num}
            aria-label={`${field.label} numeric value`}
            onChange={(e) => {
              const n = parseNumber((e.currentTarget as HTMLInputElement).value);
              if (n !== null) onChange(clampToField(n, field));
            }}
          />
          {field.unit ? <span class="unit">{field.unit}</span> : null}
        </span>
      </div>
    );
  } else if (field.kind === 'number') {
    const num = typeof value === 'number' ? value : 0;
    control = (
      <span class="num-wrap">
        <input
          id={id}
          class="input input-num input-num-wide"
          type="number"
          min={field.min}
          max={field.max}
          step={field.step ?? 1}
          value={num}
          onChange={(e) => {
            const n = parseNumber((e.currentTarget as HTMLInputElement).value);
            if (n !== null) onChange(clampToField(n, field));
          }}
        />
        {field.unit ? <span class="unit">{field.unit}</span> : null}
      </span>
    );
  } else if (field.kind === 'color') {
    const str = typeof value === 'string' ? value : '#000000';
    control = (
      <span class="color-row">
        <input
          id={id}
          class="color-input"
          type="color"
          value={/^#[0-9a-fA-F]{6}$/.test(str) ? str : '#000000'}
          onInput={(e) => onChange((e.currentTarget as HTMLInputElement).value)}
        />
        <input
          class="input input-hex"
          type="text"
          value={str}
          maxLength={9}
          onChange={(e) => onChange((e.currentTarget as HTMLInputElement).value)}
        />
      </span>
    );
  } else if (field.kind === 'text') {
    control = (
      <input
        id={id}
        class="input"
        type="text"
        value={typeof value === 'string' ? value : ''}
        placeholder={field.placeholder}
        onInput={(e) => onChange((e.currentTarget as HTMLInputElement).value)}
      />
    );
  } else {
    control = <span class="field-value">{String(value ?? '')}</span>;
  }

  return (
    <div class={`field${field.kind === 'bool' ? ' field-bool' : ''}`}>
      <div class="field-head">
        <label class="field-label" for={id}>
          {field.label}
          {field.expert ? (
            <Badge tone="muted" title="Advanced parameter, visible in Expert mode">
              expert
            </Badge>
          ) : null}
        </label>
        {field.kind === 'bool' ? (
          control
        ) : !isDefault ? (
          <button class="link-btn" title={`Reset to default (${String(defaultValue)})`} onClick={() => onChange(defaultValue)}>
            reset
          </button>
        ) : null}
      </div>
      {field.kind !== 'bool' ? control : null}
      <p class="field-help">{field.help}</p>
    </div>
  );
}
