import type { Contract, Unit } from './api';

export const units: [Unit, string][] = [
  ['auto', 'Определить по файлу'], ['millimeter', 'Миллиметры'], ['centimeter', 'Сантиметры'],
  ['inch', 'Дюймы'], ['micron', 'Микрометры'], ['foot', 'Футы'], ['meter', 'Метры'],
];
export const modelFormats = ['stl', 'obj', '3mf'];
export const modelFile = (files: Contract['FileInfo'][]) => files.find(file => modelFormats.includes(file.format) && file.state === 'ready');
export const working = (state?: string) => state === 'queued' || state === 'running';

export interface Estimate {
  total_cents: number;
  lead_seconds: number;
  planned_cost_cents?: number;
  description?: string;
}

export interface EngineeringJob {
  id: string;
  kind: 'analyze' | 'calculate' | 'manual';
  created_at: string;
  unit?: Unit | null;
  state: string;
  asset_id: string;
  model?: { size_mm: number[] | null; unit_confirmation_required: boolean };
  preliminary?: Estimate;
  message?: string;
  error?: string | null;
  result?: {
    issues?: string[];
    geometry?: { size_mm?: number[] };
    options?: { price: Estimate; printer: { code: string }; material: { code: string } }[];
  } | null;
}

export interface Profile<T> {
  id: string;
  code: string;
  version: number;
  active: boolean;
  data: T;
}

export type ProfileKind = 'printer' | 'material' | 'tariff';
