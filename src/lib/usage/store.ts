/**
 * Local-only per-run usage telemetry stored in chrome.storage.local['usage'].
 * Privacy invariant: NEVER stores URLs, prompts, page text, answers, or secrets.
 * Designed so opt-in anonymous sharing could be added later without changing the schema.
 */
import { THINKING, type ProviderKind, type Thinking } from '../providers/types';

export const USAGE_STORAGE_KEY = 'usage';
export const MAX_USAGE_RECORDS = 2000;

/** 'delegate': a run another program handed over with delegate_task; kept apart from the user's own chat. */
export type RunSource = 'chat' | 'automation' | 'delegate';
/** 'reader': one ask_page call's reader-model calls, recorded apart from the run that made it. */
export type RunReason = 'answer' | 'max-steps' | 'repeating' | 'aborted' | 'error' | 'declined' | 'replay' | 'reader' | 'needs-user' | 'timeout';
export type RunRating = 'up' | 'down';
export type RecordedThinking = Thinking | 'default';

export interface RunRecord {
  id: string;
  at: number;
  source: RunSource;
  /** 'other': a provider kind this version does not know (a delegated run's connection). */
  providerKind: ProviderKind | 'replay' | 'other';
  model: string;
  thinking: RecordedThinking;
  llmCalls: number;
  toolCalls: number;
  promptTokens: number;
  outputTokens: number;
  estimatedOutput?: boolean;
  totalMs: number;
  ttftMs?: number;
  tokPerSec?: number;
  reason: RunReason;
  passed?: boolean;
  rating?: RunRating;
  /** A delegated run that ended; a later write of the same run never replaces it with a non-final one. */
  final?: boolean;
  /** A timeout while waiting for a person (approval or help): not the model's failure. */
  waitTimeout?: boolean;
}

const VALID_KINDS = new Set(['ollama', 'openai', 'anthropic', 'replay', 'other']);
const VALID_THINKING = new Set<string>([...THINKING, 'default']);
const VALID_SOURCES = new Set<string>(['chat', 'automation', 'delegate']);
const VALID_REASONS = new Set(['answer', 'max-steps', 'repeating', 'aborted', 'error', 'declined', 'replay', 'reader', 'needs-user', 'timeout']);
const MAX_TIMESTAMP_MS = 8.64e15;

const nonNegNum = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);
const optPosNum = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined);

/** Strictly whitelists allowed telemetry fields so no URL/prompt/PII field can ever be persisted. */
export function sanitizeRecord(raw: unknown): RunRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === 'string' && r.id.trim() ? r.id.trim().slice(0, 64) : '';
  const at = typeof r.at === 'number' && Number.isFinite(r.at) && r.at > 0 && r.at <= MAX_TIMESTAMP_MS ? Math.trunc(r.at) : 0;
  const source = typeof r.source === 'string' && VALID_SOURCES.has(r.source) ? (r.source as RunSource) : null;
  const providerKind = typeof r.providerKind === 'string' && VALID_KINDS.has(r.providerKind) ? (r.providerKind as RunRecord['providerKind']) : null;
  const model = typeof r.model === 'string' ? r.model.trim().slice(0, 120) : '';
  const thinking: RecordedThinking = typeof r.thinking === 'string' && VALID_THINKING.has(r.thinking) ? (r.thinking as RecordedThinking) : 'default';
  const reason = typeof r.reason === 'string' && VALID_REASONS.has(r.reason) ? (r.reason as RunReason) : null;
  if (!id || !at || !source || !providerKind || !model || !reason) return null;

  const out: RunRecord = {
    id,
    at,
    source,
    providerKind,
    model,
    thinking,
    llmCalls: Math.trunc(nonNegNum(r.llmCalls)),
    toolCalls: Math.trunc(nonNegNum(r.toolCalls)),
    promptTokens: Math.trunc(nonNegNum(r.promptTokens)),
    outputTokens: Math.trunc(nonNegNum(r.outputTokens)),
    totalMs: Math.trunc(nonNegNum(r.totalMs)),
    reason,
  };
  if (r.estimatedOutput === true) out.estimatedOutput = true;
  const ttft = optPosNum(r.ttftMs);
  if (ttft != null) out.ttftMs = Math.round(ttft);
  const tps = optPosNum(r.tokPerSec);
  if (tps != null) out.tokPerSec = Math.round(tps * 10) / 10;
  if (typeof r.passed === 'boolean') out.passed = r.passed;
  if (r.rating === 'up' || r.rating === 'down') out.rating = r.rating;
  if (r.final === true) out.final = true;
  if (r.waitTimeout === true) out.waitTimeout = true;
  return out;
}

