import type { RecordedThinking, RunRecord, RunSource } from './store';

export interface ModelThinkingRow {
  key: string;
  providerKind: RunRecord['providerKind'];
  model: string;
  thinking: RecordedThinking;
  runs: number;
  chatRuns: number;
  autoRuns: number;
  completedRuns: number;
  /** Percentage (0–100) of runs that finished cleanly (chat: reason==='answer'; automation: passed===true). */
  completionRate: number;
  /** Automation pass rate (0–100), or null when there are no automation runs. */
  autoPassRate: number | null;
  ratedUp: number;
  ratedDown: number;
  /** Thumbs-up share (0–100), or null when no runs are rated. */
  thumbsUpRate: number | null;
  avgMs: number;
  avgTokens: number;
  totalPromptTokens: number;
  totalOutputTokens: number;
  avgToolCalls: number;
  avgTokPerSec: number | null;
  avgTtftMs: number | null;
}

export interface UsageSummary {
  totalRuns: number;
  totalPromptTokens: number;
  totalOutputTokens: number;
  totalTokens: number;
  overallCompletionRate: number;
  rows: ModelThinkingRow[];
}

export function isCompletedRun(r: RunRecord): boolean {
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
    chatRuns: number;
    autoRuns: number;
    autoPassed: number;
    completedRuns: number;
    ratedUp: number;
    ratedDown: number;
    sumMs: number;
    sumPrompt: number;
    sumOutput: number;
    sumTools: number;
    sumTps: number;
    tpsCount: number;
    sumTtft: number;
    ttftCount: number;
  }

  const map = new Map<string, Acc>();
  let totalPromptTokens = 0;
  let totalOutputTokens = 0;
  let totalCompleted = 0;

  for (const r of list) {
    const key = `${r.providerKind}::${r.model}::${r.thinking}`;
    let acc = map.get(key);
    if (!acc) {
      acc = {
        providerKind: r.providerKind,
        model: r.model,
        thinking: r.thinking,
        runs: 0,
        chatRuns: 0,
        autoRuns: 0,
        autoPassed: 0,
        completedRuns: 0,
        ratedUp: 0,
        ratedDown: 0,
        sumMs: 0,
        sumPrompt: 0,
        sumOutput: 0,
        sumTools: 0,
        sumTps: 0,
        tpsCount: 0,
        sumTtft: 0,
        ttftCount: 0,
      };
      map.set(key, acc);
    }
    acc.runs++;
    if (r.source === 'chat') acc.chatRuns++;
    else {
      acc.autoRuns++;
      if (r.passed) acc.autoPassed++;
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
    if (r.tokPerSec != null && r.tokPerSec > 0) {
      acc.sumTps += r.tokPerSec;
      acc.tpsCount++;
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
        chatRuns: a.chatRuns,
        autoRuns: a.autoRuns,
        completedRuns: a.completedRuns,
        completionRate: Math.round((a.completedRuns / a.runs) * 100),
        autoPassRate: a.autoRuns ? Math.round((a.autoPassed / a.autoRuns) * 100) : null,
        ratedUp: a.ratedUp,
        ratedDown: a.ratedDown,
        thumbsUpRate: rated ? Math.round((a.ratedUp / rated) * 100) : null,
        avgMs: Math.round(a.sumMs / a.runs),
        avgTokens: Math.round((a.sumPrompt + a.sumOutput) / a.runs),
        totalPromptTokens: a.sumPrompt,
        totalOutputTokens: a.sumOutput,
        avgToolCalls: Math.round((a.sumTools / a.runs) * 10) / 10,
        avgTokPerSec: a.tpsCount ? Math.round((a.sumTps / a.tpsCount) * 10) / 10 : null,
        avgTtftMs: a.ttftCount ? Math.round(a.sumTtft / a.ttftCount) : null,
      };
    })
    .sort((a, b) => b.runs - a.runs || a.model.localeCompare(b.model));

  return {
    totalRuns: list.length,
    totalPromptTokens,
    totalOutputTokens,
    totalTokens: totalPromptTokens + totalOutputTokens,
    overallCompletionRate: list.length ? Math.round((totalCompleted / list.length) * 100) : 0,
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
