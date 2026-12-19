import type { RecordedThinking, RunRecord, RunSource } from './store';

export interface ModelThinkingRow {
  key: string;
  providerKind: RunRecord['providerKind'];
  model: string;
  thinking: RecordedThinking;
  runs: number;
  chatRuns: number;
  autoRuns: number;
  /** Runs another program delegated (delegate_task). */
  delegateRuns: number;
  completedRuns: number;
  /** Runs eligible for completionRate (excludes user-aborted / declined runs). */
  eligibleRuns: number;
  /** Percentage (0–100) of non-stopped runs that finished cleanly (chat: reason==='answer'; automation: passed===true), or null. */
  completionRate: number | null;
  /** Automation pass rate (0–100) excluding user-stopped cases, or null when none. */
  autoPassRate: number | null;
  /** Verified success rate (0–100) from rated chats (👍/👎) and non-stopped automation pass/fail only, or null. */
  successRate: number | null;
  successCount: number;
  successTotal: number;
  ratedUp: number;
  ratedDown: number;
  /** Thumbs-up share (0–100), or null when no runs are rated. */
  thumbsUpRate: number | null;
  avgMs: number;
  /** Average total tokens across runs with measured (non-estimated) output tokens, or null if all runs were estimated. */
  avgTokens: number | null;
  /** Average total tokens across runs whose output tokens were estimated from character count, or null. */
  avgEstimatedTokens: number | null;
  estimatedRuns: number;
  totalPromptTokens: number;
  totalOutputTokens: number;
  avgToolCalls: number;
  /** Average tok/s across runs with measured (non-estimated) output tokens, or null. */
  avgTokPerSec: number | null;
  /** Average tok/s across runs with estimated output tokens (kept separate from measured values), or null. */
  avgEstimatedTokPerSec: number | null;
  avgTtftMs: number | null;
}

export interface SourceTotals {
  runs: number;
  promptTokens: number;
  outputTokens: number;
}

export interface UsageSummary {
  totalRuns: number;
  /** Every source, also with no records, so delegated usage reads apart from chat usage. */
  bySource: Record<RunSource, SourceTotals>;
  totalPromptTokens: number;
  totalOutputTokens: number;
  totalTokens: number;
  /** Completion rate (model finished) excluding user-stopped/declined runs, or null if none eligible. */
  overallCompletionRate: number | null;
  /** Verified success rate from rated chats (👍/👎) and non-stopped automation pass/fail only, or null. */
  overallSuccessRate: number | null;
  rows: ModelThinkingRow[];
}

export function isUserStopped(r: RunRecord): boolean {
  return r.reason === 'aborted' || r.reason === 'declined';
}

/**
 * Ended by a person and not by the model: a delegated run that needed the user's help (needs-user) is
 * not a failure of the model. (A timeout may be a wait too, but the record does not say which: it counts as not finished.)
 */
export function endedByPerson(r: RunRecord): boolean {
  return isUserStopped(r) || (r.source === 'delegate' && (r.reason === 'needs-user' || (r.reason === 'timeout' && r.waitTimeout === true)));
}

export function isCompletedRun(r: RunRecord): boolean {
  if (endedByPerson(r)) return false;
  return r.source === 'automation' ? r.passed === true : r.reason === 'answer';
}

