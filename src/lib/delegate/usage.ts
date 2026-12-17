/**
 * A delegated run in the usage store (§6.1): one record per run, source `delegate`, kept apart from chat.
 * Only counts, timings and the model's name go in; never the task, the answer, addresses or page text.
 */
import { upsertUsageRecord, type RunRecord } from '../usage/store';
import type { Diagnosis } from './diagnose';
import { stepsDone } from './view';
import type { DelegateRecord } from './types';

const KINDS = new Set(['ollama', 'openai', 'anthropic']);
const USAGE_ID_PREFIX = 'delegate-';
const MAX_ID_CHARS = 64;
const MS_PER_SECOND = 1000;

/** A short hash of the connection that owns the run, so two runs of different sessions never share an id. */
function shortHash(s: string): string {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return (h >>> 0).toString(36);
}

/**
 * The usage record id of a run. Run ids restart when the panel reopens, so the start time and the
 * owner join them: the same run keeps one id, a later run with the same run id gets another.
 */
export const usageIdOf = (r: Pick<DelegateRecord, 'run' | 'startedAt' | 'requester'>): string =>
  `${USAGE_ID_PREFIX}${r.startedAt.toString(36)}-${shortHash(r.requester.session)}-${r.run}`.slice(0, MAX_ID_CHARS);

/**
 * The run as one usage record, with the diagnosis question's cost when there was one (§4.8). A run that
 * is not finished yet is written as `aborted` (left out of the completion rate) and not final: if the
 * browser closes first, that is what stays; the finished record replaces it.
 * `totalMs` is the wall time without the waits for a person (`waitedMs`); the diagnosis question's time is added.
 */
export function usageRecordOf(r: DelegateRecord, diagnosis?: Pick<Diagnosis, 'usage'> | null): RunRecord {
  const { modelCalls, modelMs, promptTokens, outputTokens } = r.usage;
  const d = diagnosis?.usage;
  const done = r.state === 'done' && r.reason != null;
  const reason = done && r.reason ? r.reason : 'aborted';
  const out: RunRecord = {
    id: usageIdOf(r),
    at: r.startedAt,
    source: 'delegate',
    providerKind: KINDS.has(r.model.kind) ? (r.model.kind as RunRecord['providerKind']) : 'other',
    model: r.model.model,
    thinking: 'default',
    llmCalls: modelCalls + (d?.modelCalls ?? 0),
    toolCalls: stepsDone(r),
    promptTokens: promptTokens + (d?.promptTokens ?? 0),
    outputTokens: outputTokens + (d?.outputTokens ?? 0),
    totalMs: Math.max(0, (r.endedAt ?? r.updatedAt) - r.startedAt - (r.waitedMs ?? 0)) + (d?.modelMs ?? 0),
    reason,
  };
  if (done) out.final = true;
  if (reason === 'timeout' && (r.timeoutScope === 'approval' || r.timeoutScope === 'user')) out.waitTimeout = true;
  if (modelMs > 0 && outputTokens > 0) out.tokPerSec = outputTokens / (modelMs / MS_PER_SECOND);
  return out;
}

/** Call after each model step and once more when the run ends (with the diagnosis, if any): the run's record is merged, not added again. */
export function recordDelegateUsage(r: DelegateRecord, diagnosis?: Pick<Diagnosis, 'usage'> | null): Promise<void> {
  return upsertUsageRecord(usageRecordOf(r, diagnosis));
}
