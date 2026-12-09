/** Autopilot runs on this computer: the result table per run, the work log per item. */
import { progressOf, settleAfterClose } from './runner';
import type { AutopilotRun, ItemLog } from './types';

export const AUTOPILOT_INDEX_KEY = 'autopilotRuns';
export const MAX_RUNS = 10;
const runKey = (id: string) => `autopilot:${id}`;
const logKey = (id: string, itemId: number) => `autopilotLog:${id}:${itemId}`;

export interface RunMeta {
  id: string;
  createdAt: number;
  updatedAt: number;
  goal: string;
  total: number;
  finished: number;
}

function isMeta(v: unknown): v is RunMeta {
  if (!v || typeof v !== 'object') return false;
  const r = v as Record<string, unknown>;
  return typeof r.id === 'string' && typeof r.createdAt === 'number' && typeof r.goal === 'string' && typeof r.total === 'number' && typeof r.finished === 'number';
}

function isRun(v: unknown): v is AutopilotRun {
  if (!v || typeof v !== 'object') return false;
  const r = v as Record<string, unknown>;
  return typeof r.id === 'string' && Array.isArray(r.items) && Array.isArray(r.columns) && !!r.limits && typeof r.limits === 'object' && typeof r.goal === 'string';
}

/** Newest first. */
export async function listRuns(): Promise<RunMeta[]> {
  const r = await chrome.storage.local.get(AUTOPILOT_INDEX_KEY);
  const raw: unknown = r[AUTOPILOT_INDEX_KEY];
  return Array.isArray(raw) ? raw.filter(isMeta).sort((a, b) => b.createdAt - a.createdAt) : [];
}

/** A saved run as it stands now: nothing in it is running when it is read back. */
export async function loadRun(id: string): Promise<AutopilotRun | null> {
  const key = runKey(id);
  const r = await chrome.storage.local.get(key);
  const raw: unknown = r[key];
  return isRun(raw) ? settleAfterClose(raw) : null;
}

// Every item, not only the ones marked as logged: a retry or a save that broke off can leave a log the table no longer points to.
const logKeysOf = (run: AutopilotRun) => run.items.map((i) => logKey(run.id, i.id));

async function readRaw(id: string): Promise<AutopilotRun | null> {
  const key = runKey(id);
  const raw: unknown = (await chrome.storage.local.get(key))[key];
  return isRun(raw) ? raw : null;
}

async function removeRunData(id: string): Promise<void> {
  const run = await readRaw(id);
  await chrome.storage.local.remove([runKey(id), ...(run ? logKeysOf(run) : [])]);
}

export async function saveRun(run: AutopilotRun): Promise<void> {
  const meta: RunMeta = { id: run.id, createdAt: run.createdAt, updatedAt: run.updatedAt, goal: run.goal, total: run.items.length, finished: progressOf(run).finished };
  const others = (await listRuns()).filter((m) => m.id !== run.id);
  const kept = [meta, ...others].sort((a, b) => b.createdAt - a.createdAt);
  const dropped = kept.slice(MAX_RUNS);
  await chrome.storage.local.set({ [runKey(run.id)]: run, [AUTOPILOT_INDEX_KEY]: kept.slice(0, MAX_RUNS) });
  for (const old of dropped) await removeRunData(old.id);
}

export async function saveItemLog(runId: string, itemId: number, log: ItemLog): Promise<void> {
  await chrome.storage.local.set({ [logKey(runId, itemId)]: log });
}

export async function loadItemLog(runId: string, itemId: number): Promise<ItemLog | null> {
  const key = logKey(runId, itemId);
  const raw: unknown = (await chrome.storage.local.get(key))[key];
  if (!raw || typeof raw !== 'object' || !Array.isArray((raw as ItemLog).steps)) return null;
  return raw as ItemLog;
}

/** Removes the work log (steps, screens) of a run; the result table stays. Returns the run as it is now. */
export async function deleteRunLog(id: string): Promise<AutopilotRun | null> {
  const run = await readRaw(id);
  if (!run) return null;
  await chrome.storage.local.remove(logKeysOf(run));
  const next: AutopilotRun = { ...run, items: run.items.map(({ logged: _logged, ...rest }) => rest) };
  await chrome.storage.local.set({ [runKey(id)]: next });
  return settleAfterClose(next);
}

/** Removes the result table and the work log. */
export async function deleteRun(id: string): Promise<void> {
  await removeRunData(id);
  const kept = (await listRuns()).filter((m) => m.id !== id);
  await chrome.storage.local.set({ [AUTOPILOT_INDEX_KEY]: kept });
}
