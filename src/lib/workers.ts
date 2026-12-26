import type { Capabilities, RuntimeSettings } from './types';
import type { WorkerHooks, WorkerKind, WorkerRequest, WorkerResponse } from '../workers/protocol';

interface Pending {
  id: number;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  hooks: WorkerHooks;
}

let nextId = 1;

/** One lazily created worker per kind. Calls on a worker are serialised. */
class WorkerClient {
  private worker: Worker | null = null;
  private pending: Pending | null = null;
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly kind: WorkerKind,
    private readonly spawn: () => Worker,
  ) {}

  call<T>(
    payload: unknown,
    runtime: RuntimeSettings,
    caps: Capabilities,
    hooks: WorkerHooks,
    transfer: Transferable[] = [],
  ): Promise<T> {
    const exec = () => this.exec<T>(payload, runtime, caps, hooks, transfer);
    const result = this.queue.then(exec, exec);
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private exec<T>(
    payload: unknown,
    runtime: RuntimeSettings,
    caps: Capabilities,
    hooks: WorkerHooks,
    transfer: Transferable[],
  ): Promise<T> {
    if (!this.worker) this.worker = this.spawn();
    const worker = this.worker;
    const id = nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending = {
        id,
        resolve: resolve as (value: unknown) => void,
        reject,
        hooks,
      };
      worker.onmessage = (ev: MessageEvent<WorkerResponse>) => {
        const msg = ev.data;
        if (!this.pending || msg.id !== this.pending.id) return;
        if (msg.type === 'progress') {
          this.pending.hooks.progress(msg.fraction, msg.stage);
        } else if (msg.type === 'log') {
          this.pending.hooks.log(msg.level, msg.text);
        } else if (msg.type === 'done') {
          const p = this.pending;
          this.pending = null;
          p.resolve(msg.result);
        } else if (msg.type === 'error') {
          const p = this.pending;
          this.pending = null;
          p.reject(new Error(msg.message));
        }
      };
      worker.onerror = (ev) => {
        const p = this.pending;
        this.pending = null;
        if (p) p.reject(new Error(ev.message || `Worker "${this.kind}" crashed`));
        // Drop the broken worker so the next call can respawn it.
        this.worker?.terminate();
        this.worker = null;
      };
      const req: WorkerRequest = { id, kind: this.kind, payload, runtime, caps };
      worker.postMessage(req, transfer);
    });
  }

  terminate(): void {
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    if (this.pending) {
      const p = this.pending;
      this.pending = null;
      p.reject(new Error('Cancelled'));
    }
    this.queue = Promise.resolve();
  }
}

const clients: Record<WorkerKind, WorkerClient> = {
  cutout: new WorkerClient('cutout', () => new Worker(new URL('../workers/cutout.worker.ts', import.meta.url), { type: 'module' })),
  corridor: new WorkerClient('corridor', () => new Worker(new URL('../workers/corridor.worker.ts', import.meta.url), { type: 'module' })),
  upscale: new WorkerClient('upscale', () => new Worker(new URL('../workers/upscale.worker.ts', import.meta.url), { type: 'module' })),
  erase: new WorkerClient('erase', () => new Worker(new URL('../workers/erase.worker.ts', import.meta.url), { type: 'module' })),
  depth: new WorkerClient('depth', () => new Worker(new URL('../workers/depth.worker.ts', import.meta.url), { type: 'module' })),
  colorize: new WorkerClient('colorize', () => new Worker(new URL('../workers/colorize.worker.ts', import.meta.url), { type: 'module' })),
  face: new WorkerClient('face', () => new Worker(new URL('../workers/face.worker.ts', import.meta.url), { type: 'module' })),
};

export function callWorker<T>(
  kind: WorkerKind,
  payload: unknown,
  runtime: RuntimeSettings,
  caps: Capabilities,
  hooks: WorkerHooks,
  transfer: Transferable[] = [],
): Promise<T> {
  return clients[kind].call<T>(payload, runtime, caps, hooks, transfer);
}

/** Terminate every live worker. The next call spawns a fresh one. */
export function terminateWorkers(): void {
  for (const c of Object.values(clients)) c.terminate();
}
