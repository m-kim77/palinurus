/**
 * Requests and console messages kept from an automation case, so a failure can be looked at
 * after the live network log has moved on. Stored like saved chats: an index plus one item per set.
 */
import type { CaseStatus } from '../agent/batch';
import type { ConsoleEntry } from '../browser/console';
import type { NetEntry } from '../browser/network';

export const NETRUNS_INDEX_KEY = 'netruns:index';
export const netRunKey = (id: string): string => `netruns:item:${id}`;
/** All saved sets together stay under this; the oldest go first. One case is a few hundred KB, 8 MB at worst. */
export const MAX_SAVED_REQUEST_BYTES = 50 * 1024 * 1024;

export type SaveRequestsMode = 'off' | 'failed' | 'all';
export const SAVE_REQUESTS_MODES: SaveRequestsMode[] = ['off', 'failed', 'all'];
export const DEFAULT_SAVE_REQUESTS: SaveRequestsMode = 'failed';

export interface SavedRequestsMeta {
  id: string;
  /** The case title. */
  title: string;
  suiteName?: string;
  savedAt: number;
  status: CaseStatus;
  requestCount: number;
  consoleCount: number;
  bytes: number;
}

export interface SavedRequests extends SavedRequestsMeta {
  entries: NetEntry[];
  console: ConsoleEntry[];
}

export interface SaveRequestsInput {
  title: string;
  suiteName?: string;
  status: CaseStatus;
  entries: NetEntry[];
  console: ConsoleEntry[];
  /** Applied to every string before it is written (values typed from the vault during the case). */
  mask?: (s: string) => string;
}

/** Static files tell little about a failure and make up most of the bytes. */
const STATIC_TYPES = ['Image', 'Font', 'Stylesheet', 'Media', 'Script'];
const FINISHED: CaseStatus[] = ['pass', 'fail', 'error', 'unknown'];

export function shouldSaveRequests(mode: SaveRequestsMode, status: CaseStatus): boolean {
  if (mode === 'off' || !FINISHED.includes(status)) return false;
  return mode === 'all' || status !== 'pass';
}

/** The requests of one case: this tab's, since the case began, without static files. */
export function caseRequests(entries: NetEntry[], tabId: number, since: number): NetEntry[] {
  // A resend that wore a saved identity carries its login: identities never leave session storage.
  return entries.filter((e) => e.tabId === tabId && e.startedAt >= since && !STATIC_TYPES.includes(e.resourceType) && !e.asIdentity);
}

function byteSize(v: unknown): number {
  return new TextEncoder().encode(JSON.stringify(v)).length;
}

function maskDeep<T>(value: T, mask: (s: string) => string): T {
  if (typeof value === 'string') return mask(value) as T;
  if (Array.isArray(value)) return value.map((v) => maskDeep(v, mask)) as T;
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, maskDeep(v, mask)])) as T;
  return value;
}

function isMeta(v: unknown): v is SavedRequestsMeta {
  if (!v || typeof v !== 'object') return false;
  const m = v as Record<string, unknown>;
  return typeof m.id === 'string' && typeof m.title === 'string' && typeof m.savedAt === 'number' && typeof m.bytes === 'number';
}

/** Ids to drop so the rest fits the budget: oldest first, never the newest set. `index` is newest first. */
export function idsOverBudget(index: SavedRequestsMeta[], maxBytes: number): string[] {
  let total = 0;
  const drop: string[] = [];
  index.forEach((m, i) => {
    total += m.bytes;
    if (i > 0 && total > maxBytes) drop.push(m.id);
  });
  return drop;
}

function newId(now: number): string {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : `net-${now}-${Math.random().toString(36).slice(2, 8)}`;
}

// One write at a time: two cases finishing close together must not lose each other's index entry.
let queue: Promise<unknown> = Promise.resolve();
function enqueue<T>(work: () => Promise<T>): Promise<T> {
  const next = queue.then(work, work);
  queue = next.catch(() => {});
  return next;
}

export async function listSavedRequests(): Promise<SavedRequestsMeta[]> {
  const r = await chrome.storage.local.get(NETRUNS_INDEX_KEY);
  const raw: unknown = r[NETRUNS_INDEX_KEY];
  return Array.isArray(raw) ? raw.filter(isMeta) : [];
}

export async function loadSavedRequests(id: string): Promise<SavedRequests | null> {
  const key = netRunKey(id);
  const r = await chrome.storage.local.get(key);
  const raw: unknown = r[key];
  if (!isMeta(raw)) return null;
  const set = raw as SavedRequests;
  return Array.isArray(set.entries) && Array.isArray(set.console) ? set : null;
}

export async function saveRequests(input: SaveRequestsInput, now = Date.now(), maxBytes = MAX_SAVED_REQUEST_BYTES): Promise<SavedRequestsMeta> {
  const mask = input.mask;
  const entries = mask ? maskDeep(input.entries, mask) : input.entries;
  const lines = mask ? maskDeep(input.console, mask) : input.console;
  const base = {
    id: newId(now),
    title: mask ? mask(input.title) : input.title,
    ...(input.suiteName ? { suiteName: input.suiteName } : {}),
    savedAt: now,
    status: input.status,
    requestCount: entries.length,
    consoleCount: lines.length,
  };
  const meta: SavedRequestsMeta = { ...base, bytes: byteSize({ ...base, entries, console: lines }) };
  return enqueue(async () => {
    const index = [meta, ...(await listSavedRequests())];
    const drop = idsOverBudget(index, maxBytes);
    await chrome.storage.local.set({
      [netRunKey(meta.id)]: { ...meta, entries, console: lines },
      [NETRUNS_INDEX_KEY]: index.filter((m) => !drop.includes(m.id)),
    });
    if (drop.length) await chrome.storage.local.remove(drop.map(netRunKey));
    return meta;
  });
}

export async function deleteSavedRequests(ids: string[]): Promise<SavedRequestsMeta[]> {
  return enqueue(async () => {
    const next = (await listSavedRequests()).filter((m) => !ids.includes(m.id));
    await chrome.storage.local.set({ [NETRUNS_INDEX_KEY]: next });
    await chrome.storage.local.remove(ids.map(netRunKey));
    return next;
  });
}
