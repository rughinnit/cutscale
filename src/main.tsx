import { render } from 'preact';
import { App } from './app';
import './styles.css';
import { initApp } from './state/controller';
import { assets, store } from './state/store';

render(<App />, document.getElementById('app') as HTMLElement);
void initApp();

// Debug / automation handle: state and pixel buffers for the console and e2e tests.
(window as unknown as Record<string, unknown>).__cutscale = { store, assets };

if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => undefined);
  });
}