export function aggregateUsage(
  records: RunRecord[],
  filter: { source?: 'all' | RunSource } = {},
): UsageSummary {
  const src = filter.source ?? 'all';
  const list = src === 'all' ? records : records.filter((r) => r.source === src);

  interface Acc {
    providerKind: RunRecord['providerKind'];
    model: string;
    thinking: RecordedThinking;
    runs: number;
    eligibleRuns: number;
    chatRuns: number;
    autoRuns: number;
    delegateRuns: number;
    autoEligible: number;
    autoPassed: number;
    completedRuns: number;
    successCount: number;
    successTotal: number;
    ratedUp: number;
    ratedDown: number;
    sumMs: number;
    sumPrompt: number;
    sumOutput: number;
    sumMeasuredTokens: number;
    measuredTokenRuns: number;
    sumEstimatedTokens: number;
    estimatedRuns: number;
    sumTools: number;
    sumTps: number;
    tpsCount: number;
    sumEstTps: number;
    estTpsCount: number;
    sumTtft: number;
    ttftCount: number;
  }

  const map = new Map<string, Acc>();
  let totalPromptTokens = 0;
  let totalOutputTokens = 0;
  const bySource: Record<RunSource, SourceTotals> = { chat: { runs: 0, promptTokens: 0, outputTokens: 0 }, automation: { runs: 0, promptTokens: 0, outputTokens: 0 }, delegate: { runs: 0, promptTokens: 0, outputTokens: 0 } };
  let totalCompleted = 0;
  let totalEligible = 0;
  let totalSuccess = 0;
  let totalSuccessDenom = 0;

  for (const r of list) {
    const key = `${r.providerKind}::${r.model}::${r.thinking}`;
    let acc = map.get(key);
    if (!acc) {
      acc = {
        providerKind: r.providerKind,
        model: r.model,
        thinking: r.thinking,
        runs: 0,
        eligibleRuns: 0,
        chatRuns: 0,
        autoRuns: 0,
        delegateRuns: 0,
        autoEligible: 0,
        autoPassed: 0,
        completedRuns: 0,
        successCount: 0,
        successTotal: 0,
        ratedUp: 0,
        ratedDown: 0,
        sumMs: 0,
        sumPrompt: 0,
        sumOutput: 0,
        sumMeasuredTokens: 0,
        measuredTokenRuns: 0,
        sumEstimatedTokens: 0,
        estimatedRuns: 0,
        sumTools: 0,
        sumTps: 0,
        tpsCount: 0,
        sumEstTps: 0,
        estTpsCount: 0,
        sumTtft: 0,
        ttftCount: 0,
      };
      map.set(key, acc);
    }
    // A reader call (ask_page) is not a run that finishes or not: its tokens count, its outcome does not.
    const stopped = endedByPerson(r) || r.reason === 'reader';
    acc.runs++;
    if (!stopped) {
      acc.eligibleRuns++;
      totalEligible++;
    }
    if (r.source === 'chat') {
      acc.chatRuns++;
      if (r.rating === 'up' || r.rating === 'down') {
        acc.successTotal++;
        totalSuccessDenom++;
        if (r.rating === 'up') {
          acc.successCount++;
          totalSuccess++;
        }
      }
    } else if (r.source === 'delegate') {
      acc.delegateRuns++;
    } else {
      acc.autoRuns++;
      if (!stopped) {
        acc.autoEligible++;
        if (r.passed === true) acc.autoPassed++;
        if (typeof r.passed === 'boolean') {
          acc.successTotal++;
          totalSuccessDenom++;
          if (r.passed) {
            acc.successCount++;
            totalSuccess++;
          }
        }
      }
    }
    if (isCompletedRun(r)) {
      acc.completedRuns++;
      totalCompleted++;
    }
    if (r.rating === 'up') acc.ratedUp++;
    else if (r.rating === 'down') acc.ratedDown++;

    acc.sumMs += r.totalMs;
    acc.sumPrompt += r.promptTokens;
    acc.sumOutput += r.outputTokens;
    acc.sumTools += r.toolCalls;
    totalPromptTokens += r.promptTokens;
    totalOutputTokens += r.outputTokens;
    const totals = bySource[r.source];
    totals.runs++;
    totals.promptTokens += r.promptTokens;
    totals.outputTokens += r.outputTokens;

    if (r.estimatedOutput) {
      acc.estimatedRuns++;
      acc.sumEstimatedTokens += r.promptTokens + r.outputTokens;
      if (r.tokPerSec != null && r.tokPerSec > 0) {
        acc.sumEstTps += r.tokPerSec;
        acc.estTpsCount++;
      }
    } else {
      acc.measuredTokenRuns++;
      acc.sumMeasuredTokens += r.promptTokens + r.outputTokens;
      if (r.tokPerSec != null && r.tokPerSec > 0) {
        acc.sumTps += r.tokPerSec;
        acc.tpsCount++;
      }
    }
    if (r.ttftMs != null && r.ttftMs > 0) {
      acc.sumTtft += r.ttftMs;
      acc.ttftCount++;
    }
  }

  const rows: ModelThinkingRow[] = [...map.entries()]
    .map(([key, a]) => {
      const rated = a.ratedUp + a.ratedDown;
      return {
        key,
        providerKind: a.providerKind,
        model: a.model,
        thinking: a.thinking,
        runs: a.runs,
        eligibleRuns: a.eligibleRuns,
        chatRuns: a.chatRuns,
        autoRuns: a.autoRuns,
        delegateRuns: a.delegateRuns,
        completedRuns: a.completedRuns,
        completionRate: a.eligibleRuns ? Math.round((a.completedRuns / a.eligibleRuns) * 100) : null,
        autoPassRate: a.autoEligible ? Math.round((a.autoPassed / a.autoEligible) * 100) : null,
        successRate: a.successTotal ? Math.round((a.successCount / a.successTotal) * 100) : null,
        successCount: a.successCount,
        successTotal: a.successTotal,
        ratedUp: a.ratedUp,
        ratedDown: a.ratedDown,
        thumbsUpRate: rated ? Math.round((a.ratedUp / rated) * 100) : null,
        avgMs: Math.round(a.sumMs / a.runs),
        avgTokens: a.measuredTokenRuns ? Math.round(a.sumMeasuredTokens / a.measuredTokenRuns) : null,
        avgEstimatedTokens: a.estimatedRuns ? Math.round(a.sumEstimatedTokens / a.estimatedRuns) : null,
        estimatedRuns: a.estimatedRuns,
        totalPromptTokens: a.sumPrompt,
        totalOutputTokens: a.sumOutput,
        avgToolCalls: Math.round((a.sumTools / a.runs) * 10) / 10,
        avgTokPerSec: a.tpsCount ? Math.round((a.sumTps / a.tpsCount) * 10) / 10 : null,
        avgEstimatedTokPerSec: a.estTpsCount ? Math.round((a.sumEstTps / a.estTpsCount) * 10) / 10 : null,
        avgTtftMs: a.ttftCount ? Math.round(a.sumTtft / a.ttftCount) : null,
      };
    })
    .sort((a, b) => b.runs - a.runs || a.model.localeCompare(b.model));

  return {
    totalRuns: list.length,
    bySource,
    totalPromptTokens,
    totalOutputTokens,
    totalTokens: totalPromptTokens + totalOutputTokens,
    overallCompletionRate: totalEligible ? Math.round((totalCompleted / totalEligible) * 100) : null,
    overallSuccessRate: totalSuccessDenom ? Math.round((totalSuccess / totalSuccessDenom) * 100) : null,
    rows,
  };
}

function csvCell(v: unknown): string {
  if (v == null) return '';
  let s = String(v);
  // Neutralize spreadsheet formula injection on string cells (e.g. untrusted model names).
  if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

const CSV_HEADERS = [
  'id',
  'timestamp',
  'source',
  'provider_kind',
  'model',
  'thinking',
  'llm_calls',
  'tool_calls',
  'prompt_tokens',
  'output_tokens',
  'estimated_output',
  'total_ms',
  'ttft_ms',
  'tok_per_sec',
  'reason',
  'passed',
  'rating',
] as const;

export function usageToCsv(records: RunRecord[]): string {
  const lines = [CSV_HEADERS.join(',')];
  for (const r of records) {
    lines.push(
      [
        r.id,
        new Date(r.at).toISOString(),
        r.source,
        r.providerKind,
        r.model,
        r.thinking,
        r.llmCalls,
        r.toolCalls,
        r.promptTokens,
        r.outputTokens,
        r.estimatedOutput ? 'true' : 'false',
        r.totalMs,
        r.ttftMs ?? '',
        r.tokPerSec ?? '',
        r.reason,
        r.passed ?? '',
        r.rating ?? '',
      ]
        .map(csvCell)
        .join(','),
    );
  }
  return lines.join('\n');
}
