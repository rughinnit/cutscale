import type { Capabilities, LogLevel, RuntimeSettings } from '../lib/types';

export type WorkerKind = 'cutout' | 'corridor' | 'upscale' | 'erase' | 'depth' | 'colorize' | 'face';

export interface WorkerRequest {
  id: number;
  kind: WorkerKind;
  payload: unknown;
  runtime: RuntimeSettings;
  caps: Capabilities;
}

export type WorkerResponse =
  | { id: number; type: 'progress'; fraction: number; stage: string }
  | { id: number; type: 'log'; level: LogLevel; text: string }
  | { id: number; type: 'done'; result: unknown }
  | { id: number; type: 'error'; message: string };

export interface WorkerHooks {
  progress(fraction: number, stage: string): void;
  log(level: LogLevel, text: string): void;
}
