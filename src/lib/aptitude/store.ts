/** Aptitude results, one per model (the newest), kept on this computer. */
import type { ProviderConfig } from '../providers/types';
import type { AptitudeTaskResult, AptitudeVerdict } from './tasks';

export const APTITUDE_KEY = 'aptitude';
/** Raised whenever the tasks or the verdict rule change: a verdict reached by older rules no longer counts. */
export const APTITUDE_VERSION = 1;

export interface AptitudeRecord {
  key: string;
  version: number;
  model: string;
  at: number;
  verdict: AptitudeVerdict;
  tasks: AptitudeTaskResult[];
}

export type AptitudeStore = Record<string, AptitudeRecord>;

/** The same server and model give the same key, whatever the connection is called. */
export function aptitudeKey(p: Pick<ProviderConfig, 'kind' | 'baseUrl' | 'model'>): string {
  return `${p.kind}|${p.baseUrl.trim().replace(/\/+$/, '').toLowerCase()}|${p.model.trim().toLowerCase()}`;
}

function isTaskResult(v: unknown): v is AptitudeTaskResult {
  if (!v || typeof v !== 'object') return false;
  const r = v as Record<string, unknown>;
  return typeof r.id === 'string' && typeof r.title === 'string' && typeof r.pass === 'boolean' && typeof r.ms === 'number' && typeof r.steps === 'number';
}

function isRecord(v: unknown): v is AptitudeRecord {
  if (!v || typeof v !== 'object') return false;
  const r = v as Record<string, unknown>;
  if (r.version !== APTITUDE_VERSION || typeof r.key !== 'string' || typeof r.model !== 'string' || typeof r.at !== 'number') return false;
  if (r.verdict !== 'autopilot' && r.verdict !== 'chat') return false;
  return Array.isArray(r.tasks) && r.tasks.every(isTaskResult);
}

export async function loadAptitude(): Promise<AptitudeStore> {
  const r = await chrome.storage.local.get(APTITUDE_KEY);
  const raw: unknown = r[APTITUDE_KEY];
  if (!raw || typeof raw !== 'object') return {};
  return Object.fromEntries(Object.entries(raw).filter((entry): entry is [string, AptitudeRecord] => isRecord(entry[1])));
}

export async function saveAptitude(record: AptitudeRecord): Promise<AptitudeStore> {
  const next = { ...(await loadAptitude()), [record.key]: record };
  await chrome.storage.local.set({ [APTITUDE_KEY]: next });
  return next;
}

/** Whether this model's newest aptitude result says it is fit for unattended work. */
export function isAutopilotCapable(store: AptitudeStore, provider: Pick<ProviderConfig, 'kind' | 'baseUrl' | 'model'> | undefined): boolean {
  return !!provider && store[aptitudeKey(provider)]?.verdict === 'autopilot';
}

/** The record of a finished test for this model. */
export function aptitudeRecord(provider: Pick<ProviderConfig, 'kind' | 'baseUrl' | 'model'>, tasks: AptitudeTaskResult[], verdict: AptitudeVerdict, at: number): AptitudeRecord {
  return { key: aptitudeKey(provider), version: APTITUDE_VERSION, model: provider.model, at, verdict, tasks };
}