function hasStorage(): boolean {
  return typeof chrome !== 'undefined' && !!chrome.storage?.local;
}

const USAGE_LOCK_NAME = 'palinurus:usage';

/** Serializes storage read-modify-write operations across side-panel windows via Web Locks, falling back to an in-module queue. */
let writeQueue: Promise<void> = Promise.resolve();
function enqueue<T>(fn: () => Promise<T>): Promise<T> {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  if (locks && typeof locks.request === 'function') {
    return locks.request(USAGE_LOCK_NAME, () => fn());
  }
  const next = writeQueue.then(fn, fn);
  writeQueue = next.then(
    () => {},
    () => {},
  );
  return next;
}

export async function loadUsageRecords(): Promise<RunRecord[]> {
  if (!hasStorage()) return [];
  const res = await chrome.storage.local.get(USAGE_STORAGE_KEY);
  const raw = res[USAGE_STORAGE_KEY];
  if (!Array.isArray(raw)) return [];
  const out: RunRecord[] = [];
  for (const item of raw) {
    const clean = sanitizeRecord(item);
    if (clean) out.push(clean);
  }
  return out;
}

export async function appendUsageRecord(record: RunRecord): Promise<void> {
  const clean = sanitizeRecord(record);
  if (!clean || !hasStorage()) return;
  await enqueue(async () => {
    const existing = await loadUsageRecords();
    const next = [...existing, clean];
    const trimmed = next.length > MAX_USAGE_RECORDS ? next.slice(next.length - MAX_USAGE_RECORDS) : next;
    await chrome.storage.local.set({ [USAGE_STORAGE_KEY]: trimmed });
  });
}

/**
 * The write that goes in when `incoming` meets the stored record of the same run: a final record is never
 * replaced by a non-final one, and the counts never go down (a late write of an earlier step must not undo a later one).
 */
export function mergeRunRecord(stored: RunRecord, incoming: RunRecord): RunRecord {
  const keepStored = stored.final === true && incoming.final !== true;
  const base = keepStored ? stored : incoming;
  const counts = {
    llmCalls: Math.max(stored.llmCalls, incoming.llmCalls),
    toolCalls: Math.max(stored.toolCalls, incoming.toolCalls),
    promptTokens: Math.max(stored.promptTokens, incoming.promptTokens),
    outputTokens: Math.max(stored.outputTokens, incoming.outputTokens),
    totalMs: Math.max(stored.totalMs, incoming.totalMs),
  };
  // A rating given in the meantime is kept.
  return { ...base, ...counts, ...(stored.rating && !base.rating ? { rating: stored.rating } : {}) };
}

/** Adds the record, or merges it into the one with the same id (a delegated run is rewritten as it goes, and stays one record). */
export async function upsertUsageRecord(record: RunRecord): Promise<void> {
  const clean = sanitizeRecord(record);
  if (!clean || !hasStorage()) return;
  await enqueue(async () => {
    const existing = await loadUsageRecords();
    const at = existing.findIndex((r) => r.id === clean.id);
    const next = at < 0 ? [...existing, clean] : existing.map((r, i) => (i === at ? mergeRunRecord(r, clean) : r));
    const trimmed = next.length > MAX_USAGE_RECORDS ? next.slice(next.length - MAX_USAGE_RECORDS) : next;
    await chrome.storage.local.set({ [USAGE_STORAGE_KEY]: trimmed });
  });
}

export async function rateUsageRecord(id: string, rating: RunRating | undefined): Promise<void> {
  if (!id || !hasStorage()) return;
  await enqueue(async () => {
    const existing = await loadUsageRecords();
    let changed = false;
    const next = existing.map((r) => {
      if (r.id !== id) return r;
      changed = true;
      const copy = { ...r };
      if (rating) copy.rating = rating;
      else delete copy.rating;
      return copy;
    });
    if (changed) await chrome.storage.local.set({ [USAGE_STORAGE_KEY]: next });
  });
}

export async function clearUsageRecords(): Promise<void> {
  if (!hasStorage()) return;
  await enqueue(async () => {
    await chrome.storage.local.remove(USAGE_STORAGE_KEY);
  });
}
