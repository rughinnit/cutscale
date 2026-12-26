import type { ComponentChildren } from 'preact';

export function Switch(props: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label?: string;
  title?: string;
  disabled?: boolean;
  small?: boolean;
}) {
  return (
    <label class={`switch${props.small ? ' switch-sm' : ''}${props.disabled ? ' is-disabled' : ''}`} title={props.title}>
      <input
        type="checkbox"
        checked={props.checked}
        disabled={props.disabled}
        onChange={(e) => props.onChange((e.currentTarget as HTMLInputElement).checked)}
      />
      <span class="switch-track">
        <span class="switch-thumb" />
      </span>
      {props.label ? <span class="switch-label">{props.label}</span> : null}
    </label>
  );
}

export function Badge(props: { tone?: 'ai' | 'ok' | 'warn' | 'err' | 'muted' | 'accent'; children: ComponentChildren; title?: string }) {
  return (
    <span class={`badge badge-${props.tone ?? 'muted'}`} title={props.title}>
      {props.children}
    </span>
  );
}

export function Section(props: { title: string; hint?: string; children: ComponentChildren; right?: ComponentChildren }) {
  return (
    <section class="section">
      <div class="section-head">
        <div>
          <h3>{props.title}</h3>
          {props.hint ? <p class="section-hint">{props.hint}</p> : null}
        </div>
        {props.right ? <div class="section-right">{props.right}</div> : null}
      </div>
      <div class="section-body">{props.children}</div>
    </section>
  );
}
